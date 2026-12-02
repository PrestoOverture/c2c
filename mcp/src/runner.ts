import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, lstat, mkdir, mkdtemp, open, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, posix, relative, sep } from "node:path";
import { promisify } from "node:util";
import { checkoutSnapshot, git, removeSnapshot } from "./evidence.ts";

export type AcceptanceNetwork = "bridge" | "none";

interface PackageVolume {
  package_id: string;
  image: string;
  volume: string;
}

export interface ContainerRun extends PackageVolume {
  name: string;
  network: AcceptanceNetwork;
  repo: string;
  source_repo?: string;
  snapshot: string;
  out: string;
}

export interface ContainerEngine {
  fill(pkg: PackageVolume, sourceDir: string): Promise<void>;
  clearVolume(name: string): Promise<void>;
  start(run: ContainerRun): Promise<void>;
  exec(name: string, args: string[], opts?: ExecOptions): Promise<CommandResult>;
  sampleCpu(name: string): Promise<number | undefined>;
  remove(name: string): Promise<void>;
}

interface ExecOptions {
  cwd?: string;
  capture?: boolean;
  diagnostics?: boolean;
  onOutput?: () => void;
  signal?: AbortSignal;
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

const OWNER_LABEL = "c2c.acceptance.owner_pid";
const execFileAsync = promisify(execFile);

export function ownerExited(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function ownerLabels(packageId: string) {
  return ["--label", `c2c.acceptance=${packageId}`, "--label", `${OWNER_LABEL}=${process.pid}`];
}

class RunPreflightError extends Error {}

function contains(parent: string, path: string) {
  const child = relative(parent, path);
  return child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

async function cacheMounts(run: ContainerRun) {
  const config = process.env.C2C_ACCEPTANCE_CACHE_MOUNTS;
  if (!config) return [];
  const mounts: string[] = [];
  for (const pair of config.split(",")) {
    const [host, target, ...extra] = pair.split(":");
    if (!isAbsolute(host) || !target || !posix.isAbsolute(target) || extra.length || pair.includes("\0")) {
      throw new RunPreflightError("invalid acceptance cache mount: expected an absolute host:container pair");
    }
    const destination = posix.normalize(target).replace(/\/$/, "");
    if (!destination || ["/work", "/acceptance", "/out", "/tmp"].some(
      (dir) => destination === dir || destination.startsWith(dir + "/"),
    )) {
      throw new RunPreflightError("invalid acceptance cache mount: reserved container path");
    }
    const source = await realpath(host).catch(() => {
      throw new RunPreflightError("invalid acceptance cache mount: host path does not exist");
    });
    if (source.includes(":") || [run.repo, run.source_repo, run.snapshot, run.out].some(
      (dir) => dir && (contains(dir, source) || contains(source, dir)),
    )) {
      throw new RunPreflightError("invalid acceptance cache mount: host path must be separate from the repository and scratch directories");
    }
    mounts.push("-v", `${source}:${destination}:ro`);
  }
  return mounts;
}

export class DockerEngine implements ContainerEngine {
  constructor(private readonly bin = process.env.C2C_DOCKER_BIN ?? "docker") {}

  private command(args: string[], { capture = false, diagnostics, onOutput, signal }: {
    capture?: boolean;
    diagnostics?: "stderr" | "combined";
    onOutput?: () => void;
    signal?: AbortSignal;
  } = {}): Promise<CommandResult> {
    return new Promise((resolve, reject) => {
      const started = performance.now();
      const child = spawn(this.bin, args, {
        signal,
        stdio: ["ignore", capture || diagnostics === "combined" || onOutput ? "pipe" : "ignore", diagnostics || onOutput ? "pipe" : "ignore"],
      });
      const stdout: Buffer[] = [];
      let tail = "";
      const collectTail = (data: string) => { tail = (tail + data).slice(-2000); };
      if (capture) child.stdout?.on("data", (data: Buffer) => stdout.push(data));
      else if (diagnostics === "combined") child.stdout?.setEncoding("utf8").on("data", collectTail);
      child.stderr?.setEncoding("utf8").on("data", collectTail);
      if (onOutput) {
        child.stdout?.on("data", onOutput);
        child.stderr?.on("data", onOutput);
      }
      child.on("error", () => reject(new Error("docker invocation failed")));
      child.on("close", (exit_code) => resolve({
        exit_code, duration_ms: Math.round(performance.now() - started), stdout: Buffer.concat(stdout), output_tail: tail || undefined,
      }));
    });
  }

  private async require(args: string[]) {
    const result = await this.command(args, { diagnostics: "stderr" });
    if (result.exit_code !== 0) throw new DockerCommandError(result.output_tail);
  }

  async clearVolume(name: string) {
    await this.require(["volume", "rm", "-f", name]);
  }

  async fill({ image, volume, package_id }: PackageVolume, sourceDir: string) {
    const helper = `c2c-acc-fill-${randomUUID()}`;
    await this.require(["volume", "create", volume]);
    try {
      let copied = false;
      try {
        await this.require([
          "container", "create", "--name", helper, ...ownerLabels(package_id),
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
    const mounts = await cacheMounts(run);
    // With -v Docker would otherwise silently create a missing named volume.
    await this.require(["volume", "inspect", run.volume]);
    await this.require([
      "run", "-d", "--name", run.name, ...ownerLabels(run.package_id),
      "--network", run.network, "--tmpfs", "/tmp",
      "-v", `${run.snapshot}:/work`, "-v", `${run.volume}:/acceptance:ro`, "-v", `${run.out}:/out`,
      ...mounts,
      ...Object.entries(CONTAINER_ENV).flatMap(([name, value]) => ["-e", `${name}=${value}`]),
      "-w", "/work", "--entrypoint", "sleep", run.image, "infinity",
    ]);
  }

  exec(name: string, args: string[], { cwd, capture, diagnostics, onOutput, signal }: ExecOptions = {}) {
    return this.command(["exec", ...(cwd ? ["-w", cwd] : []), name, ...args], {
      capture, diagnostics: diagnostics ? "combined" : undefined, onOutput, signal,
    });
  }

  async sampleCpu(name: string) {
    const inspect = await this.command(["inspect", "--type", "container", "--format", "{{.State.Running}}", name], { capture: true });
    if (inspect.exit_code !== 0 || inspect.stdout.toString().trim() !== "true") return;
    const stats = await this.command(["stats", "--no-stream", "--format", "{{.CPUPerc}}", name], { capture: true });
    const cpu = stats.stdout.toString().trim();
    if (stats.exit_code === 0 && /^\d+(?:\.\d+)?%$/.test(cpu)) return Number(cpu.slice(0, -1));
  }

  async removeOrphans() {
    const listed = await this.command([
      "ps", "-a", "--no-trunc", "--filter", "label=c2c.acceptance",
      "--format", `{{.ID}} {{.Label "${OWNER_LABEL}"}}`,
    ], { capture: true });
    if (listed.exit_code !== 0) return;
    for (const line of listed.stdout.toString().split("\n")) {
      const [id, pid] = line.trim().split(/\s+/);
      if (/^[0-9a-f]{64}$/.test(id) && ownerExited(Number(pid))) {
        await this.remove(id).catch(() => undefined);
      }
    }
  }

  async remove(name: string) {
    const result = await this.command(["rm", "-f", name], { diagnostics: "stderr" });
    if (result.exit_code !== 0 && !result.output_tail?.includes(`No such container: ${name}\n`)) {
      throw new DockerCommandError(result.output_tail);
    }
  }
}

interface RunSpec extends PackageVolume {
  repo: string;
  source_repo?: string;
  base_commit: string;
  network: AcceptanceNetwork;
  setup_commands: string[];
}

export interface RunTiming {
  setup_duration_ms: number;
  test_duration_ms?: number;
  scratch_bytes: number;
  exit_code?: number | null;
}

// Count logical bytes without following symlinks. Files may disappear while a
// running container writes to the output directory.
async function scratchBytes(path: string): Promise<number> {
  try {
    const info = await lstat(path);
    if (!info.isDirectory()) return info.size;
    let bytes = 0;
    for (const entry of await readdir(path)) bytes += await scratchBytes(join(path, entry));
    return bytes;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
}

function watchRun(engine: ContainerEngine, name: string, out: string, onStall: (stalled: boolean) => void) {
  const watchMs = Number(process.env.C2C_ACCEPTANCE_WATCH_MS) || 60_000;
  const stallMs = Number(process.env.C2C_ACCEPTANCE_STALL_MS) || 600_000;
  let activeAt = performance.now();
  let bytes = 0;
  let sampling = false;
  let stopped = false;
  function activity() {
    if (stopped) return;
    activeAt = performance.now();
    onStall(false);
  }
  const timer = setInterval(async () => {
    if (sampling) return;
    sampling = true;
    try {
      const cpu = await engine.sampleCpu(name);
      if (stopped) return;
      const size = await scratchBytes(out);
      if (stopped) return;
      if ((cpu ?? 0) > 0 || size > bytes) activity();
      else if (cpu === undefined) activeAt = performance.now();
      else if (performance.now() - activeAt >= stallMs) onStall(true);
      bytes = size;
    } catch {
      // A failed sample cannot establish inactivity.
      activeAt = performance.now();
    } finally {
      sampling = false;
    }
  }, watchMs);
  timer.unref();
  return {
    activity,
    stop() {
      stopped = true;
      clearInterval(timer);
      onStall(false);
    },
  };
}

export async function runAcceptance(
  engine: ContainerEngine,
  pkg: RunSpec,
  verifyDigest: (output: Buffer) => boolean,
  { signal, onStep, onStall, populate }: {
    signal: AbortSignal;
    onStep: (step: string) => void;
    onStall: (stalled: boolean) => void;
    populate?: (snapshot: string) => Promise<void>;
  },
): Promise<RunTiming & { results?: Buffer; infra_error?: string; cleanup_failed?: boolean; output_tail?: string; test_output_tail?: string }> {
  const timing: RunTiming = { setup_duration_ms: 0, scratch_bytes: 0 };
  const name = `c2c-acc-run-${randomUUID()}`;
  let temp: string | undefined;
  let snapshot: string | undefined;
  let out: string | undefined;
  let watchdog: ReturnType<typeof watchRun> | undefined;
  let startAttempted = false;
  let removalFailed = false;
  let cleanup_failed: boolean | undefined;
  let results: Buffer | undefined;
  let infra_error: string | undefined;
  let output_tail: string | undefined;
  let test_output_tail: string | undefined;
  let step = "disk";
  const advance = (next: string) => {
    signal.throwIfAborted();
    step = next;
    onStep(step);
  };
  const exec = (args: string[], options?: ExecOptions) => {
    signal.throwIfAborted();
    // Aborting the Docker client releases the exec wait. Cleanup removes the container.
    return engine.exec(name, args, { ...options, signal, onOutput: watchdog?.activity });
  };
  const timedExec = async (args: string[], onDuration: (ms: number) => void) => {
    const started = performance.now();
    let result: CommandResult | undefined;
    try {
      result = await exec(args, { diagnostics: true });
      return result;
    } finally {
      onDuration(result?.duration_ms ?? Math.round(performance.now() - started));
    }
  };
  try {
    advance("disk");
    const minimum = Number(process.env.C2C_MIN_FREE_GB ?? "10");
    if (!Number.isFinite(minimum) || minimum < 0) throw new RunPreflightError("invalid C2C_MIN_FREE_GB");
    const tempVolume = await realpath(tmpdir());
    const { stdout } = await execFileAsync("df", ["-Pk", tempVolume], { signal, env: { ...process.env, LC_ALL: "C" } });
    const availableKiB = stdout.match(/[ \t]+\d+[ \t]+\d+[ \t]+(-?\d+)[ \t]+\d+%[ \t]/)?.[1];
    if (availableKiB === undefined) throw new Error("could not read temp volume free space");
    if (Number(availableKiB) < minimum * 1024 ** 2) {
      throw new RunPreflightError(`insufficient free space on the temp volume (C2C_MIN_FREE_GB=${minimum})`);
    }
    advance("snapshot");
    temp = await mkdtemp(join(tempVolume, "c2c-acceptance-"));
    snapshot = join(temp, "snapshot");
    out = join(temp, "out");
    await mkdir(out);
    if (populate) await populate(snapshot);
    else await checkoutSnapshot(pkg.repo, snapshot, pkg.base_commit);

    advance("container");
    startAttempted = true;
    await engine.start({ ...pkg, name, snapshot, out });
    signal.throwIfAborted();
    watchdog = watchRun(engine, name, out, onStall);

    advance("digest");
    // Print each path with NUL framing before its checksum. BusyBox sha256sum
    // prints literal newlines in filenames, while GNU sha256sum escapes them.
    const digest = await exec(["find", ".", "!", "-type", "d", "-print0", "-type", "f", "-exec", "sha256sum", "{}", ";"], {
      cwd: "/acceptance", capture: true,
    });
    if (digest.exit_code !== 0 || !verifyDigest(digest.stdout)) throw new Error("digest mismatch");

    advance("home");
    if ((await exec(["mkdir", "-p", "/tmp/home"])).exit_code !== 0) throw new Error("home setup failed");

    advance("setup");
    for (const command of pkg.setup_commands) {
      const setup = await timedExec(["sh", "-c", command], (ms) => { timing.setup_duration_ms += ms; });
      if (setup.exit_code !== 0) {
        output_tail = setup.output_tail;
        throw new Error("setup failed");
      }
    }

    const resultPath = join(out, "results.jsonl");
    await rm(resultPath, { force: true });
    advance("test");
    const test = await timedExec(["sh", "/acceptance/run.sh"], (ms) => { timing.test_duration_ms = ms; });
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
    if (error instanceof RunPreflightError) {
      infra_error = error.message;
      startAttempted = false;
    }
    if (error instanceof DockerCommandError) output_tail = error.output_tail;
  } finally {
    watchdog?.stop();
    onStep("cleanup");
    const cleanup = async (action: () => Promise<unknown>) => {
      try {
        await action();
      } catch (error) {
        cleanup_failed = true;
        if (!infra_error) {
          infra_error = "cleanup failed";
          if (error instanceof DockerCommandError) output_tail = error.output_tail;
        }
      }
    };
    if (startAttempted) {
      await cleanup(async () => {
        try {
          await engine.remove(name);
        } catch (error) {
          removalFailed = true;
          throw error;
        }
      });
    }
    await cleanup(async () => {
      timing.scratch_bytes = (snapshot ? await scratchBytes(snapshot) : 0) + (out ? await scratchBytes(out) : 0);
    });
    if (snapshot) await cleanup(() => removeSnapshot(pkg.repo, snapshot!));
    if (temp) await cleanup(() => rm(temp!, { recursive: true, force: true }));
    if (snapshot) await cleanup(() => git(pkg.repo, ["worktree", "prune"]));
  }
  if (signal.aborted) return { ...timing, infra_error: removalFailed ? "cleanup failed" : "cancelled", cleanup_failed, output_tail };
  return { ...timing, results, infra_error, cleanup_failed, output_tail, test_output_tail };
}
