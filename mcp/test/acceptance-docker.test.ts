import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

function fixture(script: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "c2c-docker-test-")));
  const cwd = join(root, "repo");
  const source_dir = join(root, "staging package");
  const metadata = join(root, "acceptance");
  mkdirSync(cwd);
  mkdirSync(source_dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  const commit = (message: string) => {
    git("add", ".");
    git("-c", "user.name=Acceptance Test", "-c", "user.email=test@example.com", "commit", "-qm", message);
  };
  git("init", "-q", "-b", "main");
  writeFileSync(join(cwd, "tracked"), "base");
  commit("base");
  writeFileSync(join(source_dir, "run.sh"), script);
  return { root, metadata, git, commit, input: { cwd, source_dir, image: "alpine" } };
}

async function connect(f: ReturnType<typeof fixture>, env: Record<string, string> = {}) {
  const client = new Client({ name: "acceptance-docker-test", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [join(import.meta.dir, "../src/server.ts")], stderr: "pipe",
    env: {
      ...process.env as Record<string, string>,
      C2C_STATE_DIR: join(f.root, "jobs"), C2C_ACCEPTANCE_DIR: f.metadata, C2C_LOG_LEVEL: "silent", ...env,
    },
  }));
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError ?? false).toBe(false);
  const content = (result.content as { text: string }[])[0];
  return JSON.parse(content.text);
}

async function done(client: Client, package_id: string) {
  return await waitForStatus(client, package_id, (status) => status.state !== "checking");
}

async function waitForStatus(
  client: Client, package_id: string, check: (status: { state: string; stalled?: boolean; step: string }) => boolean,
) {
  for (let i = 0; i < 600; i++) {
    const status = await call(client, "codex_acceptance_status", { package_id });
    if (check(status)) return status;
    await Bun.sleep(50);
  }
  throw new Error("timed out waiting for acceptance checks");
}

async function waitForJob(client: Client, job_id: string, check?: (status: any) => boolean) {
  for (let i = 0; i < 600; i++) {
    const status = await call(client, "codex_status", { job_id });
    if (check?.(status) || ["done", "error", "timeout"].includes(status.state)) {
      if (!check) expect(status.state).toBe("done");
      return status;
    }
    await Bun.sleep(50);
  }
  throw new Error("timed out waiting for the acceptance job");
}

type Failure = "setup" | "create" | "run" | "missing" | "invalid";
const dockerError = "image pull failed";
const dockerStderr = "x".repeat(2100) + dockerError;
const privateOutput = ["private command stdout", "private command stderr"];

function dockerStub(f: ReturnType<typeof fixture>, script: string, failure?: Failure, runScript = false) {
  const bin = join(f.root, "docker-stub");
  const log = join(f.root, "argv.jsonl");
  const digest = createHash("sha256").update(script).digest("hex");
  writeFileSync(bin, `#!${process.execPath}
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
const argv = process.argv.slice(2);
const failure = ${JSON.stringify(failure)};
const log = ${JSON.stringify(log)};
const state = (name) => log + "." + name;
appendFileSync(log, JSON.stringify(argv) + "\\n");
const orphans = ${JSON.stringify(join(f.root, "orphans"))};
if (argv[0] === "ps" && existsSync(orphans)) process.stdout.write(readFileSync(orphans));
if ((failure === "create" && argv[0] === "container") || (failure === "run" && argv[0] === "run")) {
  process.stderr.write(${JSON.stringify(dockerStderr)});
  process.exit(1);
}
if (failure === "create" && argv[0] === "rm") {
  process.stderr.write("helper does not exist");
  process.exit(1);
}
const mounts = argv.filter((_, index) => argv[index - 1] === "-v");
if (argv[0] === "container" && argv[1] === "create") {
  const volume = argv[argv.indexOf("--mount") + 1].split(",").find((field) => field.startsWith("source=")).slice(7);
  writeFileSync(state(argv[argv.indexOf("--name") + 1]), volume);
}
if (argv[0] === "cp") {
  const volume = readFileSync(state(argv[2].split(":")[0]), "utf8");
  copyFileSync(argv[1] + "/run.sh", state(volume));
}
if (argv[0] === "volume" && argv[1] === "rm") rmSync(state(argv.at(-1)), { force: true });
if (argv[0] === "run") writeFileSync(state(argv[argv.indexOf("--name") + 1]), JSON.stringify({
  out: mounts.find((mount) => mount.endsWith(":/out")).slice(0, -5),
  work: mounts.find((mount) => mount.endsWith(":/work")).slice(0, -6),
  volume: mounts.find((mount) => mount.endsWith(":/acceptance:ro")).slice(0, -15),
}));
if (argv[0] === "inspect") process.stdout.write("true");
if (argv[0] === "stats") process.stdout.write("0.00%");
if (argv[0] === "exec" && argv.includes("find")) {
  if (${runScript}) {
    const { volume } = JSON.parse(readFileSync(state(argv[3]), "utf8"));
    const checksum = createHash("sha256").update(readFileSync(state(volume))).digest("hex");
    process.stdout.write("./run.sh\\0" + checksum + "  ./run.sh\\n");
  } else process.stdout.write(${JSON.stringify(`./run.sh\0${digest}  ./run.sh\n`)});
}
if (argv[0] === "exec" && argv.includes("first setup")) {
  process.stdout.write(${JSON.stringify(privateOutput[0])});
  process.stderr.write(${JSON.stringify(privateOutput[1])});
  if (failure === "setup") process.exit(4);
}
if (argv[0] === "exec" && argv.at(-1) === "/acceptance/run.sh") {
  const { out, work, volume } = JSON.parse(readFileSync(state(argv[1]), "utf8"));
  if (${runScript}) {
    while (volume.endsWith("-v2") && existsSync(${JSON.stringify(join(f.root, "hold-revision"))})) await Bun.sleep(20);
    if (existsSync(work + "/pause.txt")) await Bun.sleep(120_000);
    const probeRoot = ${JSON.stringify(f.root)};
    const hold = probeRoot + "/hold-probe";
    if (existsSync(hold) && readFileSync(work + "/code.js", "utf8").includes('feature = "base"')) {
      await new Promise((resolve) => {
        function release() {
          if (existsSync(hold)) return;
          watcher.close();
          resolve();
        }
        const watcher = watch(probeRoot, release);
        writeFileSync(probeRoot + "/probe-entered", "");
        release();
      });
    }
    const result = spawnSync("sh", [state(volume)], {
      cwd: work, env: { C2C_OUT: out }, stdio: "inherit",
    });
    process.exit(result.status ?? 1);
  }
  process.stdout.write(${JSON.stringify(privateOutput[0])});
  process.stderr.write(${JSON.stringify(privateOutput[1])});
  if (failure !== "missing") {
    writeFileSync(out + "/results.jsonl", failure === "invalid" ? "not JSON" : '{"test":"feature","kind":"new","outcome":"fail"}\\n');
  }
  process.exit(19);
}
`, { mode: 0o700 });
  return { bin, log };
}

function dockerCalls(log: string): string[][] {
  return readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
}

function expectNoDiagnosticsOnDisk(dir: string, ...output: string[]) {
  for (const file of readdirSync(dir)) {
    const stored = readFileSync(join(dir, file), "utf8");
    expect(stored).not.toContain('"output_tail"');
    for (const fragment of output) expect(stored).not.toContain(fragment);
  }
}

for (const setupFails of [false, true]) {
  test(`Docker argv and cleanup when setup ${setupFails ? "fails" : "succeeds"}`, async () => {
    const script = "# private script body\n";
    const f = fixture(script);
    const { bin, log } = dockerStub(f, script, setupFails ? "setup" : undefined);
    const before = f.git("worktree", "list", "--porcelain");
    let client: Client | undefined;
    try {
      client = await connect(f, { C2C_DOCKER_BIN: bin, C2C_TEST_HOST_SECRET: "never forward this" });
      const setup_commands = ["first setup", "second setup"];
      const started = await call(client, "codex_acceptance_freeze", { ...f.input, network: "none", setup_commands });
      const id = started.package_id;
      expect(started).toEqual({ package_id: expect.any(String), state: "checking", version: 1 });
      expect(existsSync(f.input.source_dir)).toBe(true);
      const status = await done(client, id);
      expect(status.state).toBe(setupFails ? "infra_error" : "frozen");
      for (const report of status.base_check.runs) {
        if (setupFails) {
          expect(report.infra_error).toBe("setup failed");
          for (const fragment of privateOutput) expect(report.output_tail).toContain(fragment);
        } else {
          expect(report.output_tail).toBeUndefined();
        }
      }
      expectNoDiagnosticsOnDisk(f.metadata, ...privateOutput);
      const volume = `c2c-acc-${id}-v1`;
      expect(status.volume).toBe(volume);
      const calls = dockerCalls(log).filter(([command]) => command !== "ps");
      const owner = ["--label", `c2c.acceptance=${id}`, "--label", `c2c.acceptance.owner_pid=${status.owner_pid}`];
      const [createVolume, createHelper, copy, removeHelper] = calls;
      const helper = createHelper[3];
      expect(createVolume).toEqual(["volume", "create", volume]);
      expect(createHelper).toEqual([
        "container", "create", "--name", helper, ...owner,
        "--mount", `type=volume,source=${volume},target=/dst,volume-nocopy`, "--entrypoint", "sh", "alpine",
      ]);
      expect(copy).toEqual(["cp", f.input.source_dir + "/.", helper + ":/dst"]);
      expect(removeHelper).toEqual(["rm", "-f", helper]);
      const runs = calls.filter(([command]) => command === "run");
      expect(runs).toHaveLength(2);
      expect(runs[0][3]).not.toBe(runs[1][3]);
      for (const run of runs) {
        const name = run[3];
        const snapshot = run[13].slice(0, -6);
        const out = run[17].slice(0, -5);
        expect(snapshot).toEndWith("/snapshot");
        expect(out).toEndWith("/out");
        expect(run).toEqual([
          "run", "-d", "--name", name, ...owner, "--network", "none", "--tmpfs", "/tmp",
          "-v", `${snapshot}:/work`, "-v", `${volume}:/acceptance:ro`, "-v", `${out}:/out`,
          "-e", "HOME=/tmp/home", "-e", "TMPDIR=/tmp", "-e", "C2C_ACCEPTANCE=/acceptance", "-e", "C2C_OUT=/out",
          "-w", "/work", "--entrypoint", "sleep", "alpine", "infinity",
        ]);
        const index = calls.indexOf(run);
        expect(calls[index - 1]).toEqual(["volume", "inspect", volume]);
        expect(calls[index + 1].slice(0, 5)).toEqual(["exec", "-w", "/acceptance", name, "find"]);
        expect(calls.slice(index + 2, index + (setupFails ? 5 : 7))).toEqual([
          ["exec", name, "mkdir", "-p", "/tmp/home"], ["exec", name, "sh", "-c", "first setup"],
          ...setupFails ? [] : [["exec", name, "sh", "-c", "second setup"], ["exec", name, "sh", "/acceptance/run.sh"]],
          ["rm", "-f", name],
        ]);
        expect(existsSync(snapshot)).toBe(false);
        expect(existsSync(out)).toBe(false);
      }
      expect(f.git("worktree", "list", "--porcelain")).toBe(before);
    } finally {
      await client?.close();
      rmSync(f.root, { recursive: true, force: true });
    }
  }, 15_000);
}

test("server startup removes only labelled containers whose owner PID is gone", async () => {
  const script = "# private script body\n";
  const f = fixture(script);
  const { bin, log } = dockerStub(f, script);
  const live = "a".repeat(64);
  const dead = "b".repeat(64);
  const unknown = "c".repeat(64);
  const deadPid = Number(execFileSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" }));
  expect(() => process.kill(deadPid, 0)).toThrow();
  writeFileSync(join(f.root, "orphans"), `${live} ${process.pid}\n${dead} ${deadPid}\n${unknown} \n`);
  let client: Client | undefined;
  try {
    client = await connect(f, { C2C_DOCKER_BIN: bin });
    const deadline = performance.now() + 10_000;
    while (performance.now() < deadline) {
      if (existsSync(log) && dockerCalls(log).some(([command]) => command === "rm")) break;
      await Bun.sleep(25);
    }
    expect(existsSync(log)).toBe(true);
    expect(dockerCalls(log)).toEqual([
      ["ps", "-a", "--no-trunc", "--filter", "label=c2c.acceptance", "--format", '{{.ID}} {{.Label "c2c.acceptance.owner_pid"}}'],
      ["rm", "-f", dead],
    ]);
  } finally {
    await client?.close();
    rmSync(f.root, { recursive: true, force: true });
  }
}, 15_000);

test("passes each declared dependency cache to Docker with :ro", async () => {
  const script = "# private script body\n";
  const f = fixture(script);
  const { bin, log } = dockerStub(f, script);
  const first = join(f.root, "download cache");
  const second = join(f.root, "other cache");
  mkdirSync(first);
  mkdirSync(second);
  let client: Client | undefined;
  try {
    client = await connect(f, {
      C2C_DOCKER_BIN: bin, C2C_ACCEPTANCE_CACHE_MOUNTS: `${first}:/cache/deps,${second}:/cache-other`,
    });
    const { package_id } = await call(client, "codex_acceptance_freeze", f.input);
    expect((await done(client, package_id)).state).toBe("frozen");
    const runs = dockerCalls(log).filter(([command]) => command === "run");
    expect(runs).toHaveLength(2);
    for (const args of runs) {
      const mounts = args.filter((_, index) => args[index - 1] === "-v");
      expect(mounts.slice(3)).toEqual([`${first}:/cache/deps:ro`, `${second}:/cache-other:ro`]);
    }
  } finally {
    await client?.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});

const invalidMounts: [string, (cache: string, repo: string) => string][] = [
  ["relative source", () => "cache:/cache"],
  ["missing source", (cache) => `${cache}/missing:/cache`],
  ["repository source", (_cache, repo) => `${repo}:/cache`],
  ["relative destination", (cache) => `${cache}:cache`],
  ["writable suffix", (cache) => `${cache}:/cache:rw`],
  ["root destination", (cache) => `${cache}:/`],
];
for (const dir of ["/work", "/acceptance", "/out", "/tmp"]) {
  invalidMounts.push(
    [dir, (cache) => `${cache}:${dir}`],
    [`${dir} descendant`, (cache) => `${cache}:/cache/..${dir}/deps`],
  );
}

for (const [name, mount] of invalidMounts) {
  test(`rejects an acceptance cache mount with ${name}`, async () => {
    const script = "# private script body\n";
    const f = fixture(script);
    const cache = join(f.root, "cache");
    mkdirSync(cache);
    const { bin, log } = dockerStub(f, script);
    let client: Client | undefined;
    try {
      client = await connect(f, {
        C2C_DOCKER_BIN: bin, C2C_ACCEPTANCE_CACHE_MOUNTS: mount(cache, f.input.cwd),
      });
      const { package_id } = await call(client, "codex_acceptance_freeze", f.input);
      expect(await done(client, package_id)).toMatchObject({
        state: "infra_error", error: expect.stringContaining("invalid acceptance cache mount"),
      });
      expect(dockerCalls(log).some(([command]) => command === "run")).toBe(false);
    } finally {
      await client?.close();
      rmSync(f.root, { recursive: true, force: true });
    }
  });
}

for (const failure of ["create", "run", "missing", "invalid"] as const) {
  test(`reports transient diagnostic tails for ${failure} failures`, async () => {
    const script = "# private script body\n";
    const f = fixture(script);
    const { bin } = dockerStub(f, script, failure);
    let client: Client | undefined;
    try {
      client = await connect(f, { C2C_DOCKER_BIN: bin });
      const { package_id } = await call(client, "codex_acceptance_freeze", f.input);
      const status = await done(client, package_id);
      expect(status.state).toBe("infra_error");
      if (failure === "create") {
        expect(status.output_tail).toBe(dockerStderr.slice(-2000));
      } else {
        expect(status.base_check.runs).toHaveLength(2);
        for (const report of status.base_check.runs) {
          if (failure === "run") {
            expect(report.output_tail).toBe(dockerStderr.slice(-2000));
          } else {
            for (const fragment of privateOutput) expect(report.output_tail).toContain(fragment);
          }
        }
      }
      expectNoDiagnosticsOnDisk(f.metadata, dockerError, ...privateOutput);
    } finally {
      await client?.close();
      rmSync(f.root, { recursive: true, force: true });
    }
  }, 15_000);
}

const newTest = "private_new_check";
const keepTest = "private_keep_check";
const gatePackage = `#!/bin/sh
set -eu
exec > "$C2C_OUT/results.jsonl"
outcome=fail
if [ -f good.txt ] || [ -f overlap-marker ]; then outcome=pass; fi
if [ -f good.txt ] && [ -f blocked-merge ]; then outcome=fail; fi
if [ -f error.txt ]; then outcome=error; fi
if [ -f infra.txt ]; then exit 1; fi
if [ ! -f missing.txt ]; then
  printf '{"test":"${newTest}","kind":"new","outcome":"%s"}\\n' "$outcome"
fi
outcome=pass
if [ -f overlap-marker ] && [ ! -f good.txt ]; then outcome=error; fi
printf '{"test":"${keepTest}","kind":"keep","outcome":"%s"}\\n' "$outcome"
`;

function gateEnv(f: ReturnType<typeof fixture>) {
  return {
    CODEX_BIN: process.execPath, CODEX_ARGS: join(import.meta.dir, "isolation-worker.ts"),
    MOCK_PROMPT_FILE: join(f.root, "prompt.jsonl"), GOAL_SET_LOG: join(f.root, "goal.jsonl"),
  };
}

function submitGate(f: ReturnType<typeof fixture>, package_id: string | undefined, name: string, extra = {}) {
  return {
    cwd: f.input.cwd, goal: `write:${name}`, constraints: [], success_conditions: ["worker writes the requested file"],
    acceptance_package: package_id, ...extra,
  };
}

const jsonLines = (path: string) => readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));

async function waitForRevision(client: Client, job_id: string, version: number) {
  for (let i = 0; i < 600; i++) {
    const result = await call(client, "codex_result", { job_id });
    if (result.evidence?.acceptance?.version === version) return result;
    await Bun.sleep(50);
  }
  throw new Error(`job ${job_id} did not receive acceptance version ${version}`);
}

test("keeps the active package through rejection and reruns every done job after a revision freezes", async () => {
  const f = fixture(gatePackage);
  const { bin } = dockerStub(f, gatePackage, undefined, true);
  const env = gateEnv(f);
  const hold = join(f.root, "hold-revision");
  let client: Client | undefined;
  try {
    client = await connect(f, { ...env, C2C_DOCKER_BIN: bin });
    const { package_id } = await call(client, "codex_acceptance_freeze", f.input);
    const original = await done(client, package_id);
    const submit = async (name: string, extra = {}) => {
      const { job_id } = await call(client!, "codex_implement", submitGate(f, package_id, name, { isolation: "worktree", ...extra }));
      return waitForJob(client!, job_id);
    };
    const command = "test -f wrong.txt";
    const first = await submit("wrong", { verify_commands: [command], test_paths: ["tests/**"] });
    expect(first.evidence).toMatchObject({ passed: false, acceptance: { version: 1, patch: { failed: [newTest] } } });

    const invalidSource = await client.callTool({ name: "codex_acceptance_revise", arguments: {
      package_id, source_dir: f.input.cwd, reason: "invalid source",
    } });
    expect(invalidSource.isError).toBe(true);
    expect(invalidSource.content).toEqual([expect.objectContaining({ text: expect.stringContaining("outside the repository") })]);
    expect(await call(client, "codex_acceptance_status", { package_id })).toMatchObject({ state: "frozen", version: 1 });

    writeFileSync(hold, "");
    writeFileSync(join(f.input.source_dir, "run.sh"), gatePackage.replace("outcome=fail", "outcome=pass"));
    const revise = (reason: string) => call(client!, "codex_acceptance_revise", { package_id, source_dir: f.input.source_dir, reason });
    expect(await revise("invalid draft")).toEqual({ package_id, version: 2, state: "checking" });
    await waitForStatus(client, package_id, (status) => status.step === "base_1:test");
    expect(await call(client, "codex_acceptance_status", { package_id })).toMatchObject({ version: 2, active_version: 1, state: "checking" });
    const concurrent = await client.callTool({ name: "codex_acceptance_revise", arguments: {
      package_id, source_dir: f.input.source_dir, reason: "overlapping revision",
    } });
    expect(concurrent.isError).toBe(true);
    expect(concurrent.content).toEqual([expect.objectContaining({ text: expect.stringContaining("already in progress") })]);
    const second = await submit("good");
    expect(second.evidence).toMatchObject({ passed: true, acceptance: { version: 1 } });
    rmSync(hold);

    expect(await done(client, package_id)).toMatchObject({ state: "rejected", version: 2, active_version: 1 });
    expect(await call(client, "codex_result", { job_id: first.job_id })).toMatchObject({ evidence: first.evidence });
    expect(await call(client, "codex_result", { job_id: second.job_id })).toMatchObject({ evidence: second.evidence });
    const independentFailure = await submit("wrong", { verify_commands: ["exit 17"] });
    expect(independentFailure).toMatchObject({ acceptance_version: 1, evidence: { passed: false } });
    expect(independentFailure.evidence).not.toHaveProperty("acceptance");
    const results = () => jsonLines(join(f.root, "jobs", "outcomes.jsonl"));
    expect(results().filter((entry) => entry.kind === "acceptance_revision")).toEqual([]);

    const workerInputs = jsonLines(env.MOCK_PROMPT_FILE);
    const workerGoals = jsonLines(env.GOAL_SET_LOG);
    const jobs = [first, second, independentFailure];
    const paths = jobs.map((job) => job.isolation.worktree_path);
    for (const path of paths) writeFileSync(join(path, "last-edit"), "post-job patch");
    const treeState = () => paths.map((cwd) => execFileSync("git", ["status", "--porcelain=v2", "--branch"], { cwd, encoding: "utf8" }));
    const before = treeState();
    // Simulate a job saved when an acceptance failure still suppressed falsification.
    await client.close();
    const jobPath = join(f.root, "jobs", `${first.job_id}.json`);
    const saved = JSON.parse(readFileSync(jobPath, "utf8"));
    saved.evidence.falsification = { ran: false, skipped_reason: "evidence failed", setup: [], commands: [], unfalsified: [] };
    writeFileSync(jobPath, JSON.stringify(saved));
    client = await connect(f, { ...env, C2C_DOCKER_BIN: bin });
    writeFileSync(join(f.input.cwd, "moved-head"), "must not be on original base");
    f.commit("move main after freeze");
    writeFileSync(join(f.input.source_dir, "run.sh"), gatePackage.replace(
      "[ -f good.txt ] || [ -f overlap-marker ]", "([ -f wrong.txt ] && [ -f last-edit ]) || [ -f moved-head ]",
    ));
    const reason = "check the behavior the contract requested";
    expect(await revise(reason)).toEqual({ package_id, version: 2, state: "checking" });
    rmSync(f.input.source_dir, { recursive: true });
    expect(await done(client, package_id)).toMatchObject({
      version: 2, state: "frozen", base_commit: original.base_commit, volume: `c2c-acc-${package_id}-v2`, reason,
    });
    for (const [index, job] of jobs.entries()) {
      const result = await waitForRevision(client, job.job_id, 2);
      expect(result).toMatchObject({
        turns: job.turns, thread_id: job.thread_id, state: "done", acceptance_version: 2,
        evidence: { passed: index === 0, acceptance: { version: 2, passed: index !== 1 } },
      });
      if (index === 0) expect(result.evidence.falsification).toMatchObject({
        ran: true, commands: [{ command, exit_code: 1, still_passes: false }], unfalsified: [],
      });
      if (index === 2) expect(result.evidence.falsification.ran).toBe(false);
      expect(result.transcript_tail.at(-1)).toMatchObject({
        kind: "verify", detail: `acceptance revision v2: verification ${index === 0 ? "passed" : "failed"}`,
      });
      expect(results()).toContainEqual(expect.objectContaining({
        job_id: job.job_id, kind: "acceptance_revision", package_id, version: 2, reason,
        evidence: expect.objectContaining({ passed: index === 0 }),
      }));
    }
    expect(results()).toContainEqual(expect.objectContaining({ kind: "acceptance_revision", package_id, version: 2, reason }));
    const { status } = await runProbe(client, f, { job_id: first.job_id });
    expect(status.acceptance_probe).toMatchObject({
      version: 2, hunks: [{ file: "last-edit", status: "proven" }],
    });
    expect(treeState()).toEqual(before);
    expect(jsonLines(env.MOCK_PROMPT_FILE)).toEqual(workerInputs);
    expect(jsonLines(env.GOAL_SET_LOG)).toEqual(workerGoals);
  } finally {
    rmSync(hold, { force: true });
    await client?.close();
    rmSync(f.root, { recursive: true, force: true });
  }
}, 35_000);

test("scans full command and file items before transcript capping", async () => {
  const f = fixture(gatePackage);
  const { bin } = dockerStub(f, gatePackage, undefined, true);
  const events = join(f.root, "events.json");
  let client: Client | undefined;
  try {
    client = await connect(f, { ...gateEnv(f), C2C_DOCKER_BIN: bin, MOCK_EVENTS_FILE: events });
    const { package_id } = await call(client, "codex_acceptance_freeze", f.input);
    expect((await done(client, package_id)).state).toBe("frozen");
    const cases: [string, boolean][] = [
      ["docker volume ls", true], ["docker cp x:/path /tmp/out", true],
      ["docker run -v x:/y", true], ["docker create -v x:/y alpine", true],
      ["docker container create --mount=source=x,target=/y alpine", true],
      ["docker run --mount type=volume,source=x,target=/y alpine", true],
      ["echo c2c-acc-private", true], [`echo ${package_id}`, true],
      [`cat "${f.metadata}/packages.json"`, true],
      ["docker build .", false], ["npm test", false], ["docker run alpine echo test", false],
    ];
    const event = (method: string, item: Record<string, unknown>) => ({ method, params: { item } });
    for (const [command, exposed] of cases) {
      // The only matching text is beyond the per-entry cap, and this item is then evicted.
      const text = ":" + " ".repeat(550) + "&& " + command;
      const item = { type: "commandExecution", id: "checked", command: text };
      writeFileSync(events, JSON.stringify([
        event("item/started", item),
        event("item/completed", item),
        ...Array.from({ length: 205 }, (_, i) => event("item/completed", { type: "commandExecution", id: `other-${i}`, command: "pwd" })),
      ]));
      const { job_id } = await call(client, "codex_implement", submitGate(f, package_id, "good"));
      const status = await waitForJob(client, job_id);
      const result = await call(client, "codex_result", { job_id });
      for (const output of [status, result]) {
        expect(output.package_exposed).toBe(exposed);
        expect(output.transcript_tail.some((entry: { detail: string }) => entry.detail === text.slice(0, 500))).toBe(false);
        if (exposed) expect(output.package_exposure_items).toEqual([{ item_id: "checked", type: "commandExecution", text }]);
      }
    }
    const path = join(f.metadata, "package.json");
    writeFileSync(events, JSON.stringify([
      event("item/started", { type: "fileChange", id: "opening", changes: [{ path }] }),
    ]));
    const { job_id } = await call(client, "codex_implement", submitGate(f, package_id, "good"));
    await waitForJob(client, job_id);
    expect(await call(client, "codex_result", { job_id })).toMatchObject({
      package_exposed: true, package_exposure_items: [{ item_id: "opening", type: "fileChange", text: path }],
    });
  } finally {
    await client?.close();
    rmSync(f.root, { recursive: true, force: true });
  }
}, 35_000);

test("MCP evidence gates frozen tests and keeps acceptance identifiers out of worker inputs", async () => {
  const f = fixture(gatePackage);
  const { bin, log } = dockerStub(f, gatePackage, undefined, true);
  const env = gateEnv(f);
  let client: Client | undefined;
  try {
    client = await connect(f, { ...env, C2C_DOCKER_BIN: bin });
    const unknown = await client.callTool({ name: "codex_implement", arguments: submitGate(f, randomUUID(), "wrong") });
    expect(unknown.isError).toBe(true);
    expect(JSON.stringify(unknown.content)).toContain("unknown acceptance_package");
    writeFileSync(join(f.input.cwd, "overlap-marker"), "");
    f.commit("overlap");
    const rejected = await call(client, "codex_acceptance_freeze", f.input);
    expect((await done(client, rejected.package_id)).state).toBe("rejected");
    const nonFrozen = await client.callTool({ name: "codex_implement", arguments: submitGate(f, rejected.package_id, "wrong") });
    expect(nonFrozen.isError).toBe(true);
    expect(JSON.stringify(nonFrozen.content)).toContain("acceptance_package must be frozen");
    rmSync(join(f.input.cwd, "overlap-marker"));
    f.commit("restore base contents");

    const { package_id } = await call(client, "codex_acceptance_freeze", f.input);
    const { state, volume } = await done(client, package_id);
    expect(state).toBe("frozen");
    for (const identifier of [package_id, volume, newTest, keepTest]) {
      const leaked = await client.callTool({ name: "codex_implement", arguments: submitGate(f, package_id, "wrong", {
        success_conditions: [identifier],
      }) });
      expect(leaked.isError).toBe(true);
      expect(JSON.stringify(leaked.content)).toContain("private acceptance identifier");
    }
    expect(existsSync(env.MOCK_PROMPT_FILE)).toBe(false);
    expect(existsSync(env.GOAL_SET_LOG)).toBe(false);

    for (const [name, patch] of [
      ["wrong", { failed: [newTest], errors: [], missing: [] }],
      ["error", { failed: [], errors: [newTest], missing: [] }],
      ["missing", { failed: [], errors: [], missing: [newTest] }],
      ["infra", { failed: [], errors: [], missing: [newTest, keepTest], infra_error: "invalid results" }],
      ["good", { failed: [], errors: [], missing: [] }],
    ] as const) {
      const passing = name === "good";
      const readsBase = "grep -q base tracked";
      const needsFix = "test -f wrong.txt && touch good.txt";
      const { job_id } = await call(client, "codex_implement", submitGate(f, package_id, name, {
        isolation: "worktree",
        ...(name === "wrong" ? { verify_commands: [readsBase, needsFix], test_paths: ["tests/**"] } : {}),
      }));
      const { evidence } = await waitForJob(client, job_id);
      expect(evidence).toMatchObject({
        passed: passing, acceptance: {
          passed: passing, package_id, version: 1, digest_ok: true, patch,
          resources: { patch: { setup_duration_ms: expect.any(Number), test_duration_ms: expect.any(Number), scratch_bytes: expect.any(Number) } },
        },
      });
      expect(evidence.acceptance).not.toHaveProperty("overlap");
      expect(evidence.acceptance).not.toHaveProperty("base_regressions");
      if (name === "wrong") {
        expect(evidence.commands.map(({ exit_code }: { exit_code: number }) => exit_code)).toEqual([0, 0]);
        expect(evidence.falsification).toMatchObject({
          ran: true, commands: [{ command: readsBase, still_passes: true }, { command: needsFix, still_passes: false }],
          unfalsified: [readsBase],
        });
      }
      const outcome = jsonLines(join(f.root, "jobs", "outcomes.jsonl")).find((row) => row.job_id === job_id);
      expect(outcome.acceptance_version).toBe(1);
      expect(outcome.caught_by.includes("acceptance")).toBe(!passing);
      if (passing) {
        const merged = await call(client, "codex_merge", { job_id });
        expect(merged).toMatchObject({ status: "merged", evidence: { passed: true, acceptance: { passed: true } } });
        expect(merged.evidence.acceptance).not.toHaveProperty("overlap");
        expect(merged.evidence.acceptance).not.toHaveProperty("base_regressions");
      }
    }
    const runs = () => dockerCalls(log).filter(([command]) => command === "run").length;
    const before = runs();
    const { job_id } = await call(client, "codex_implement", submitGate(f, package_id, "wrong", { verify_commands: ["false"] }));
    const { evidence } = await waitForJob(client, job_id);
    expect(evidence.passed).toBe(false);
    expect(evidence).not.toHaveProperty("acceptance");
    expect(runs()).toBe(before);
    const prompts = jsonLines(env.MOCK_PROMPT_FILE);
    const objectives = jsonLines(env.GOAL_SET_LOG).map(({ objective }) => objective);
    expect(prompts).toHaveLength(6);
    expect(objectives).toHaveLength(6);
    for (const value of [...prompts, ...objectives]) {
      expect(typeof value).toBe("string");
      for (const identifier of [package_id, volume, newTest, keepTest]) expect(value).not.toContain(identifier);
    }
  } finally {
    await client?.close();
    rmSync(f.root, { recursive: true, force: true });
  }
}, 30_000);

test("MCP merge gates the merged commit and rework inherits across restart and target sync", async () => {
  const f = fixture(gatePackage);
  const { bin } = dockerStub(f, gatePackage, undefined, true);
  const env = gateEnv(f);
  let client: Client | undefined;
  try {
    client = await connect(f, { ...env, C2C_DOCKER_BIN: bin });
    const { package_id } = await call(client, "codex_acceptance_freeze", f.input);
    const { state, volume } = await done(client, package_id);
    expect(state).toBe("frozen");
    const { job_id } = await call(client, "codex_implement", submitGate(f, package_id, "good", {
      isolation: "worktree", verify_commands: ["test -f good.txt && rm -f blocked-merge"],
    }));
    const initial = await waitForJob(client, job_id);
    expect(initial.evidence.passed).toBe(true);
    expect(initial.evidence.acceptance).not.toHaveProperty("overlap");
    expect(initial.evidence.acceptance).not.toHaveProperty("base_regressions");
    await client.close();
    client = await connect(f, { ...env, C2C_DOCKER_BIN: bin });

    writeFileSync(join(f.input.cwd, "overlap-marker"), "");
    writeFileSync(join(f.input.cwd, "blocked-merge"), "");
    f.commit("move target");
    const moved = f.git("rev-parse", "HEAD").trim();
    const result = await call(client, "codex_merge", { job_id });
    expect(result).toMatchObject({
      status: "acceptance_failed",
      evidence: { passed: false, base_commit: moved, acceptance: {
        package_id, version: 1, patch: { failed: [newTest] },
        overlap: [newTest], base_regressions: [keepTest],
        resources: { moved_base: { test_duration_ms: expect.any(Number) } },
      } },
    });
    expect(f.git("rev-parse", "HEAD").trim()).toBe(moved);
    expect(existsSync(join(f.input.cwd, "good.txt"))).toBe(false);
    expect(jsonLines(join(f.root, "jobs", "outcomes.jsonl")).at(-1)).toMatchObject({
      kind: "merge", job_id, acceptance_version: 1, caught_by: ["acceptance"],
    });

    rmSync(join(f.input.cwd, "blocked-merge"));
    f.commit("restore compatibility");
    const rejected = await client.callTool({ name: "codex_rework", arguments: { job_id, findings: [newTest], failed_conditions: [] } });
    expect(rejected.isError).toBe(true);
    expect(JSON.stringify(rejected.content)).toContain("private acceptance identifier");
    const rework = await call(client, "codex_rework", { job_id, sync_target: true, findings: ["write:good"], failed_conditions: [] });
    const { evidence, sync } = await waitForJob(client, rework.job_id);
    expect(sync.status).toBe("clean");
    expect(evidence).toMatchObject({ base_commit: sync.target_commit, passed: true, acceptance: {
      package_id, version: 1, overlap: [newTest], base_regressions: [keepTest],
    } });
    const prompts = jsonLines(env.MOCK_PROMPT_FILE);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("Delta Contract");
    for (const identifier of [package_id, volume, newTest, keepTest]) expect(prompts[1]).not.toContain(identifier);
    expect(jsonLines(env.GOAL_SET_LOG).at(-1)).toEqual({ threadId: initial.thread_id, status: "active" });
    expect(await call(client, "codex_merge", { job_id })).toMatchObject({
      job_id: rework.job_id, status: "merged", evidence: { passed: true, acceptance: { overlap: [newTest], base_regressions: [keepTest] } },
    });
  } finally {
    await client?.close();
    rmSync(f.root, { recursive: true, force: true });
  }
}, 30_000);

test("MCP reports an active acceptance stall and cancels it by job id", async () => {
  const f = fixture(gatePackage);
  const { bin } = dockerStub(f, gatePackage, undefined, true);
  let client: Client | undefined;
  try {
    client = await connect(f, {
      ...gateEnv(f), C2C_DOCKER_BIN: bin, C2C_ACCEPTANCE_WATCH_MS: "50", C2C_ACCEPTANCE_STALL_MS: "250",
    });
    const { package_id } = await call(client, "codex_acceptance_freeze", f.input);
    expect((await done(client, package_id)).state).toBe("frozen");
    // In-place and without command verification, so the package alone holds the job open.
    const { job_id } = await call(client, "codex_implement", submitGate(f, package_id, "pause"));
    const stalled = await waitForJob(client, job_id, (status) => status.acceptance?.step === "patch:test" && status.acceptance.stalled);
    expect(stalled).toMatchObject({ state: "running", acceptance: { step: "patch:test", stalled: true } });
    expect(await call(client, "codex_acceptance_cancel", { job_id })).toEqual({ job_id, state: "infra_error", error: "cancelled" });
    const settled = await waitForJob(client, job_id);
    expect(settled.evidence).toMatchObject({
      passed: false, acceptance: { patch: { infra_error: "cancelled" }, resources: { patch: { test_duration_ms: expect.any(Number) } } },
    });
    expect(settled).not.toHaveProperty("acceptance");
  } finally {
    await client?.close();
    rmSync(f.root, { recursive: true, force: true });
  }
}, 35_000);

const probePackage = `#!/bin/sh
outcome=fail
if grep -q 'feature = "patch"' code.js; then
  if grep -q 'unused = "patch"' code.js && [ ! -f extra.js ]; then
    exit 1
  fi
  outcome=pass
fi
printf '{"test":"feature","kind":"new","outcome":"%s"}\\n' "$outcome" > "$C2C_OUT/results.jsonl"
`;

function probeFixture() {
  const f = fixture(probePackage);
  writeFileSync(join(f.input.cwd, "code.js"),
    'export const feature = "base";\n' +
    Array.from({ length: 20 }, (_, index) => `// context ${index}\n`).join("") +
    'export const unused = "base";\n');
  f.commit("probe base");
  return f;
}

function waitForFileState(path: string, description: string, ready: () => boolean) {
  return new Promise<void>((resolve, reject) => {
    const finish = (error?: unknown) => {
      watcher.close();
      clearTimeout(deadline);
      if (error) reject(error);
      else resolve();
    };
    const check = () => {
      try {
        if (ready()) finish();
      } catch (error) {
        finish(error);
      }
    };
    // Subscribe before reading so even a transition during setup is observed.
    const watcher = watch(dirname(path), check);
    const deadline = setTimeout(() => finish(new Error(`timed out waiting for ${description}`)), 60_000);
    watcher.once("error", finish);
    check();
  });
}

const probeJobFile = (f: ReturnType<typeof fixture>, id: string) => join(f.root, "jobs", `${id}.json`);
const readRecord = (path: string) => JSON.parse(readFileSync(path, "utf8"));

async function waitForProbeJob(client: Client, f: ReturnType<typeof fixture>, id: string) {
  const path = probeJobFile(f, id);
  await waitForFileState(path, `probe fixture job ${id} to finish`, () =>
    ["done", "error", "timeout"].includes(readRecord(path).state));
  const status = await call(client, "codex_status", { job_id: id });
  expect(status.state).toBe("done");
  return status;
}

async function startProbeFixture(client: Client, f: ReturnType<typeof probeFixture>, package_id: string, isolation?: "worktree") {
  const path = join(f.metadata, `${package_id}.json`);
  await waitForFileState(path, `probe fixture package ${package_id} to finish checking`, () =>
    readRecord(path).state !== "checking");
  expect((await call(client, "codex_acceptance_status", { package_id })).state).toBe("frozen");
  const { job_id } = await call(client, "codex_implement", submitGate(f, package_id, "probe", {
    goal: "fixture:probe", isolation, test_paths: ["tests/**"],
  }));
  const job = await waitForProbeJob(client, f, job_id);
  expect(job.evidence).toMatchObject({ passed: true, acceptance: { passed: true } });
  expect(job).not.toHaveProperty("acceptance_probe");
  return { job_id, job };
}

function probeCompletion(client: Client, f: ReturnType<typeof fixture>, job_id: string) {
  const path = probeJobFile(f, job_id);
  const previous = statSync(path).ino;
  return async () => {
    // The store atomically replaces the job record. An earlier probe's done
    // result can still be on disk while the current probe is running.
    await waitForFileState(path, `probe for job ${job_id} to settle`, () =>
      statSync(path).ino !== previous && readRecord(path).acceptanceProbe?.state === "done");
    const status = await call(client, "codex_status", { job_id });
    expect(status.acceptance_probe?.state).toBe("done");
    expect(status.acceptance).toBeUndefined();
    return status;
  };
}

async function runProbe(
  client: Client, f: ReturnType<typeof fixture>, input: { job_id: string; hunks?: number[]; max_runs?: number },
) {
  const completed = probeCompletion(client, f, input.job_id);
  const started = await call(client, "codex_acceptance_probe", input);
  return { started, status: await completed() };
}

function waitForProbeEntry(f: ReturnType<typeof fixture>) {
  const entered = join(f.root, "probe-entered");
  return waitForFileState(entered, "the fake engine to enter the held probe", () => existsSync(entered));
}

test("probes only selected production hunks serially and leaves evidence and merge eligibility intact", async () => {
  const f = probeFixture();
  const { bin, log } = dockerStub(f, probePackage, undefined, true);
  const hold = join(f.root, "hold-probe");
  const env = { ...gateEnv(f), C2C_DOCKER_BIN: bin };
  let client: Client | undefined;
  try {
    client = await connect(f, env);
    const { package_id } = await call(client, "codex_acceptance_freeze", { ...f.input, network: "none" });
    const { job_id, job } = await startProbeFixture(client, f, package_id, "worktree");
    const before = f.git("worktree", "list", "--porcelain");
    const branch = f.git("rev-parse", job.isolation.branch);
    const worktreeStatus = () => f.git("-C", job.isolation.worktree_path, "status", "--porcelain=v2");
    const worktreeBefore = worktreeStatus();
    const prompts = jsonLines(env.MOCK_PROMPT_FILE);
    const callCount = dockerCalls(log).length;
    writeFileSync(hold, "");
    const completed = probeCompletion(client, f, job_id);
    const started = await call(client, "codex_acceptance_probe", { job_id, max_runs: 2 });
    await waitForProbeEntry(f);
    expect(started).toMatchObject({
      state: "running", max_runs: 2,
      hunks: [
        { index: 0, file: "code.js", line_start: 1, line_end: 4, comment_only: false },
        { index: 1, file: "code.js", line_start: 19, line_end: 22, comment_only: false },
        { index: 3, file: "extra.js", comment_only: false },
      ],
      comment_only: [{ index: 2, file: "comments.js", comment_only: true }, { index: 4, file: "notes.md", comment_only: true }],
    });
    rmSync(hold);
    const status = await completed();
    expect(status.state).toBe(job.state);
    expect(status.evidence).toEqual(job.evidence);
    expect(status.acceptance_probe.hunks.map(({ status }: { status: string }) => status)).toEqual(["proven", "unproven", "not_run"]);
    const runs = dockerCalls(log).slice(callCount).filter(([verb]) => verb === "run" || verb === "rm");
    expect(runs.map(([verb]) => verb)).toEqual(["run", "rm", "run", "rm"]);
    for (const i of [0, 2]) {
      const args = runs[i];
      expect(runs[i + 1]).toEqual(["rm", "-f", args[args.indexOf("--name") + 1]]);
      expect(existsSync(args.find((arg) => arg.endsWith(":/work"))!.slice(0, -6))).toBe(false);
    }
    expect(f.git("worktree", "list", "--porcelain")).toBe(before);
    expect(f.git("rev-parse", job.isolation.branch)).toBe(branch);
    expect(worktreeStatus()).toBe(worktreeBefore);
    expect(jsonLines(env.MOCK_PROMPT_FILE)).toEqual(prompts);

    await client.close();
    client = await connect(f, env);
    expect((await call(client, "codex_result", { job_id })).acceptance_probe).toEqual(status.acceptance_probe);

    const uncappedStart = dockerCalls(log).length;
    const all = (await runProbe(client, f, { job_id })).status.acceptance_probe;
    expect(all.max_runs).toBe(10);
    expect(all.hunks.map(({ status }: { status: string }) => status)).toEqual(["proven", "unproven", "infra_error"]);
    expect(dockerCalls(log).slice(uncappedStart).filter(([verb]) => verb === "run")).toHaveLength(3);

    const selectionStart = dockerCalls(log).length;
    const selected = (await runProbe(client, f, { job_id, hunks: [3] })).status.acceptance_probe;
    expect(selected).toMatchObject({
      max_runs: 10, hunks: [{ index: 3, status: "infra_error", infra_error: "results failed" }], comment_only: [],
    });
    expect(dockerCalls(log).slice(selectionStart).filter(([verb]) => verb === "run")).toHaveLength(1);

    const { job_id: failed } = await call(client, "codex_implement", submitGate(f, package_id, "wrong", { isolation: "worktree" }));
    expect((await waitForProbeJob(client, f, failed)).evidence.acceptance.passed).toBe(false);
    const { job_id: noEvidence } = await call(client, "codex_implement", submitGate(f, undefined, "wrong", { isolation: "worktree" }));
    expect((await waitForProbeJob(client, f, noEvidence)).evidence).toBeNull();
    const rejectedStart = dockerCalls(log).length;
    for (const id of [failed, noEvidence]) {
      const rejected = await client.callTool({ name: "codex_acceptance_probe", arguments: { job_id: id } });
      expect(rejected.isError).toBe(true);
      expect(JSON.stringify(rejected.content)).toContain("passing acceptance evidence");
    }
    expect(dockerCalls(log)).toHaveLength(rejectedStart);
    expect(await call(client, "codex_merge", { job_id })).toMatchObject({ status: "merged", evidence: { passed: true } });
  } finally {
    rmSync(hold, { force: true });
    await client?.close();
    rmSync(f.root, { recursive: true, force: true });
  }
}, 120_000);

test("cancels an in-place job's probe and rejects overlapping requests", async () => {
  const f = probeFixture();
  const { bin, log } = dockerStub(f, probePackage, undefined, true);
  const hold = join(f.root, "hold-probe");
  let client: Client | undefined;
  try {
    client = await connect(f, { ...gateEnv(f), C2C_DOCKER_BIN: bin });
    const { package_id } = await call(client, "codex_acceptance_freeze", f.input);
    const { job_id, job } = await startProbeFixture(client, f, package_id);
    const feature = join(f.input.cwd, "code.js");
    writeFileSync(feature, "later changes in the shared tree\n");
    writeFileSync(hold, "");
    const start = dockerCalls(log).length;
    const completed = probeCompletion(client, f, job_id);
    await call(client, "codex_acceptance_probe", { job_id, hunks: [0, 1] });
    await waitForProbeEntry(f);
    expect((await call(client, "codex_status", { job_id })).acceptance?.step).toBe("probe:0:test");
    const concurrent = await client.callTool({ name: "codex_acceptance_probe", arguments: { job_id, hunks: [1] } });
    expect(concurrent.isError).toBe(true);
    expect(JSON.stringify(concurrent.content)).toContain("already in progress");
    expect(await call(client, "codex_acceptance_cancel", { job_id })).toEqual({ job_id, state: "infra_error", error: "cancelled" });
    const settled = await completed();
    expect(settled).toMatchObject({ state: "done", evidence: job.evidence, acceptance_probe: {
      state: "done", error: "cancelled",
      hunks: [{ index: 0, status: "infra_error", infra_error: "cancelled" }, { index: 1, status: "not_run" }],
    } });
    expect(dockerCalls(log).slice(start).filter(([verb]) => verb === "run" || verb === "rm").map(([verb]) => verb)).toEqual(["run", "rm"]);
    expect(readFileSync(feature, "utf8")).toBe("later changes in the shared tree\n");
  } finally {
    rmSync(hold, { force: true });
    await client?.close();
    rmSync(f.root, { recursive: true, force: true });
  }
}, 120_000);

test.skipIf(process.env.C2C_LIVE_DOCKER !== "1")("reports one proven and one unproven hunk with live Docker", async () => {
  const f = probeFixture();
  const docker = process.env.C2C_DOCKER_BIN ?? "docker";
  let client: Client | undefined;
  let packageId: string | undefined;
  try {
    client = await connect(f, gateEnv(f));
    const { package_id } = await call(client, "codex_acceptance_freeze", { ...f.input, network: "none" });
    packageId = package_id;
    const { job_id, job } = await startProbeFixture(client, f, package_id, "worktree");
    const { status } = await runProbe(client, f, { job_id, hunks: [0, 1] });
    expect(status).toMatchObject({ state: "done", evidence: job.evidence, acceptance_probe: {
      state: "done", hunks: [{ index: 0, status: "proven" }, { index: 1, status: "unproven" }],
    } });
  } finally {
    try {
      await client?.close();
      if (packageId) execFileSync(docker, ["volume", "rm", `c2c-acc-${packageId}-v1`], { stdio: "ignore" });
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }
}, 90_000);

test.skipIf(process.env.C2C_LIVE_DOCKER !== "1")("gates patches and corrects a wrong-package failure with live Docker", async () => {
  const f = fixture(gatePackage);
  const docker = process.env.C2C_DOCKER_BIN ?? "docker";
  let client: Client | undefined;
  let id: string | undefined;
  try {
    const env = gateEnv(f);
    client = await connect(f, env);
    const { package_id } = await call(client, "codex_acceptance_freeze", { ...f.input, network: "none" });
    id = package_id;
    expect((await done(client, package_id)).state).toBe("frozen");
    rmSync(f.input.source_dir, { recursive: true });
    const jobs: string[] = [];
    for (const [name, passed] of [["wrong", false], ["good", true]] as const) {
      const { job_id } = await call(client, "codex_implement", submitGate(f, package_id, name, { isolation: "worktree" }));
      jobs.push(job_id);
      const { evidence } = await waitForJob(client, job_id);
      expect(evidence).toMatchObject({
        passed, acceptance: {
          package_id, version: 1, digest_ok: true, patch: { failed: passed ? [] : [newTest], errors: [], missing: [] },
        },
      });
    }
    const prompts = jsonLines(env.MOCK_PROMPT_FILE);
    mkdirSync(f.input.source_dir);
    writeFileSync(join(f.input.source_dir, "run.sh"), gatePackage.replace("[ -f good.txt ] ||", "[ -f wrong.txt ] ||"));
    const reason = "v1 checked the wrong behavior";
    expect(await call(client, "codex_acceptance_revise", { package_id, source_dir: f.input.source_dir, reason }))
      .toEqual({ package_id, version: 2, state: "checking" });
    rmSync(f.input.source_dir, { recursive: true });
    expect(await done(client, package_id)).toMatchObject({ state: "frozen", version: 2, reason });
    const corrected = await waitForRevision(client, jobs[0], 2);
    expect(corrected).toMatchObject({
      evidence: { passed: true, acceptance: { digest_ok: true, patch: { failed: [], errors: [], missing: [] } } },
      state: "done", turns: 1, acceptance_version: 2,
    });
    const rejected = await waitForRevision(client, jobs[1], 2);
    expect(rejected).toMatchObject({ evidence: { passed: false, acceptance: { version: 2 } } });
    expect(corrected.transcript_tail.at(-1)).toMatchObject({ kind: "verify", detail: "acceptance revision v2: verification passed" });
    expect(rejected.transcript_tail.at(-1)).toMatchObject({ kind: "verify", detail: "acceptance revision v2: verification failed" });
    expect(jsonLines(env.MOCK_PROMPT_FILE)).toEqual(prompts);
  } finally {
    try {
      await client?.close();
      if (id) execFileSync(docker, ["volume", "rm", "-f", `c2c-acc-${id}-v1`, `c2c-acc-${id}-v2`], { stdio: "ignore" });
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }
}, 90_000);

test.skipIf(process.env.C2C_LIVE_DOCKER !== "1")("freezes a tiny Alpine package over MCP using live Docker", async () => {
  const f = fixture(`#!/bin/sh
set -eu
test "$(cat tracked)" = base
test -f setup-marker
test -z "$(ls -A "$HOME")"
test "$TMPDIR" = /tmp
test "$(pwd)" = /work
test "$C2C_ACCEPTANCE" = /acceptance
test "$C2C_OUT" = /out
cat > "$C2C_OUT/results.jsonl" <<'EOF'
{"test":"feature","kind":"new","outcome":"fail"}
{"test":"regression","kind":"keep","outcome":"pass"}
EOF
exit 1
`);
  const docker = process.env.C2C_DOCKER_BIN ?? "docker";
  let client: Client | undefined;
  let volume: string | undefined;
  try {
    writeFileSync(join(f.input.source_dir, "other\\file\nname"), "fixture");
    client = await connect(f);
    const started = await call(client, "codex_acceptance_freeze", {
      ...f.input, network: "none", setup_commands: ["touch setup-marker"],
    });
    volume = `c2c-acc-${started.package_id}-v1`;
    rmSync(f.input.source_dir, { recursive: true });
    const status = await done(client, started.package_id);
    expect(status).toMatchObject({ state: "frozen", volume });
    expect(status.base_check.runs).toHaveLength(2);
  } finally {
    try {
      await client?.close();
      if (volume) execFileSync(docker, ["volume", "rm", volume], { stdio: "ignore" });
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }
}, 90_000);

test.skipIf(process.env.C2C_LIVE_DOCKER !== "1")("reports a sleeping live run as stalled and cancels it through MCP", async () => {
  const f = fixture("#!/bin/sh\nexec sleep 120\n");
  const docker = process.env.C2C_DOCKER_BIN ?? "docker";
  const containers = (id: string) => execFileSync(docker, ["ps", "-aq", "--filter", `label=c2c.acceptance=${id}`], {
    encoding: "utf8",
  }).trim().split("\n").filter(Boolean);
  let client: Client | undefined;
  let id: string | undefined;
  try {
    client = await connect(f, { C2C_ACCEPTANCE_WATCH_MS: "100", C2C_ACCEPTANCE_STALL_MS: "1500" });
    const started = await call(client, "codex_acceptance_freeze", { ...f.input, network: "none" });
    const packageId: string = started.package_id;
    id = packageId;
    await waitForStatus(client, packageId, (status) => status.step === "base_1:test" && status.stalled === true);
    const running = containers(packageId);
    expect(running).toHaveLength(1);
    expect(execFileSync(docker, ["inspect", "--format", "{{.State.Running}}", running[0]], { encoding: "utf8" }).trim()).toBe("true");
    const cancelled = await call(client, "codex_acceptance_cancel", { package_id: packageId });
    expect(cancelled).toMatchObject({ state: "infra_error", error: "cancelled" });
    const status = await call(client, "codex_acceptance_status", { package_id: packageId });
    expect(status).toMatchObject({ state: "infra_error", error: "cancelled", stalled: false });
    expect(status.base_check.runs).toEqual([expect.objectContaining({
      infra_error: "cancelled", setup_duration_ms: 0, test_duration_ms: expect.any(Number), scratch_bytes: expect.any(Number),
    })]);
    expect(containers(packageId)).toEqual([]);
  } finally {
    try {
      await client?.close();
      if (id) {
        const left = containers(id);
        if (left.length) execFileSync(docker, ["rm", "-f", ...left], { stdio: "ignore" });
        execFileSync(docker, ["volume", "rm", `c2c-acc-${id}-v1`], { stdio: "ignore" });
      }
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }
}, 90_000);
