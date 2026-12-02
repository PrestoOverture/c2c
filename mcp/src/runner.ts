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
  exec(name: string, args: string[], opts?: ExecOptions): Promise<CommandResult>;
  remove(name: string): Promise<void>;
}

interface ExecOptions {
  cwd?: string;
  capture?: boolean;
  diagnostics?: boolean;
}

interface CommandResult {
  exit_code: number | null;
  duration_ms: number;
  stdout: Buffer;
  output_tail?: string;
}

export class DockerCommandError extends Error {
  constructor(readonly output_tail?: string) {
    super("docker command failed");
  }
}

export const CONTAINER_ENV = {
  HOME: "/tmp/home",
  TMPDIR: "/tmp",
  C2C_ACCEPTANCE: "/acceptance",
  C2C_OUT: "/out",
} as const;

export class DockerEngine implements ContainerEngine {
  constructor(private readonly bin = process.env.C2C_DOCKER_BIN ?? "docker") {}

  private command(args: string[], { capture = false, diagnostics }: {
    capture?: boolean;
    diagnostics?: "stderr" | "combined";
  } = {}): Promise<CommandResult> {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const child = spawn(this.bin, args, {
        stdio: ["ignore", capture || diagnostics === "combined" ? "pipe" : "ignore", diagnostics ? "pipe" : "ignore"],
      });
      const stdout: Buffer[] = [];
      let tail = "";
      const collectTail = (data: string) => { tail = (tail + data).slice(-2000); };
      if (capture) child.stdout?.on("data", (data: Buffer) => stdout.push(data));
      else if (diagnostics === "combined") child.stdout?.setEncoding("utf8").on("data", collectTail);
      child.stderr?.setEncoding("utf8").on("data", collectTail);
      child.on("error", () => reject(new Error("docker invocation failed")));
      child.on("close", (exit_code) => resolve({
        exit_code, duration_ms: Date.now() - started, stdout: Buffer.concat(stdout), output_tail: tail || undefined,
      }));
    });
  }

  private async require(args: string[]) {
    const result = await this.command(args, { diagnostics: "stderr" });
    if (result.exit_code !== 0) throw new DockerCommandError(result.output_tail);
  }

  async fill({ image, volume }: PackageVolume, sourceDir: string) {
    const helper = `c2c-acc-fill-${randomUUID()}`;
    await this.require(["volume", "create", volume]);
    try {
      let copied = false;
      try {
        await this.require([
          "container", "create", "--name", helper,
          "--mount", `type=volume,source=${volume},target=/dst,volume-nocopy`,
          "--entrypoint", "sh", image,
        ]);
        await this.require(["cp", `${sourceDir}/.`, `${helper}:/dst`]);
        copied = true;
      } finally {
        // Preserve the create/copy error if the helper cannot be removed either.
        if (copied) await this.remove(helper);
        else await this.remove(helper).catch(() => undefined);
      }
    } catch (error) {
      await this.require(["volume", "rm", volume]).catch(() => undefined);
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

  exec(name: string, args: string[], { cwd, capture, diagnostics }: ExecOptions = {}) {
    return this.command(["exec", ...(cwd ? ["-w", cwd] : []), name, ...args], {
      capture, diagnostics: diagnostics ? "combined" : undefined,
    });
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
): Promise<RunTiming & { results?: Buffer; infra_error?: string; output_tail?: string; test_output_tail?: string }> {
  const timing: RunTiming = { setup_duration_ms: 0 };
  const name = `c2c-acc-run-${randomUUID()}`;
  let temp: string | undefined;
  let snapshot: string | undefined;
  let startAttempted = false;
  let results: Buffer | undefined;
  let infra_error: string | undefined;
  let output_tail: string | undefined;
  let test_output_tail: string | undefined;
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
      const setup = await engine.exec(name, ["sh", "-c", command], { diagnostics: true });
      timing.setup_duration_ms += setup.duration_ms;
      if (setup.exit_code !== 0) {
        output_tail = setup.output_tail;
        throw new Error("setup failed");
      }
    }

    const resultPath = join(out, "results.jsonl");
    await rm(resultPath, { force: true });
    advance("test");
    const test = await engine.exec(name, ["sh", "/acceptance/run.sh"], { diagnostics: true });
    timing.test_duration_ms = test.duration_ms;
    timing.exit_code = test.exit_code;
    test_output_tail = test.output_tail;
    if (test.exit_code === null) throw new Error("test did not run");

    advance("results");
    const file = await open(resultPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) throw new Error("results is not a file");
      results = await file.readFile();
    } finally {
      await file.close();
    }
  } catch (error) {
    infra_error = step === "digest" ? "package digest check failed" : `${step} failed`;
    if (error instanceof DockerCommandError) output_tail = error.output_tail;
  } finally {
    advance("cleanup");
    const cleanup = async (action: () => Promise<unknown>) => {
      try {
        await action();
      } catch (error) {
        if (!infra_error) {
          infra_error = "cleanup failed";
          if (error instanceof DockerCommandError) output_tail = error.output_tail;
        }
      }
    };
    if (startAttempted) await cleanup(() => engine.remove(name));
    if (snapshot) await cleanup(() => removeSnapshot(pkg.repo, snapshot!));
    if (temp) await cleanup(() => rm(temp!, { recursive: true, force: true }));
    if (snapshot) await cleanup(() => git(pkg.repo, ["worktree", "prune"]));
  }
  return { ...timing, results, infra_error, output_tail, test_output_tail };
}
