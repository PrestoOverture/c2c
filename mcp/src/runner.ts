import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, mkdir, mkdtemp, open, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkoutSnapshot, git, removeSnapshot } from "./evidence.ts";

export type AcceptanceNetwork = "bridge" | "none";

interface PackageVolume {
  image: string;
  volume: string;
}

export interface ContainerRun extends PackageVolume {
  name: string;
  package_id: string;
  network: AcceptanceNetwork;
  snapshot: string;
  out: string;
}

export interface ContainerEngine {
  fill(pkg: PackageVolume, sourceDir: string): Promise<void>;
  start(run: ContainerRun): Promise<void>;
  exec(name: string, args: string[], opts?: { cwd?: string; capture?: boolean }): Promise<CommandResult>;
  remove(name: string): Promise<void>;
}

interface CommandResult {
  exit_code: number | null;
  duration_ms: number;
  stdout: Buffer;
}

export const CONTAINER_ENV = {
  HOME: "/tmp/home",
  TMPDIR: "/tmp",
  C2C_ACCEPTANCE: "/acceptance",
  C2C_OUT: "/out",
} as const;

export class DockerEngine implements ContainerEngine {
  constructor(private readonly bin = process.env.C2C_DOCKER_BIN ?? "docker") {}

  private command(args: string[], capture = false): Promise<CommandResult> {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const child = spawn(this.bin, args, { stdio: ["ignore", capture ? "pipe" : "ignore", "ignore"] });
      const stdout: Buffer[] = [];
      child.stdout?.on("data", (data: Buffer) => stdout.push(data));
      child.on("error", () => reject(new Error("docker invocation failed")));
      child.on("close", (exit_code) => resolve({ exit_code, duration_ms: Date.now() - started, stdout: Buffer.concat(stdout) }));
    });
  }

  private async require(args: string[]) {
    if ((await this.command(args)).exit_code !== 0) throw new Error("docker command failed");
  }

  async fill({ image, volume }: PackageVolume, sourceDir: string) {
    const helper = `c2c-acc-fill-${randomUUID()}`;
    await this.require(["volume", "create", volume]);
    try {
      try {
        await this.require([
          "container", "create", "--name", helper,
          "--mount", `type=volume,source=${volume},target=/dst,volume-nocopy`,
          "--entrypoint", "sh", image,
        ]);
        await this.require(["cp", `${sourceDir}/.`, `${helper}:/dst`]);
      } finally {
        await this.remove(helper);
      }
    } catch (error) {
      await this.command(["volume", "rm", volume]).catch(() => undefined);
      throw error;
    }
  }

  async start(run: ContainerRun) {
    // With -v Docker would otherwise silently create a missing named volume.
    await this.require(["volume", "inspect", run.volume]);
    await this.require([
      "run", "-d", "--name", run.name, "--label", `c2c.acceptance=${run.package_id}`,
      "--network", run.network, "--tmpfs", "/tmp",
      "-v", `${run.snapshot}:/work`, "-v", `${run.volume}:/acceptance:ro`, "-v", `${run.out}:/out`,
      ...Object.entries(CONTAINER_ENV).flatMap(([name, value]) => ["-e", `${name}=${value}`]),
      "-w", "/work", "--entrypoint", "sleep", run.image, "infinity",
    ]);
  }

  exec(name: string, args: string[], { cwd, capture }: { cwd?: string; capture?: boolean } = {}) {
    return this.command(["exec", ...(cwd ? ["-w", cwd] : []), name, ...args], capture);
  }

  remove(name: string) {
    return this.require(["rm", "-f", name]);
  }
}

interface RunSpec extends PackageVolume {
  package_id: string;
  repo: string;
  base_commit: string;
  network: AcceptanceNetwork;
  setup_commands: string[];
}

export interface RunTiming {
  setup_duration_ms: number;
  test_duration_ms?: number;
  exit_code?: number | null;
}

export async function runAcceptance(
  engine: ContainerEngine,
  pkg: RunSpec,
  verifyDigest: (output: Buffer) => boolean,
  onStep: (step: string) => void,
): Promise<RunTiming & { results?: Buffer; infra_error?: string }> {
  const timing: RunTiming = { setup_duration_ms: 0 };
  const name = `c2c-acc-run-${randomUUID()}`;
  let temp: string | undefined;
  let snapshot: string | undefined;
  let startAttempted = false;
  let results: Buffer | undefined;
  let infra_error: string | undefined;
  let step = "snapshot";
  const advance = (next: string) => {
    step = next;
    onStep(step);
  };
  try {
    advance("snapshot");
    temp = await mkdtemp(join(tmpdir(), "c2c-acceptance-"));
    temp = await realpath(temp);
    snapshot = join(temp, "snapshot");
    const out = join(temp, "out");
    await mkdir(out);
    await checkoutSnapshot(pkg.repo, snapshot, pkg.base_commit);

    advance("container");
    startAttempted = true;
    await engine.start({ ...pkg, name, snapshot, out });

    advance("digest");
    // Print each path with NUL framing before its checksum. BusyBox sha256sum
    // prints literal newlines in filenames, while GNU sha256sum escapes them.
    const digest = await engine.exec(name, ["find", ".", "!", "-type", "d", "-print0", "-type", "f", "-exec", "sha256sum", "{}", ";"], {
      cwd: "/acceptance", capture: true,
    });
    if (digest.exit_code !== 0 || !verifyDigest(digest.stdout)) throw new Error("digest mismatch");

    advance("home");
    if ((await engine.exec(name, ["mkdir", "-p", "/tmp/home"])).exit_code !== 0) throw new Error("home setup failed");

    advance("setup");
    for (const command of pkg.setup_commands) {
      const setup = await engine.exec(name, ["sh", "-c", command]);
      timing.setup_duration_ms += setup.duration_ms;
      if (setup.exit_code !== 0) throw new Error("setup failed");
    }

    const resultPath = join(out, "results.jsonl");
    await rm(resultPath, { force: true });
    advance("test");
    const test = await engine.exec(name, ["sh", "/acceptance/run.sh"]);
    timing.test_duration_ms = test.duration_ms;
    timing.exit_code = test.exit_code;
    if (test.exit_code === null) throw new Error("test did not run");

    advance("results");
    const file = await open(resultPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) throw new Error("results is not a file");
      results = await file.readFile();
    } finally {
      await file.close();
    }
  } catch {
    // Host and Docker errors can contain private paths or package output.
    infra_error = step === "digest" ? "package digest check failed" : `${step} failed`;
  } finally {
    advance("cleanup");
    const cleanup = async (action: () => Promise<unknown>) => {
      try { await action(); } catch { infra_error ??= "cleanup failed"; }
    };
    if (startAttempted) await cleanup(() => engine.remove(name));
    if (snapshot) await cleanup(() => removeSnapshot(pkg.repo, snapshot!));
    if (temp) await cleanup(() => rm(temp!, { recursive: true, force: true }));
    if (snapshot) await cleanup(() => git(pkg.repo, ["worktree", "prune"]));
  }
  return { ...timing, results, infra_error };
}
