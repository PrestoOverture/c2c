import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, statfsSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAcceptanceStore, type AcceptanceProbe } from "../src/acceptance.ts";
import { committedProbePatch, prepareProbe } from "../src/acceptance-probe.ts";
import type { ContainerEngine, ContainerRun } from "../src/runner.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const script = "# staging script with private text\n";
const privateFile = "private package\\data\nfile";
const privateContents = "unpublished fixture contents";
const sha = (data: string) => createHash("sha256").update(data).digest("hex");
const novel = (outcome: string) => JSON.stringify({ test: "feature", item: "SC1", kind: "new", outcome }) + "\n";
const kept = (outcome: string) => JSON.stringify({ test: "regression", kind: "keep", outcome }) + "\n";

class FakeEngine implements ContainerEngine {
  readonly runs = new Map<string, ContainerRun>();
  seen: ContainerRun[] = [];
  checksums = Buffer.alloc(0);
  corruptRun?: number;
  beforeStart?: () => Promise<void>;
  beforeTest?: (run: ContainerRun, opts: Parameters<ContainerEngine["exec"]>[2]) => Promise<void>;
  cpu = 0;
  samples = 0;
  expectedScratchBytes: number[] = [];
  constructor(private readonly results: (string | undefined)[] = [novel("fail"), novel("fail")]) {}

  async fill(_pkg: unknown, source: string) {
    // Emit GNU checksum format in reverse order with the filename framing
    // supplied by find. Read the sources now, as Docker does during staging.
    const entry = sha(readFileSync(join(source, "run.sh"), "utf8"));
    const fixture = sha(readFileSync(join(source, privateFile), "utf8"));
    const escaped = privateFile.replaceAll("\\", "\\\\").replaceAll("\n", "\\n");
    this.checksums = Buffer.from(`./run.sh\0${entry}  ./run.sh\n./${privateFile}\0\\${fixture}  ./${escaped}\n`);
  }

  async clearVolume() {
    this.checksums = Buffer.alloc(0);
  }

  async start(run: ContainerRun) {
    this.seen.push(run);
    await this.beforeStart?.();
    this.runs.set(run.name, run);
  }

  async exec(name: string, args: string[], opts: Parameters<ContainerEngine["exec"]>[2]) {
    const run = this.runs.get(name)!;
    const index = this.seen.indexOf(run);
    let stdout = Buffer.alloc(0);
    if (args[0] === "find") {
      stdout = this.corruptRun === index ? Buffer.alloc(0) : this.checksums;
    }
    if (args[1] === "/acceptance/run.sh") {
      await this.beforeTest?.(run, opts);
      expect(readFileSync(join(run.snapshot, "tracked"), "utf8")).toBe("base");
      const output = this.results[index];
      if (output !== undefined) writeFileSync(join(run.out, "results.jsonl"), output);
      this.expectedScratchBytes.push(
        statSync(join(run.snapshot, ".git")).size + Buffer.byteLength("basesubdirectory") + Buffer.byteLength(output ?? ""),
      );
      return { exit_code: 7, duration_ms: 5, stdout };
    }
    return { exit_code: 0, duration_ms: 3, stdout };
  }

  async sampleCpu(name: string) {
    this.samples++;
    return this.runs.has(name) ? this.cpu : undefined;
  }

  async remove(name: string) {
    this.runs.delete(name);
  }
}

function fixture(engine = new FakeEngine()) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "c2c-acceptance-test-")));
  roots.push(root);
  const repo = join(root, "repo with trailing space ");
  const cwd = join(repo, "sub");
  const source_dir = join(root, "staging");
  const metadata = join(root, "metadata");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(source_dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q");
  writeFileSync(join(repo, "tracked"), "base");
  writeFileSync(join(cwd, "tracked"), "subdirectory");
  git("add", ".");
  git("-c", "user.name=Acceptance Test", "-c", "user.email=test@example.com", "commit", "-qm", "base");
  const base_commit = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "tracked"), "later");
  git("-c", "user.name=Acceptance Test", "-c", "user.email=test@example.com", "commit", "-qam", "later");
  writeFileSync(join(source_dir, "run.sh"), script);
  writeFileSync(join(source_dir, privateFile), privateContents);
  return {
    root, repo, metadata, git, engine,
    store: createAcceptanceStore(metadata, engine),
    input: { cwd, source_dir, image: "alpine", base_commit },
  };
}

type Store = ReturnType<typeof createAcceptanceStore>;
async function done(store: Store, id: string) {
  for (let attempt = 0; attempt < 300; attempt++) {
    const record = store.status(id);
    if (record && record.state !== "checking") return record;
    await Bun.sleep(10);
  }
  throw new Error("timed out waiting for acceptance checks");
}

async function until(check: () => boolean) {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (check()) return;
    await Bun.sleep(10);
  }
  throw new Error("timed out waiting for acceptance activity");
}

test("freezes two base failures and passing keep tests, persisting only metadata", async () => {
  const results = novel("fail") + kept("pass");
  const f = fixture(new FakeEngine([results, kept("pass") + novel("fail")]));
  const started = await f.store.freeze({ ...f.input, setup_commands: ["setup one", "setup two"] });
  expect(started).toEqual({ package_id: expect.any(String), version: 1, state: "checking" });
  expect(f.store.status(started.package_id)?.state).toBe("checking");
  expect(existsSync(f.input.source_dir)).toBe(true);
  rmSync(f.input.source_dir, { recursive: true });
  const result = await done(f.store, started.package_id);
  expect(result).toMatchObject({ state: "frozen", network: "bridge", base_commit: f.input.base_commit });
  expect(result.digest).toBe(sha(`${sha(privateContents)}  ./${privateFile}\n${sha(script)}  ./run.sh\n`));
  expect(result.base_check.problems).toEqual([]);
  expect(result.base_check.runs).toHaveLength(2);
  for (const [index, run] of result.base_check.runs.entries()) {
    expect(run).toMatchObject({
      setup_duration_ms: 6, test_duration_ms: 5, scratch_bytes: f.engine.expectedScratchBytes[index], exit_code: 7,
    });
    expect(run.tests).toContainEqual({ test: "feature", item: "SC1", kind: "new", outcome: "fail" });
  }
  expect(f.engine.seen[0].snapshot).not.toBe(f.engine.seen[1].snapshot);
  expect(f.engine.runs.size).toBe(0);
  const stored = readFileSync(join(f.metadata, `${started.package_id}.json`), "utf8");
  for (const secret of [f.input.source_dir, "run.sh", "private package", privateContents, script.trim()]) {
    expect(stored).not.toContain(secret);
  }
  expect(createAcceptanceStore(f.metadata, f.engine).status(started.package_id)?.state).toBe("frozen");
});

test("records expected test names by outcome when reversing individual hunks", async () => {
  const baseResults = novel("fail") + kept("pass");
  const passing = novel("pass") + kept("pass");
  const detail = "private assertion detail";
  const assertion = JSON.stringify({ test: "feature", kind: "new", outcome: "fail", detail }) + "\n";
  const unexpected = JSON.stringify({ test: "unexpected", kind: "keep", outcome: "fail" }) + "\n";
  const f = fixture(new FakeEngine([
    baseResults, baseResults, passing, assertion + kept("pass"), novel("error") + kept("error") + unexpected,
    novel("pass"), passing,
  ]));
  const files = ["a-assertion.js", "b-error.js", "c-missing.js", "d-unused.js", "e-skipped.js"];
  writeFileSync(join(f.repo, "tracked"), "base");
  for (const file of files) writeFileSync(join(f.repo, file), "export const value = 1;\n");
  writeFileSync(join(f.repo, "notes.md"), "Feature notes\n");
  f.git("add", ".");
  f.git("-c", "user.name=Acceptance Test", "-c", "user.email=test@example.com", "commit", "-qm", "patch");
  const commit = f.git("rev-parse", "HEAD");
  const base = f.input.base_commit;
  const { package_id, version } = await f.store.freeze(f.input);
  expect((await done(f.store, package_id)).state).toBe("frozen");
  const target = { repo: f.repo, base_commit: base, commit };
  const evidence = await f.store.runJob("job", { package_id, version }, "patch", target);
  expect(evidence.passed).toBe(true);

  const reversed: string[][] = [];
  f.engine.beforeTest = async (run) => {
    reversed.push(files.filter((file) => !existsSync(join(run.snapshot, file))));
  };
  const completed = Promise.withResolvers<AcceptanceProbe>();
  await f.store.startProbe("job", evidence, 4, async () => {
    const raw = await committedProbePatch(f.repo, base, commit);
    return { ...prepareProbe(raw, [], {}), repo: f.repo, base };
  }, completed.resolve);
  const result = await completed.promise;
  expect(reversed).toEqual(files.slice(0, 4).map((file) => [file]));
  expect(result.hunks).toMatchObject([
    { file: files[0], status: "proven", failed: ["feature"], errors: [], missing: [] },
    { file: files[1], status: "proven", failed: [], errors: ["feature", "regression"], missing: [] },
    { file: files[2], status: "infra_error", infra_error: "missing tests", failed: [], errors: [], missing: ["regression"] },
    { file: files[3], status: "unproven", failed: [], errors: [], missing: [] },
    { file: files[4], status: "not_run" },
  ]);
  expect(result.comment_only).toMatchObject([{ file: "notes.md", status: "not_run", comment_only: true }]);
  for (const hunk of [result.hunks[4], ...result.comment_only]) {
    for (const key of ["failed", "errors", "missing"]) expect(hunk).not.toHaveProperty(key);
  }
  expect(JSON.stringify(result)).not.toContain(detail);
});

test("reports stalls without stopping and clears them on file growth and command output", async () => {
  const f = fixture();
  const watchMs = process.env.C2C_ACCEPTANCE_WATCH_MS;
  const stallMs = process.env.C2C_ACCEPTANCE_STALL_MS;
  process.env.C2C_ACCEPTANCE_WATCH_MS = "10";
  process.env.C2C_ACCEPTANCE_STALL_MS = "100";
  let output: (() => void) | undefined;
  f.engine.cpu = 1.5;
  f.engine.beforeTest = (_run, opts) => new Promise((_resolve, reject) => {
    output = opts!.onOutput!;
    opts!.signal!.addEventListener("abort", () => reject(opts!.signal!.reason), { once: true });
  });
  let id: string | undefined;
  try {
    id = (await f.store.freeze(f.input)).package_id;
    const status = () => f.store.status(id!)!;
    await until(() => !!output);
    const run = f.engine.seen[0];
    await Bun.sleep(200);
    expect(f.engine.samples).toBeGreaterThan(2);
    expect(status().stalled).not.toBe(true);

    f.engine.cpu = 0;
    await until(() => status().stalled === true);
    await Bun.sleep(200);
    expect(status()).toMatchObject({ state: "checking", step: "base_1:test", stalled: true });
    expect(f.engine.runs.has(run.name)).toBe(true);

    writeFileSync(join(run.out, "progress"), "made progress");
    await until(() => status().stalled === false);
    await until(() => status().stalled === true);
    output!();
    expect(status().stalled).toBe(false);

    await expect(f.store.cancel(id)).resolves.toMatchObject({ state: "infra_error", error: "cancelled" });
    expect(status()).toMatchObject({ state: "infra_error", error: "cancelled", stalled: false });
    expect(createAcceptanceStore(f.metadata, f.engine).status(id)).toMatchObject({
      state: "infra_error", error: "cancelled",
    });
    expect(status().base_check.runs).toEqual([expect.objectContaining({
      infra_error: "cancelled", test_duration_ms: expect.any(Number), scratch_bytes: expect.any(Number),
    })]);
    expect(f.engine.seen).toHaveLength(1);
    expect(f.engine.runs.size).toBe(0);
    expect(existsSync(run.out)).toBe(false);
    expect(existsSync(run.snapshot)).toBe(false);
  } finally {
    if (watchMs === undefined) delete process.env.C2C_ACCEPTANCE_WATCH_MS;
    else process.env.C2C_ACCEPTANCE_WATCH_MS = watchMs;
    if (stallMs === undefined) delete process.env.C2C_ACCEPTANCE_STALL_MS;
    else process.env.C2C_ACCEPTANCE_STALL_MS = stallMs;
    if (id && f.store.status(id)?.state === "checking") await f.store.cancel(id);
  }
}, 15_000);

test("cancellation during container creation removes the container once it exists", async () => {
  const f = fixture();
  let release!: () => void;
  const starting = new Promise<void>((resolve) => { release = resolve; });
  f.engine.beforeStart = () => starting;
  const { package_id } = await f.store.freeze(f.input);
  try {
    await until(() => f.engine.seen.length === 1);
    const cancelled = f.store.cancel(package_id);
    release();
    await expect(cancelled).resolves.toMatchObject({ state: "infra_error", error: "cancelled" });
    expect(f.store.status(package_id)?.state).toBe("infra_error");
    expect(f.engine.runs.size).toBe(0);
    expect(f.engine.seen).toHaveLength(1);
  } finally {
    release();
    await done(f.store, package_id);
  }
});

test("refuses to start when temp volume free space is below the configured floor", async () => {
  const f = fixture();
  const minimum = process.env.C2C_MIN_FREE_GB;
  const { bavail, bsize } = statfsSync(tmpdir());
  process.env.C2C_MIN_FREE_GB = String(Math.ceil(bavail * bsize / 1024 ** 3) + 1);
  try {
    const { package_id } = await f.store.freeze(f.input);
    expect(await done(f.store, package_id)).toMatchObject({
      state: "infra_error", error: expect.stringContaining("insufficient free space"),
    });
    expect(f.engine.seen).toEqual([]);
  } finally {
    if (minimum === undefined) delete process.env.C2C_MIN_FREE_GB;
    else process.env.C2C_MIN_FREE_GB = minimum;
  }
});

type Problems = NonNullable<ReturnType<Store["status"]>>["base_check"]["problems"];
const verdicts: [string, string, string, Problems][] = [
  ["new test passes", novel("pass"), novel("pass"), [{ test: "feature", reason: "new_passes_on_base" }]],
  ["new test errors", novel("error"), novel("error"), [{ test: "feature", reason: "new_error_on_base" }]],
  ["outcome changes", novel("fail"), novel("error"), [{ test: "feature", reason: "unstable" }, { test: "feature", reason: "new_error_on_base" }]],
  ["keep test fails", novel("fail") + kept("fail"), novel("fail") + kept("fail"), [{ test: "regression", reason: "keep_not_passing_on_base" }]],
  ["test set changes", novel("fail"), novel("fail") + kept("pass"), [{ test: "regression", reason: "test_set_changed" }]],
  ["no new tests", kept("pass"), kept("pass"), [{ reason: "no_new_tests" }]],
];

for (const [name, first, second, problems] of verdicts) {
  test(`rejects when ${name}`, async () => {
    const f = fixture(new FakeEngine([first, second]));
    const { package_id } = await f.store.freeze(f.input);
    const result = await done(f.store, package_id);
    expect(result.state).toBe("rejected");
    expect(result.base_check.problems).toEqual(problems);
  });
}

const invalid: [string, string | undefined][] = [
  ["missing", undefined], ["empty", ""], ["malformed", novel("fail") + "private malformed line"],
  ["duplicate", novel("fail") + novel("fail")], ["missing a required field", '{"test":"feature","kind":"new"}'],
];

for (const [name, output] of invalid) {
  test(`reports infra_error when second run results are ${name}`, async () => {
    const f = fixture(new FakeEngine([novel("fail"), output]));
    const { package_id } = await f.store.freeze(f.input);
    const result = await done(f.store, package_id);
    expect(result.state).toBe("infra_error");
    expect(result.base_check.runs).toEqual([expect.objectContaining({ tests: expect.any(Array) }), expect.objectContaining({ infra_error: expect.any(String) })]);
    expect(JSON.stringify(result)).not.toContain("private malformed line");
  });
}

test("rejects invalid staging synchronously before a package is stored or run", async () => {
  const f = fixture();
  const inside = join(f.repo, "staging");
  mkdirSync(inside);
  writeFileSync(join(inside, "run.sh"), script);
  await expect(f.store.freeze({ ...f.input, source_dir: inside })).rejects.toThrow("outside the repository");
  await expect(f.store.freeze({ ...f.input, source_dir: "staging" })).rejects.toThrow("absolute");
  await expect(f.store.freeze({ ...f.input, cwd: f.root })).rejects.toThrow("git repository");
  await expect(f.store.freeze({ ...f.input, base_commit: "--help" })).rejects.toThrow("resolve to a commit");
  await expect(f.store.freeze({ ...f.input, image: "--help" })).rejects.toThrow("invalid image");
  const alias = join(f.root, "alias");
  symlinkSync(f.repo, alias);
  await expect(f.store.freeze({ ...f.input, source_dir: join(alias, "staging") })).rejects.toThrow("outside the repository");
  rmSync(join(f.input.source_dir, "run.sh"));
  await expect(f.store.freeze(f.input)).rejects.toThrow("regular run.sh");
  writeFileSync(join(f.input.source_dir, "run.sh"), script);
  const nested = join(f.input.source_dir, "nested");
  mkdirSync(nested);
  symlinkSync(join(f.input.source_dir, "run.sh"), join(nested, "private-link"));
  await expect(f.store.freeze(f.input)).rejects.toThrow("no symlinks");
  expect(existsSync(f.metadata)).toBe(false);
  expect(f.engine.seen).toEqual([]);
});

test("reports a second-run digest mismatch as infra_error", async () => {
  const f = fixture();
  f.engine.corruptRun = 1;
  const { package_id } = await f.store.freeze(f.input);
  const result = await done(f.store, package_id);
  expect(result).toMatchObject({ state: "infra_error", error: "package digest check failed" });
  expect(result.base_check.runs[1].test_duration_ms).toBeUndefined();
});

test("independent stores share records and leave a live owner's check alone", async () => {
  const f = fixture();
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  f.engine.beforeStart = () => wait;
  const { package_id } = await f.store.freeze(f.input);
  let other: Store | undefined;
  let secondId: string | undefined;
  try {
    const fromChild = execFileSync(process.execPath, ["-e", `
      import { createAcceptanceStore } from ${JSON.stringify(import.meta.resolve("../src/acceptance.ts"))};
      const [dir, id] = process.argv.slice(-2);
      console.log(JSON.stringify(createAcceptanceStore(dir).status(id)));
    `, f.metadata, package_id], { encoding: "utf8" });
    expect(JSON.parse(fromChild)).toMatchObject({ state: "checking", owner_pid: process.pid });

    other = createAcceptanceStore(f.metadata, new FakeEngine());
    expect(other.status(package_id)?.state).toBe("checking");
    secondId = (await other.freeze(f.input)).package_id;
    expect((await done(other, secondId)).state).toBe("frozen");
    expect(f.store.status(secondId)?.state).toBe("frozen");
  } finally {
    release();
    await done(f.store, package_id);
  }
  expect(other.status(package_id)?.state).toBe("frozen");
  expect(readdirSync(f.metadata).sort()).toEqual([`${package_id}.json`, `${secondId}.json`].sort());
  const reopened = createAcceptanceStore(f.metadata, f.engine);
  expect(reopened.status(package_id)?.state).toBe("frozen");
  expect(reopened.status(secondId)?.state).toBe("frozen");
});

test("marks a persisted checking record with a dead owner interrupted at startup", async () => {
  const f = fixture();
  const { package_id } = await f.store.freeze(f.input);
  await done(f.store, package_id);
  const deadPid = Number(execFileSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" }));
  expect(() => process.kill(deadPid, 0)).toThrow();
  const path = join(f.metadata, `${package_id}.json`);
  const record = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...record, owner_pid: deadPid, state: "checking", step: "copy" }));
  const restarted = createAcceptanceStore(f.metadata, f.engine);
  expect(restarted.status(package_id)).toMatchObject({ state: "infra_error", error: "interrupted" });
  expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ state: "infra_error", error: "interrupted" });
});

test("test details remain in status memory and stay out of every metadata file", async () => {
  const detail = "private expected value from hidden test";
  const output = JSON.stringify({ test: "feature", kind: "new", outcome: "fail", detail });
  const f = fixture(new FakeEngine([output, output]));
  const { package_id } = await f.store.freeze(f.input);
  const record = await done(f.store, package_id);
  expect(record.base_check.runs[0].tests).toEqual([{ test: "feature", kind: "new", outcome: "fail", detail }]);
  for (const file of readdirSync(f.metadata)) {
    const stored = readFileSync(join(f.metadata, file), "utf8");
    expect(stored).not.toContain(detail);
    expect(stored).not.toContain('"detail"');
  }
  const reopened = createAcceptanceStore(f.metadata, f.engine).status(package_id);
  expect(reopened?.base_check.runs[0].tests).toEqual([{ test: "feature", kind: "new", outcome: "fail" }]);
});

import { containsToken } from "../src/acceptance.ts";
test("private identifier check matches whole tokens only", () => {
  expect(containsToken("store the address", "add")).toBe(false);
  expect(containsToken("call add twice", "add")).toBe(true);
  expect(containsToken("see `import_two_files`.", "import_two_files")).toBe(true);
  expect(containsToken("import_two_files_more", "import_two_files")).toBe(false);
  expect(containsToken(undefined, "add")).toBe(false);
});
