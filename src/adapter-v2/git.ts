import { execFile } from "node:child_process";
import { addAbortListener } from "node:events";
import { lstat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { packDiff, reviewPatch, reviewPaths } from "../core/diff";
import type { Config } from "../core/config";
import { ignorePaths } from "../core/privacy";

export const reviewInput = z.strictObject({
  scope: z.enum(["working-tree", "staged", "branch", "files"]),
  base: z.string().min(1).max(256).optional(),
  files: z.array(z.string().max(4096)).max(200).optional(),
  focus: z.string().max(8_000).optional(),
  notes: z.string().max(8_000).optional(),
});

export type ReviewInput = z.infer<typeof reviewInput>;
const exec = promisify(execFile);
const patches = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--submodule=short", "--ignore-submodules=all"];
export type ReviewPermission = (action: "shell" | "read" | "external_directory", resources: string[]) => Promise<void>;

export class ReviewPermissionError extends Error {
  constructor(cause: unknown) {
    super("Git review permission was denied.", { cause });
  }
}

class GitOutputLimit extends Error {
  constructor() { super("Git output exceeded 16 MiB. Review a smaller files scope."); }
}

export async function collectDiff(directory: string, projectDirectory: string, input: ReviewInput, config: Config,
  redact: (text: string, patch?: boolean) => string, signal: AbortSignal, authorize: ReviewPermission) {
  async function permission(action: Parameters<ReviewPermission>[0], resources: string[]) {
    signal.throwIfAborted();
    let cancel!: (reason: unknown) => void;
    const aborted = new Promise<never>((_, reject) => { cancel = reject; });
    using listener = addAbortListener(signal, () => cancel(signal.reason));
    try { await Promise.race([authorize(action, resources), aborted]); }
    catch (error) {
      signal.throwIfAborted();
      throw new ReviewPermissionError(error);
    }
    signal.throwIfAborted();
  }

  async function git(args: string[], cwd = directory, noIndex = false, optional = false) {
    const command = `git ${args.map((arg) => /^[\w./\-]+$/.test(arg) ? arg : JSON.stringify(arg)).join(" ")}`;
    await permission("shell", [command]);
    try {
      const pending = exec("git", ["--literal-pathspecs", "-c", "core.quotePath=false", "-c", "core.fsmonitor=false", ...args], {
        cwd, signal, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
      });
      pending.child.stdin?.end();
      return (await pending).stdout;
    } catch (error) {
      signal.throwIfAborted();
      const failure = error as { code?: unknown; stdout?: string };
      if (noIndex && failure.code === 1 && typeof failure.stdout === "string") return failure.stdout;
      if (optional && typeof failure.code === "number") return "";
      if (failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw new GitOutputLimit();
      if (failure.code === "ENOENT") throw new Error("Git was not found on the OpenCode server PATH.");
      throw new Error("Git could not collect the review diff. Check the repository, base ref, and review scope.");
    }
  }
  if (input.base && input.scope !== "branch") throw new Error("Use base only with branch scope.");
  if (input.files && input.scope !== "files") throw new Error("Use files only with files scope.");
  const requested = input.scope === "files" ? reviewPaths(input.files) : [];
  const root = (await git(["rev-parse", "--show-toplevel"])).replace(/\r?\n$/, "");
  const outside = relative(projectDirectory, root);
  if (isAbsolute(outside) || outside === ".." || outside.startsWith(`..${sep}`)) {
    await permission("external_directory", [root]);
  }
  const atRoot = (args: string[], noIndex = false, optional = false) => git(args, root, noIndex, optional);
  async function trackedPatches(command: string[], paths: string[], output: Map<string, string>): Promise<void> {
    let raw: string | undefined;
    try {
      raw = await atRoot([...command, ...patches, "--raw", "-z", "--patch", "--", ...paths]);
    } catch (error) {
      if (!(error instanceof GitOutputLimit) || paths.length < 2) throw error;
    }
    if (raw === "") return;
    if (raw !== undefined) {
      // NUL-separated raw headers give exact filenames in the same order as the patches.
      const separator = raw.indexOf("\0\0");
      const headers = raw.slice(0, separator < 0 ? -1 : separator).split("\0");
      const parts = separator < 0 ? [] : raw.slice(separator + 2).split(/(?=^diff --git )/m);
      if (!headers.every((field, index) => index % 2 ? paths.includes(field) : /^:[0-7]{6} /.test(field))) {
        throw new Error("Git returned an unexpected review path.");
      }
      // diff-index can emit a raw entry with no patch when only file metadata changed.
      if (separator < 0 && raw.endsWith("\0") && headers.length % 2 === 0) return;
      if (headers.length === parts.length * 2) {
        for (const [index, patch] of parts.entries()) {
          const formatted = reviewPatch(patch, config.perFileDiffCharBudget, redact);
          if (formatted) output.set(headers[index * 2 + 1]!, formatted);
        }
        return;
      }
    }
    if (paths.length > 1) {
      const middle = Math.floor(paths.length / 2);
      await trackedPatches(command, paths.slice(0, middle), output);
      await trackedPatches(command, paths.slice(middle), output);
      return;
    }
    throw new Error("Git returned a patch that could not be matched to its paths.");
  }
  const ignored = ignorePaths(config.ignoreGlobs, true);
  const selections = requested.filter((file) => !ignored(file));
  if (requested.length && !selections.length) return "";

  const working = input.scope === "working-tree" || input.scope === "files";
  let command = ["diff", "--cached"];
  let tracked: string[];
  if (input.scope === "staged") tracked = (await atRoot([...command, ...patches, "--name-only", "-z", "--"])).split("\0");
  else if (input.scope === "branch") {
    const base = input.base ?? ((await atRoot(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], false, true)).trim() || "main");
    const revision = (await atRoot(["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`], false, true)).trim();
    if (!/^[a-f0-9]{40,64}$/.test(revision)) throw new Error("Cannot resolve review base. Specify a local ref, for example origin/main.");
    command = ["diff", `${revision}...HEAD`];
    tracked = (await atRoot([...command, ...patches, "--name-only", "-z", "--"])).split("\0");
  } else {
    const head = (await atRoot(["rev-parse", "--verify", "HEAD"], false, true)).trim();
    const baseline = head || (await atRoot(["hash-object", "-t", "tree", "--stdin"])).trim();
    // Working-tree diff discovery can run clean filters. List index paths and staged deletions first.
    tracked = (await atRoot(["ls-files", "--cached", "-z", "--"])).split("\0");
    if (head) {
      const deleted = await atRoot(["diff", "--cached", head, ...patches, "--diff-filter=D", "--name-only", "-z", "--"]);
      tracked = tracked.concat(deleted.split("\0"));
    }
    command = ["diff-index", baseline];
  }
  const untracked = working
    ? (await atRoot(["ls-files", "--others", "--exclude-standard", "-z", "--"])).split("\0")
    : [];
  const selection = new Set(selections);
  const selected = (file: string) => file && !ignored(file) && (!requested.length || selection.has(file));
  const files = [...new Set([...tracked, ...untracked].filter(selected))];
  const indexed = new Set(tracked);
  const unstaged = new Set(untracked);
  const review: string[] = [];
  let retained = 0;
  const groups: string[][] = [];
  let groupSize = 0;
  for (const file of files) {
    if (!groups.length || groupSize + file.length + 3 > 12_000 || groups.at(-1)!.length >= 50) {
      groups.push([]);
      groupSize = 0;
    }
    groups.at(-1)!.push(file);
    groupSize += file.length + 3;
  }
  let processed = 0;
  for (const group of groups) {
    await permission("read", group.map((file) => join(root, file)));
    const byFile = new Map<string, string>();
    const paths = group.filter((file) => indexed.has(file));
    if (paths.length) await trackedPatches(command, paths, byFile);
    // A path can be both a tracked deletion and an untracked replacement.
    for (const file of group) {
      const formatted = [byFile.get(file) ?? ""];
      if (unstaged.has(file) && (await lstat(join(root, file)).catch(() => undefined))?.isFile()) {
        const raw = await atRoot(["diff", ...patches, "--no-index", "--", "/dev/null", file], true);
        formatted.push(reviewPatch(raw, config.perFileDiffCharBudget, redact));
      }
      const patch = packDiff(formatted, config.perFileDiffCharBudget);
      if (patch) {
        review.push(patch);
        retained += patch.length + 1;
      }
      processed++;
      if (retained > config.diffCharBudget && processed < files.length) {
        // shortcut: the exact count covers collected patch text; remaining files are reported separately.
        const omitted = `\n[${files.length - processed} additional paths omitted: diff budget]`;
        return packDiff(review, config.diffCharBudget - omitted.length) + omitted;
      }
    }
  }
  return packDiff(review, config.diffCharBudget);
}
