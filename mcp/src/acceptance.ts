import { createHash, randomUUID } from "node:crypto";
import { constants, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { git } from "./evidence.ts";
import { DockerEngine, runAcceptance, type AcceptanceNetwork, type ContainerEngine, type RunTiming } from "./runner.ts";

interface FreezeInput {
  cwd: string;
  source_dir: string;
  image: string;
  setup_commands?: string[];
  network?: AcceptanceNetwork;
  base_commit?: string;
}

interface TestResult {
  test: string;
  kind: "new" | "keep";
  outcome: "pass" | "fail" | "error";
  item?: string;
  detail?: string;
}

interface RunReport extends RunTiming {
  tests?: TestResult[];
  infra_error?: string;
}

interface TestProblem {
  test?: string;
  reason: "new_passes_on_base" | "new_error_on_base" | "keep_not_passing_on_base" | "unstable" |
    "test_set_changed" | "no_new_tests";
}

interface AcceptanceRecord {
  package_id: string;
  version: number;
  repo: string;
  cwd: string;
  base_commit: string;
  image: string;
  setup_commands: string[];
  network: AcceptanceNetwork;
  digest: string;
  volume: string;
  state: "checking" | "frozen" | "rejected" | "infra_error";
  step: string;
  base_check: { runs: RunReport[]; problems: TestProblem[] };
  error?: string;
}

type FileDigest = { path: Buffer; sha256: string };

function digestFiles(files: FileDigest[]) {
  const hash = createHash("sha256");
  for (const file of files.sort((a, b) => Buffer.compare(a.path, b.path))) {
    hash.update(`${file.sha256}  ./`).update(file.path).update("\n");
  }
  return hash.digest("hex");
}

async function stagedDigest(dir: string) {
  const files: FileDigest[] = [];
  const prefix = Buffer.from(dir + sep);
  async function visit(parent: Buffer) {
    const absolute = Buffer.concat([prefix, parent]);
    for (const name of await readdir(absolute, { encoding: "buffer" })) {
      const path = Buffer.concat([parent, name]);
      const file = Buffer.concat([prefix, path]);
      const info = await lstat(file);
      if (info.isDirectory()) {
        await visit(Buffer.concat([path, Buffer.from(sep)]));
      } else if (info.isFile()) {
        const hash = createHash("sha256");
        const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        for await (const chunk of handle.createReadStream()) {
          hash.update(chunk);
        }
        files.push({ path, sha256: hash.digest("hex") });
      } else {
        throw new Error("source_dir must contain only directories and regular files, with no symlinks");
      }
    }
  }
  await visit(Buffer.alloc(0));
  if (!files.some(({ path }) => path.equals(Buffer.from("run.sh")))) {
    throw new Error("source_dir must contain a regular run.sh");
  }
  return digestFiles(files);
}

function containerDigest(output: Buffer) {
  const data = output.toString("latin1");
  const files: FileDigest[] = [];
  for (let start = 0; start < data.length;) {
    const end = data.indexOf("\0", start);
    if (end < 0 || !data.startsWith("./", start)) return;
    const path = data.slice(start, end);
    const checksum = data.slice(end + 1, end + 68);
    const match = /^(\\?)([0-9a-f]{64})  /.exec(checksum);
    if (!match) return;
    const name = match[1] ? path.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll("\r", "\\r") : path;
    const line = match[0] + name + "\n";
    if (!data.startsWith(line, end + 1)) return;
    files.push({ path: Buffer.from(path.slice(2), "latin1"), sha256: match[2] });
    start = end + 1 + line.length;
  }
  return digestFiles(files);
}

function parseResults(data: Buffer): TestResult[] {
  const lines = new TextDecoder("utf-8", { fatal: true }).decode(data).split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines.length === 0) throw new Error("empty results");
  const names = new Set<string>();
  return lines.map((line) => {
    const entry = JSON.parse(line);
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("invalid result");
    const { test, kind, outcome, item, detail } = entry;
    if (typeof test !== "string" || names.has(test) ||
      (kind !== "new" && kind !== "keep") ||
      (outcome !== "pass" && outcome !== "fail" && outcome !== "error") ||
      (item !== undefined && typeof item !== "string") ||
      (detail !== undefined && typeof detail !== "string")) throw new Error("invalid result");
    names.add(test);
    return { test, kind, outcome, item, detail: detail?.slice(0, 1000) };
  });
}

function baseProblems(first: TestResult[], second: TestResult[]): TestProblem[] {
  const problems: TestProblem[] = [];
  if (!first.some((test) => test.kind === "new") || !second.some((test) => test.kind === "new")) {
    problems.push({ reason: "no_new_tests" });
  }
  const a = new Map(first.map((test) => [test.test, test]));
  const b = new Map(second.map((test) => [test.test, test]));
  for (const test of new Set([...a.keys(), ...b.keys()])) {
    const left = a.get(test);
    const right = b.get(test);
    const reasons = new Set<TestProblem["reason"]>();
    if (!left || !right) reasons.add("test_set_changed");
    else if (left.outcome !== right.outcome) reasons.add("unstable");
    for (const result of [left, right]) {
      if (result?.kind === "keep" && result.outcome !== "pass") reasons.add("keep_not_passing_on_base");
      if (result?.kind === "new" && result.outcome === "pass") reasons.add("new_passes_on_base");
      if (result?.kind === "new" && result.outcome === "error") reasons.add("new_error_on_base");
    }
    for (const reason of reasons) problems.push({ test, reason });
  }
  return problems;
}

export function createAcceptanceStore(
  dir = process.env.C2C_ACCEPTANCE_DIR ?? join(homedir(), ".claude2codex", "acceptance"),
  engine: ContainerEngine = new DockerEngine(),
) {
  const target = join(dir, "packages.json");
  let loaded: AcceptanceRecord[] = [];
  try {
    loaded = JSON.parse(readFileSync(target, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const records = new Map(loaded.map((record) => [record.package_id, record]));

  function persist() {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = join(dir, `.packages-${randomUUID()}.tmp`);
    try {
      writeFileSync(temp, JSON.stringify([...records.values()]), { mode: 0o600 });
      renameSync(temp, target);
    } finally {
      rmSync(temp, { force: true });
    }
  }

  function finish(record: AcceptanceRecord, state: AcceptanceRecord["state"], error?: string) {
    Object.assign(record, { state, step: "done", error });
  }
  const interrupted = loaded.filter((record) => record.state === "checking");
  for (const record of interrupted) finish(record, "infra_error", "interrupted");
  if (interrupted.length) persist();

  function persistVerdict(record: AcceptanceRecord) {
    try { persist(); } catch { finish(record, "infra_error", "metadata write failed"); }
  }

  async function checkBase(record: AcceptanceRecord) {
    try {
      const { runs } = record.base_check;
      for (let run = 1; run <= 2; run++) {
        const { results, ...report } = await runAcceptance(
          engine, record, (output) => containerDigest(output) === record.digest,
          (step) => { record.step = `base_${run}:${step}`; },
        );
        const parsed: RunReport = report;
        if (results) {
          try { parsed.tests = parseResults(results); } catch { parsed.infra_error ??= "invalid results"; }
        }
        runs.push(parsed);
      }
      const [first, second] = runs;
      if (first.infra_error || second.infra_error || !first.tests || !second.tests) {
        finish(record, "infra_error", first.infra_error ?? second.infra_error ?? "missing results");
      } else {
        record.base_check.problems = baseProblems(first.tests, second.tests);
        finish(record, record.base_check.problems.length ? "rejected" : "frozen");
      }
    } catch {
      finish(record, "infra_error", "base check failed");
    }
    persistVerdict(record);
  }

  return {
    async freeze(input: FreezeInput) {
      if (!isAbsolute(input.source_dir)) throw new Error("source_dir must be absolute");
      if (!input.image || input.image.startsWith("-")) throw new Error("invalid image name");
      let cwd: string;
      let repo: string;
      try {
        cwd = await realpath(input.cwd);
        const topLevel = await git(cwd, ["rev-parse", "--show-toplevel"]);
        repo = await realpath(topLevel.replace(/\n$/, ""));
      } catch {
        throw new Error("cwd must be in a git repository");
      }
      let base_commit: string;
      try {
        base_commit = (await git(repo, ["rev-parse", "--verify", "--end-of-options", `${input.base_commit ?? "HEAD"}^{commit}`])).trim();
      } catch {
        throw new Error("base_commit must resolve to a commit");
      }
      let sourceDir: string;
      try {
        const source = input.source_dir.replace(/\/+$/, "") || "/";
        if (!(await lstat(source)).isDirectory()) throw new Error();
        sourceDir = await realpath(source);
      } catch {
        throw new Error("source_dir must be an existing directory");
      }
      const fromRepo = relative(repo, sourceDir);
      if (!fromRepo || (fromRepo !== ".." && !fromRepo.startsWith(`..${sep}`) && !isAbsolute(fromRepo))) {
        throw new Error("source_dir must be outside the repository");
      }
      let digest: string;
      try {
        digest = await stagedDigest(sourceDir);
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("source_dir must ")) throw error;
        throw new Error("source_dir could not be read");
      }

      const package_id = randomUUID();
      const accepted = { package_id, version: 1, state: "checking" as const };
      const record: AcceptanceRecord = {
        ...accepted, repo, cwd, base_commit, image: input.image, digest,
        setup_commands: input.setup_commands ?? [], network: input.network ?? "bridge",
        volume: `c2c-acc-${package_id}-v1`, step: "copy", base_check: { runs: [], problems: [] },
      };
      records.set(package_id, record);
      try {
        persist();
      } catch {
        records.delete(package_id);
        throw new Error("acceptance metadata write failed");
      }
      try {
        await engine.fill(record, sourceDir);
        setImmediate(() => { void checkBase(record); });
      } catch {
        finish(record, "infra_error", "package copy failed");
        persistVerdict(record);
      }
      return accepted;
    },
    status: (id: string) => records.get(id),
  };
}
