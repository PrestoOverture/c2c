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
  for (let i = 0; i < 600; i++) {
    const status = await call(client, "codex_acceptance_status", { package_id });
    if (status.state !== "checking") return status;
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
import { appendFileSync, writeFileSync } from "node:fs";
const argv = process.argv.slice(2);
const failure = ${JSON.stringify(failure)};
appendFileSync(${JSON.stringify(log)}, JSON.stringify(argv) + "\\n");
if ((failure === "create" && argv[0] === "container") || (failure === "run" && argv[0] === "run")) {
  process.stderr.write(${JSON.stringify(dockerStderr)});
  process.exit(1);
}
if (failure === "create" && argv[0] === "rm") {
  process.stderr.write("helper does not exist");
  process.exit(1);
}
const mounts = argv.filter((_, index) => argv[index - 1] === "-v");
if (argv[0] === "run") writeFileSync(${JSON.stringify(log + ".out")}, mounts.at(-1).slice(0, -5));
if (argv[0] === "exec" && argv.includes("find")) process.stdout.write(${JSON.stringify(`./run.sh\0${digest}  ./run.sh\n`)});
if (argv[0] === "exec" && argv.includes("first setup")) {
  process.stdout.write(${JSON.stringify(privateOutput[0])});
  process.stderr.write(${JSON.stringify(privateOutput[1])});
  if (failure === "setup") process.exit(4);
}
if (argv[0] === "exec" && argv.at(-1) === "/acceptance/run.sh") {
  const { readFileSync } = await import("node:fs");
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
      const calls: string[][] = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      const [createVolume, createHelper, copy, removeHelper] = calls;
      const helper = createHelper[3];
      expect(createVolume).toEqual(["volume", "create", volume]);
      expect(createHelper).toEqual([
        "container", "create", "--name", helper,
        "--mount", `type=volume,source=${volume},target=/dst,volume-nocopy`, "--entrypoint", "sh", "alpine",
      ]);
      expect(copy).toEqual(["cp", f.input.source_dir + "/.", helper + ":/dst"]);
      expect(removeHelper).toEqual(["rm", "-f", helper]);
      const runs = calls.filter(([command]) => command === "run");
      expect(runs).toHaveLength(2);
      expect(runs[0][3]).not.toBe(runs[1][3]);
      for (const run of runs) {
        const name = run[3];
        const snapshot = run[11].slice(0, -6);
        const out = run[15].slice(0, -5);
        expect(snapshot).toEndWith("/snapshot");
        expect(out).toEndWith("/out");
        expect(run).toEqual([
          "run", "-d", "--name", name, "--label", `c2c.acceptance=${id}`, "--network", "none", "--tmpfs", "/tmp",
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
