import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { git } from "./evidence.ts";
import { populateProbeSnapshot, type prepareProbe, type ProbeHunk } from "./acceptance-probe.ts";
import { DockerCommandError, DockerEngine, ownerExited, runAcceptance, type AcceptanceNetwork, type ContainerEngine, type RunTiming } from "./runner.ts";

interface FreezeInput {
  cwd: string;
  source_dir: string;
  image: string;
  setup_commands?: string[];
  network?: AcceptanceNetwork;
  base_commit?: string;
}

interface ReviseInput {
  package_id: string;
  source_dir: string;
  reason: string;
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
  output_tail?: string;
}

export interface AcceptancePackage {
  package_id: string;
  version: number;
}

interface GateTarget {
  repo: string;
  base_commit: string;
  commit?: string;
  populate?: (snapshot: string) => Promise<void>;
}

interface GateReport {
  tests: TestResult[];
  failed: string[];
  errors: string[];
  missing: string[];
  infra_error?: string;
}

export interface AcceptanceEvidence extends AcceptancePackage {
  passed: boolean;
  digest_ok: boolean;
  base: { commit: string; tests: TestResult[] } | null;
  patch: GateReport;
  resources: { patch?: RunTiming; moved_base?: RunTiming };
  moved_base?: GateReport;
  overlap?: string[];
  base_regressions?: string[];
}

export type AcceptanceGate = (target?: GateTarget) => Promise<AcceptanceEvidence>;
export type AcceptanceStore = ReturnType<typeof createAcceptanceStore>;

export interface AcceptanceProbe extends AcceptancePackage {
  state: "running" | "done";
  max_runs: number;
  hunks: ProbeHunk[];
  comment_only: ProbeHunk[];
  error?: string;
}

// Whole-token match: a short test name such as "add" must not match "address".
const tokenChar = /[A-Za-z0-9_-]/;
export function containsToken(text: string | undefined, token: string) {
  if (!text || !token) return false;
  for (let at = text.indexOf(token); at >= 0; at = text.indexOf(token, at + 1)) {
    const before = text[at - 1];
    const after = text[at + token.length];
    if ((before === undefined || !tokenChar.test(before)) && (after === undefined || !tokenChar.test(after))) return true;
  }
  return false;
}

export function acceptanceUnavailable(pkg: AcceptancePackage, infra_error: string): AcceptanceEvidence {
  return {
    ...pkg, passed: false, digest_ok: false, base: null,
    patch: { tests: [], failed: [], errors: [], missing: [], infra_error }, resources: {},
  };
}

interface TestProblem {
  test?: string;
  reason: "new_passes_on_base" | "new_error_on_base" | "keep_not_passing_on_base" | "unstable" |
    "test_set_changed" | "no_new_tests";
}

interface AcceptanceRecord {
  package_id: string;
  version: number;
  owner_pid: number;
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
  stalled?: boolean;
  base_check: { runs: RunReport[]; problems: TestProblem[] };
  error?: string;
  output_tail?: string;
  reason?: string;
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

async function validateSource(source: string, repo: string) {
  if (!isAbsolute(source)) throw new Error("source_dir must be absolute");
  let sourceDir: string;
  try {
    const path = source.replace(/\/+$/, "") || "/";
    if (!(await lstat(path)).isDirectory()) throw new Error();
    sourceDir = await realpath(path);
  } catch {
    throw new Error("source_dir must be an existing directory");
  }
  const fromRepo = relative(repo, sourceDir);
  if (!fromRepo || (fromRepo !== ".." && !fromRepo.startsWith(`..${sep}`) && !isAbsolute(fromRepo))) {
    throw new Error("source_dir must be outside the repository");
  }
  try {
    return { sourceDir, digest: await stagedDigest(sourceDir) };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("source_dir must ")) throw error;
    throw new Error("source_dir could not be read");
  }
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
  onRevision?: (pkg: AcceptancePackage, reason: string) => Promise<void>,
) {
  const records = new Map<string, AcceptanceRecord>();
  const active = new Map<string, { controller: AbortController; done: Promise<void> }>();
  const jobRuns = new Map<string, {
    controller: AbortController;
    done: Promise<AcceptanceEvidence>;
    status: { step: string; stalled: boolean };
  }>();
  const probes = new Map<string, {
    controller: AbortController;
    done: Promise<string | undefined>;
    status: { step: string; stalled: boolean };
    result?: AcceptanceProbe;
  }>();
  const recordPath = (id: string, suffix = "") => join(dir, `${id}${suffix}.json`);
  const uuid = String.raw`[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}`;
  const packageId = new RegExp(`^${uuid}$`);

  function read(id: string, suffix = ""): AcceptanceRecord | undefined {
    if (!packageId.test(id)) return;
    try {
      const record = JSON.parse(readFileSync(recordPath(id, suffix), "utf8")) as AcceptanceRecord;
      if (record?.package_id === id) return record;
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  function persist(record: AcceptanceRecord, suffix = "", exclusive = false) {
    const { output_tail, base_check, ...metadata } = record;
    const runs = base_check.runs.map(({ output_tail, tests, ...timing }) => ({
      ...timing, tests: tests?.map(({ test, kind, outcome }) => ({ test, kind, outcome })),
    }));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = join(dir, `.${record.package_id}-${randomUUID()}.tmp`);
    try {
      writeFileSync(temp, JSON.stringify({ ...metadata, base_check: { ...base_check, runs } }), { mode: 0o600 });
      const path = recordPath(record.package_id, suffix);
      if (exclusive) linkSync(temp, path);
      else renameSync(temp, path);
    } finally {
      rmSync(temp, { force: true });
    }
  }

  function finish(record: AcceptanceRecord, state: AcceptanceRecord["state"], error?: string) {
    Object.assign(record, { state, step: "done", error });
  }

  function recoverInterrupted() {
    let files: string[];
    try {
      files = readdirSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      const [id, kind, extension] = file.split(".");
      if (kind !== "json" && !(kind === "pending" && extension === "json")) continue;
      const suffix = kind === "pending" ? ".pending" : "";
      const record = read(id, suffix);
      if (!record || (!suffix && record.state !== "checking") || !ownerExited(record.owner_pid)) continue;
      // The owner may have saved its verdict and exited since the first read.
      const latest = read(id, suffix);
      if (!latest || latest.owner_pid !== record.owner_pid || (!suffix && latest.state !== "checking")) continue;
      if (latest.state === "checking") finish(latest, "infra_error", "interrupted");
      persistVerdict(latest);
    }
  }
  recoverInterrupted();

  function persistVerdict(record: AcceptanceRecord) {
    try {
      if (record.version === 1) persist(record);
      else {
        const id = record.package_id;
        persist(record, ".pending");
        renameSync(recordPath(id, ".pending"), recordPath(id, record.state === "frozen" ? "" : ".rejected"));
      }
    } catch { finish(record, "infra_error", "metadata write failed"); }
  }

  async function runPackage(
    record: AcceptanceRecord,
    options: Parameters<typeof runAcceptance>[3],
    target = { repo: record.repo, base_commit: record.base_commit },
  ) {
    let digest_ok = false;
    const { results, test_output_tail, infra_error, cleanup_failed, output_tail, ...timing } = await runAcceptance(
      engine, { ...record, ...target, source_repo: record.repo },
      (output) => (digest_ok = containerDigest(output) === record.digest), options,
    );
    const report: RunReport = { ...timing, infra_error, output_tail };
    if (results) {
      try { report.tests = parseResults(results); } catch { report.infra_error ??= "invalid results"; }
    }
    if (!report.tests) report.output_tail ??= test_output_tail;
    return { report, timing, digest_ok, cleanup_failed };
  }

  async function checkBase(record: AcceptanceRecord, signal: AbortSignal) {
    try {
      const { runs } = record.base_check;
      for (let run = 1; run <= 2; run++) {
        const { report } = await runPackage(record, {
          signal,
          onStep: (step) => { record.step = `base_${run}:${step}`; },
          onStall: (stalled) => { record.stalled = stalled; },
        });
        runs.push(report);
        if (signal.aborted) {
          finish(record, "infra_error", report.infra_error ?? "cancelled");
          return;
        }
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
    } finally {
      persistVerdict(record);
    }
  }

  function frozenRecord(id: string) {
    const record = read(id);
    return record?.state === "frozen" ? record : undefined;
  }

  function status(id: string) {
    const current = read(id);
    const local = records.get(id);
    // Only use in-memory progress and diagnostics for this exact staged record.
    const withProgress = (record: AcceptanceRecord | undefined) => {
      if (local && record && local.version === record.version && local.digest === record.digest &&
        local.owner_pid === record.owner_pid && local.reason === record.reason &&
        (local.state === record.state || record.state === "checking")) return local;
      return record;
    };
    const pending = read(id, ".pending");
    const candidate = withProgress(pending ?? read(id, ".rejected"));
    if (candidate && candidate.version > (current?.version ?? 0)) {
      if (pending && candidate.state === "frozen") {
        return { ...candidate, state: "checking" as const, step: "publish", active_version: current?.version };
      }
      return { ...candidate, active_version: current?.version };
    }
    return withProgress(current);
  }

  async function stage(record: AcceptanceRecord, sourceDir: string) {
    const { package_id, version } = record;
    const revision = version > 1;
    try {
      persist(record, revision ? ".pending" : "", revision);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("acceptance revision already in progress");
      throw new Error("acceptance metadata write failed");
    }
    if (revision && frozenRecord(package_id)?.version !== version - 1) {
      rmSync(recordPath(package_id, ".pending"));
      throw new Error("active package version changed during revision staging");
    }
    records.set(package_id, record);
    try {
      // Retry uses the next version again. Clear any files left by a rejected or interrupted attempt.
      if (revision) await engine.clearVolume(record.volume);
      await engine.fill(record, sourceDir);
      const controller = new AbortController();
      const done = new Promise<void>((resolve) => setImmediate(resolve))
        .then(async () => {
          await checkBase(record, controller.signal);
          if (revision && record.state === "frozen") await onRevision?.({ package_id, version }, record.reason!);
        })
        .finally(() => { active.delete(package_id); });
      active.set(package_id, { controller, done });
    } catch (error) {
      finish(record, "infra_error", "package copy failed");
      if (error instanceof DockerCommandError) record.output_tail = error.output_tail;
      persistVerdict(record);
    }
    return { package_id, version, state: "checking" as const };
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
      const { sourceDir, digest } = await validateSource(input.source_dir, repo);
      const package_id = randomUUID();
      return stage({
        package_id, version: 1, state: "checking", owner_pid: process.pid, repo, cwd, base_commit, image: input.image, digest,
        setup_commands: input.setup_commands ?? [], network: input.network ?? "bridge",
        volume: `c2c-acc-${package_id}-v1`, step: "copy", base_check: { runs: [], problems: [] },
      }, sourceDir);
    },
    async revise({ package_id, source_dir, reason }: ReviseInput) {
      const original = frozenRecord(package_id);
      if (!original) throw new Error("acceptance package must be frozen before revision");
      if (!reason.trim()) throw new Error("revision reason must not be blank");
      const { sourceDir, digest } = await validateSource(source_dir, original.repo);
      if (read(package_id, ".pending") || active.has(package_id)) throw new Error("acceptance revision already in progress");
      const { repo, cwd, base_commit, image, setup_commands, network, version } = frozenRecord(package_id)!;
      return stage({
        package_id, version: version + 1, owner_pid: process.pid, repo, cwd, base_commit, image, setup_commands, network,
        digest, volume: `c2c-acc-${package_id}-v${version + 1}`, reason,
        state: "checking", step: "copy", base_check: { runs: [], problems: [] },
      }, sourceDir);
    },
    async cancel(id: string) {
      const check = active.get(id);
      const record = records.get(id);
      if (!check || record?.state !== "checking") throw new Error("no active acceptance run for package_id on this server");
      check.controller.abort();
      await check.done;
      if (record.error !== "cancelled") throw new Error(record.error ?? "acceptance cancellation failed");
      return { package_id: id, state: record.state, error: record.error };
    },
    status,
    frozenRecord,
    exposureMatch(text: string) {
      const command = text.replace(/\\\r?\n/g, "");
      return /c2c-acc-|C2C_ACCEPTANCE_DIR|\.claude2codex\/acceptance/.test(text)
        || text.includes(resolve(dir))
        || /\bdocker\s+(?:container\s+)?(?:volume|cp)\b/.test(command)
        || /\bdocker\s+(?:container\s+)?(?:run|create)\s+[^;&|\n]*?(?<!\S)(?:-v(?:\s|=|(?=[^\s:]+:)|$)|--(?:mount|volume)(?:\s|=|$))/.test(command)
        || (text.match(new RegExp(uuid, "g")) ?? []).some((id) => existsSync(recordPath(id)));
    },
    requireFrozen(id: string, ...workerText: (string | undefined)[]): AcceptancePackage {
      const frozen = frozenRecord(id);
      if (!frozen) {
        if (!status(id)) throw new Error("unknown acceptance_package");
        throw new Error("acceptance_package must be frozen");
      }
      const identifiers = [frozen.package_id, frozen.volume, ...frozen.base_check.runs[0].tests!.map(({ test }) => test)];
      if (workerText.some((text) => identifiers.some((identifier) => identifier && containsToken(text, identifier)))) {
        throw new Error("Codex contract contains a private acceptance identifier");
      }
      return { package_id: frozen.package_id, version: frozen.version };
    },
    runJob(jobId: string, pkg: AcceptancePackage, phase: "patch" | "merge", target?: GateTarget): Promise<AcceptanceEvidence> {
      const probe = probes.get(jobId);
      if (probe) {
        // Revision and merge still run their normal gates after probe cleanup.
        return probe.done.then(() => this.runJob(jobId, pkg, phase, target));
      }
      const record = frozenRecord(pkg.package_id);
      if (record?.state !== "frozen" || record.version !== pkg.version) {
        return Promise.resolve(acceptanceUnavailable(pkg, "frozen package version unavailable"));
      }
      const frozen = record.base_check.runs[0].tests!.map(({ test, kind, outcome }) => ({ test, kind, outcome }));
      const base = { commit: record.base_commit, tests: frozen };
      if (!target) {
        const evidence = acceptanceUnavailable(pkg, "acceptance requires a git snapshot");
        return Promise.resolve({ ...evidence, base, patch: { ...evidence.patch, missing: frozen.map(({ test }) => test) } });
      }
      const controller = new AbortController();
      const progress = { step: `${phase}:disk`, stalled: false };
      const run = async (label: string, commit: string, populate?: GateTarget["populate"]) => {
        const { report, timing, digest_ok } = await runPackage(record, {
          signal: controller.signal,
          onStep: (step) => { progress.step = `${label}:${step}`; },
          onStall: (stalled) => { progress.stalled = stalled; },
          populate,
        }, { repo: target.repo, base_commit: commit });
        const tests = report.tests ?? [];
        const names = new Set(tests.map(({ test }) => test));
        const result: GateReport = {
          tests,
          failed: tests.filter(({ outcome }) => outcome === "fail").map(({ test }) => test),
          errors: tests.filter(({ outcome }) => outcome === "error").map(({ test }) => test),
          missing: frozen.filter(({ test }) => !names.has(test)).map(({ test }) => test),
          infra_error: report.infra_error,
        };
        return { result, timing, digest_ok };
      };
      const done = (async (): Promise<AcceptanceEvidence> => {
        const patch = await run(phase, target.commit ?? target.base_commit, target.populate);
        const { failed, errors, missing, infra_error } = patch.result;
        const evidence: AcceptanceEvidence = {
          ...pkg, base, patch: patch.result, digest_ok: patch.digest_ok, resources: { patch: patch.timing },
          passed: !infra_error && !failed.length && !errors.length && !missing.length,
        };
        if (target.base_commit !== record.base_commit && !controller.signal.aborted) {
          const moved = await run("base", target.base_commit);
          const outcomes = new Map(moved.result.tests.map(({ test, outcome }) => [test, outcome]));
          evidence.moved_base = moved.result;
          evidence.resources.moved_base = moved.timing;
          evidence.overlap = frozen.filter(({ test, kind }) => kind === "new" && outcomes.get(test) === "pass").map(({ test }) => test);
          evidence.base_regressions = frozen.filter(({ test, kind }) => kind === "keep" && outcomes.get(test) !== "pass").map(({ test }) => test);
        }
        return evidence;
      })().finally(() => { jobRuns.delete(jobId); });
      jobRuns.set(jobId, { controller, done, status: progress });
      return done;
    },
    async startProbe(
      jobId: string, evidence: AcceptanceEvidence, max_runs: number,
      prepare: () => Promise<ReturnType<typeof prepareProbe> & { repo: string; base: string }>,
      save: (result: AcceptanceProbe) => void,
    ) {
      if (probes.has(jobId) || jobRuns.has(jobId)) throw new Error("acceptance run already in progress for job_id");
      const { package_id, version } = evidence;
      const record = frozenRecord(package_id);
      if (!record || record.version !== version) throw new Error("frozen package version unavailable");
      const controller = new AbortController();
      const status = { step: "probe:prepare", stalled: false };
      const prepared = Promise.resolve().then(prepare);
      const ready = prepared.then(({ blocks, comment_only }): AcceptanceProbe => ({
        package_id, version, state: "running", max_runs, hunks: blocks.map(({ hunk }) => hunk), comment_only,
      }));
      const done = ready.then(async (result) => {
        probes.get(jobId)!.result = result;
        const { blocks, patch, repo, base } = await prepared;
        const expected = new Set(evidence.patch.tests.map(({ test }) => test));
        for (const { hunk, reverse } of blocks.slice(0, max_runs)) {
          if (controller.signal.aborted) break;
          const { report, cleanup_failed } = await runPackage(record, {
            signal: controller.signal,
            onStep: (step) => { status.step = `probe:${hunk.index}:${step}`; },
            onStall: (stalled) => { status.stalled = stalled; },
            populate: populateProbeSnapshot(repo, base, patch, reverse),
          }, { repo, base_commit: base });
          const tests = report.tests ?? [];
          const seen = new Set(tests.map(({ test }) => test));
          const expectedResults = tests.filter(({ test }) => expected.has(test));
          hunk.failed = expectedResults.filter(({ outcome }) => outcome === "fail").map(({ test }) => test);
          hunk.errors = expectedResults.filter(({ outcome }) => outcome === "error").map(({ test }) => test);
          hunk.missing = [...expected].filter((test) => !seen.has(test));
          if (report.infra_error) {
            hunk.status = "infra_error";
            hunk.infra_error = report.infra_error;
          } else if (tests.some(({ outcome }) => outcome !== "pass")) {
            hunk.status = "proven";
          } else if (!hunk.missing.length) {
            hunk.status = "unproven";
          } else {
            hunk.status = "infra_error";
            hunk.infra_error = "missing tests";
          }
          if (cleanup_failed) {
            result.error = "cleanup failed";
            break;
          }
        }
        if (controller.signal.aborted) result.error ??= "cancelled";
        result.state = "done";
        save(result);
        return result.error;
      }, () => controller.signal.aborted ? "cancelled" : undefined).finally(() => { probes.delete(jobId); });
      probes.set(jobId, { controller, done, status });
      return ready;
    },
    probeResult: (id: string) => probes.get(id)?.result,
    jobStatus: (id: string) => (jobRuns.get(id) ?? probes.get(id))?.status,
    async cancelJob(id: string) {
      const probe = probes.get(id);
      if (probe) {
        probe.controller.abort();
        const error = await probe.done;
        if (error !== "cancelled") throw new Error(error ?? "acceptance cancellation failed");
        return { job_id: id, state: "infra_error", error };
      }
      const run = jobRuns.get(id);
      if (!run) throw new Error("no active acceptance run for job_id on this server");
      run.controller.abort();
      const evidence = await run.done;
      const error = (evidence.moved_base ?? evidence.patch).infra_error;
      if (error !== "cancelled") throw new Error(error ?? "acceptance cancellation failed");
      return { job_id: id, state: "infra_error", error };
    },
  };
}
