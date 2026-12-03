import { checkoutSnapshot, git, gitRaw, matchingFiles } from "./evidence.ts";

export interface ProbeHunk {
  index: number;
  file: string;
  line_start: number;
  line_end: number;
  comment_only: boolean;
  status: "proven" | "unproven" | "infra_error" | "not_run";
  // Populated only for hunks that ran.
  failed?: string[];
  errors?: string[];
  missing?: string[];
  infra_error?: string;
}

interface ProbeBlock {
  hunk: ProbeHunk;
  reverse: Buffer;
}

export interface ProbeOptions {
  hunks?: number[];
  max_runs?: number;
}

const diffArgs = ["diff", "--raw", "-z", "--patch", "--binary", "--no-color", "--no-relative", "--no-renames",
  "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", "--unified=3", "--inter-hunk-context=0",
  "--submodule=short", "--ignore-submodules=none"];

export async function captureProbePatch(snapshot: string, cwd: string, base: string, testPaths?: string[]) {
  // The snapshot already excludes ignored, untracked source files. Force intent-to-add
  // so a tracked addition that matches .gitignore also makes it into the archived patch.
  const untracked = await gitRaw(snapshot, ["ls-files", "--others", "-z"]);
  if (untracked.length) await git(snapshot, ["--literal-pathspecs", "add", "-f", "-N", "--pathspec-from-file=-", "--pathspec-file-nul"], untracked);
  const tests = await matchingFiles(cwd, base, testPaths?.filter((path) => path.trim() !== ""));
  const patch = await gitRaw(snapshot, [...diffArgs, base, "--"]);
  return { patch, tests: splitPatch(patch).files.map(({ file }) => file).filter((file) => tests.has(file)) };
}

export function committedProbePatch(repo: string, base: string, commit: string) {
  return gitRaw(repo, [...diffArgs, base, commit, "--"]);
}

function splitPatch(raw: Buffer) {
  const files: { file: string; typeChange: boolean }[] = [];
  let offset = 0;
  // With --raw -z, Git prints NUL-terminated metadata/path pairs followed by
  // an extra NUL and the unified diff. --no-renames keeps the pairs fixed.
  while (raw[offset] === 58) {
    const headerEnd = raw.indexOf(0, offset);
    const pathEnd = raw.indexOf(0, headerEnd + 1);
    files.push({
      file: raw.toString("utf8", headerEnd + 1, pathEnd),
      typeChange: raw[headerEnd - 1] === 84,
    });
    offset = pathEnd + 1;
  }
  return { files, patch: raw.subarray(offset + 1) };
}

function commentOnly(file: string, lines: string[]) {
  if (/\.(?:md|markdown|txt|rst|adoc)$/i.test(file)) return true;
  const hashComment = !/\.(?:c|h|cc|cpp|cxx|hpp|hh|hxx|cs|m|mm|swift|[mc]?[jt]sx?|css|scss|less)$/i.test(file);
  const comment = () => {
    let closing: string | undefined;
    return (source: string) => {
      let line = source.trim();
      while (line) {
        if (closing) {
          const end = line.indexOf(closing);
          if (end < 0) return true;
          line = line.slice(end + closing.length).trimStart();
          closing = undefined;
        } else if (line.startsWith("/*") || line.startsWith("<!--")) {
          closing = line.startsWith("/*") ? "*/" : "-->";
          line = line.slice(closing === "*/" ? 2 : 4);
        } else {
          return line.startsWith("//") || (hashComment && line.startsWith("#") && !line.startsWith("#!"))
            || (/\.(?:sql|lua|hs)$/i.test(file) && line.startsWith("--"));
        }
      }
      return true;
    };
  };
  const oldLine = comment();
  const newLine = comment();
  for (const line of lines) {
    if (line.startsWith("-") && !oldLine(line.slice(1))) return false;
    if (line.startsWith("+") && !newLine(line.slice(1))) return false;
    if (line.startsWith(" ")) {
      oldLine(line.slice(1));
      newLine(line.slice(1));
    }
  }
  return true;
}

export function prepareProbe(raw: Buffer, testFiles: string[], options: ProbeOptions) {
  const { files, patch } = splitPatch(raw);
  const tests = new Set(testFiles);
  // Latin-1 keeps every byte reversible even when source lines aren't UTF-8.
  const sections = patch.toString("latin1").split(/(?=^diff --git )/m);
  const blocks: ProbeBlock[] = [];
  let sectionIndex = 0;
  for (const { file, typeChange } of files) {
    const filePatch = sections.slice(sectionIndex, sectionIndex + (typeChange ? 2 : 1));
    sectionIndex += filePatch.length;
    if (tests.has(file)) continue;
    for (const section of filePatch) {
      const [header, ...hunks] = section.split(/(?=^@@ )/m);
      const entireFile = /^(?:new|deleted) file mode /m.test(header);
      const textHeader = header.split("\n").filter((line) => /^(?:diff --git |--- |\+\+\+ )/.test(line)).join("\n") + "\n";
      for (const body of hunks) {
        const [range, ...lines] = body.split("\n");
        const [, start, count] = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(range)!;
        const line_start = Number(start);
        const line_end = line_start + Math.max(0, Number(count ?? 1) - 1);
        blocks.push({
          hunk: { index: blocks.length, file, line_start, line_end, comment_only: commentOnly(file, lines), status: "not_run" },
          reverse: Buffer.from(entireFile ? section : textHeader + body, "latin1"),
        });
      }
    }
  }
  const selected = options.hunks && new Set(options.hunks);
  for (const index of selected ?? []) {
    if (!blocks[index]) throw new Error(`unknown acceptance hunk index ${index}`);
  }
  const plan = selected ? blocks.filter(({ hunk }) => selected.has(hunk.index)) : blocks;
  return {
    patch,
    blocks: plan.filter(({ hunk }) => !hunk.comment_only),
    comment_only: plan.filter(({ hunk }) => hunk.comment_only).map(({ hunk }) => hunk),
  };
}

export function populateProbeSnapshot(repo: string, base: string, patch: Buffer, reverse?: Buffer) {
  return async (snapshot: string) => {
    await checkoutSnapshot(repo, snapshot, base);
    if (patch.length) await git(snapshot, ["apply", "--binary", "--whitespace=nowarn", "-"], patch);
    if (reverse) await git(snapshot, ["apply", "--reverse", "--whitespace=nowarn", "-"], reverse);
  };
}

