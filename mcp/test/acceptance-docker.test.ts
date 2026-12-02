import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  git("init", "-q");
  writeFileSync(join(cwd, "tracked"), "base");
  git("add", ".");
  git("-c", "user.name=Acceptance Test", "-c", "user.email=test@example.com", "commit", "-qm", "base");
  writeFileSync(join(source_dir, "run.sh"), script);
  return { root, metadata, git, input: { cwd, source_dir, image: "alpine" } };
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

type Failure = "setup" | "create" | "run" | "missing" | "invalid";
const dockerError = "image pull failed";
const dockerStderr = "x".repeat(2100) + dockerError;
const privateOutput = ["private command stdout", "private command stderr"];

function dockerStub(f: ReturnType<typeof fixture>, script: string, failure?: Failure) {
  const bin = join(f.root, "docker-stub");
  const log = join(f.root, "argv.jsonl");
  const digest = createHash("sha256").update(script).digest("hex");
  writeFileSync(bin, `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const argv = process.argv.slice(2);
const failure = ${JSON.stringify(failure)};
appendFileSync(${JSON.stringify(log)}, JSON.stringify(argv) + "\\n");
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
if (argv[0] === "run") writeFileSync(${JSON.stringify(log + ".out")}, mounts.find((mount) => mount.endsWith(":/out")).slice(0, -5));
if (argv[0] === "exec" && argv.includes("find")) process.stdout.write(${JSON.stringify(`./run.sh\0${digest}  ./run.sh\n`)});
if (argv[0] === "exec" && argv.includes("first setup")) {
  process.stdout.write(${JSON.stringify(privateOutput[0])});
  process.stderr.write(${JSON.stringify(privateOutput[1])});
  if (failure === "setup") process.exit(4);
}
if (argv[0] === "exec" && argv.at(-1) === "/acceptance/run.sh") {
  const out = readFileSync(${JSON.stringify(log + ".out")}, "utf8");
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
