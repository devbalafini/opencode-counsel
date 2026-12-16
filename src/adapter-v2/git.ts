import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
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

export async function collectDiff(directory: string, input: ReviewInput, config: Config, redact: (text: string) => string, signal: AbortSignal) {
  async function git(args: string[], cwd = directory, noIndex = false) {
    signal.throwIfAborted();
    try {
      const result = await exec("git", ["--literal-pathspecs", "-c", "core.quotePath=false", "-c", "core.fsmonitor=false", ...args], {
        cwd, signal, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
      });
      return result.stdout;
    } catch (error) {
      signal.throwIfAborted();
      const failure = error as { code?: unknown; stdout?: string };
      if (noIndex && failure.code === 1 && typeof failure.stdout === "string") return failure.stdout;
      if (failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        throw new Error("Git output exceeded 16 MiB. Review a smaller files scope.");
      }
      if (failure.code === "ENOENT") throw new Error("Git was not found on the OpenCode server PATH.");
      throw new Error("Git could not collect the review diff. Check the repository, base ref, and review scope.");
    }
  }
  if (input.base && input.scope !== "branch") throw new Error("Use base only with branch scope.");
  if (input.files && input.scope !== "files") throw new Error("Use files only with files scope.");
  const requested = input.scope === "files" ? reviewPaths(input.files) : [];
  const root = (await git(["rev-parse", "--show-toplevel"])).trimEnd();
  const atRoot = (args: string[], noIndex = false) => git(args, root, noIndex);
  const ignored = ignorePaths(config.ignoreGlobs, true);
  const selections = requested.filter((file) => !ignored(file));
  if (requested.length && !selections.length) return "";

  let target: string[] = ["HEAD"];
  if (input.scope === "staged") target = ["--cached"];
  else if (input.scope === "branch") {
    const base = input.base ?? await atRoot(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])
      .then((ref) => ref.trim()).catch(() => "main");
    let revision: string;
    try {
      revision = (await atRoot(["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`])).trim();
    } catch {
      signal.throwIfAborted();
      throw new Error("Cannot resolve review base. Specify a local ref, for example origin/main.");
    }
    if (!/^[a-f0-9]{40,64}$/.test(revision)) throw new Error("Git returned an invalid review base.");
    target = [`${revision}...HEAD`];
  } else {
    // The index is the only baseline in an unborn repository; merge both patches there.
    const hasHead = await atRoot(["rev-parse", "--verify", "HEAD"]).then(() => true).catch(() => false);
    if (!hasHead) target = [];
  }
  const working = input.scope === "working-tree" || input.scope === "files";
  const targets = working && !target.length ? [["--cached"], []] : [target];
  const batches = await Promise.all(targets.map(async (ref) => ({
    ref, names: new Set((await atRoot(["diff", ...patches, "--name-only", "-z", ...ref, "--", ...selections])).split("\0")),
  })));
  const untracked = working
    ? (await atRoot(["ls-files", "--others", "--exclude-standard", "-z", "--", ...selections])).split("\0")
    : [];
  const selection = new Set(selections);
  const selected = (file: string) => file && !ignored(file) && (!requested.length || selection.has(file));
  const files = [...new Set([...batches.flatMap(({ names }) => [...names]), ...untracked].filter(selected))];
  const unstaged = new Set(untracked);
  const review: string[] = [];
  let retained = 0;
  for (const [index, file] of files.entries()) {
    signal.throwIfAborted();
    let raw: string;
    if (unstaged.has(file)) {
      if (!(await lstat(join(root, file)).catch(() => undefined))?.isFile()) continue;
      raw = await atRoot(["diff", ...patches, "--no-index", "--", "/dev/null", file], true);
    } else {
      raw = (await Promise.all(batches.filter(({ names }) => names.has(file))
        .map(({ ref }) => atRoot(["diff", ...patches, ...ref, "--", file])))).join("\n");
    }
    const patch = reviewPatch(raw, config.perFileDiffCharBudget, redact);
    if (!patch) continue;
    review.push(patch);
    retained += patch.length + 1;
    if (retained > config.diffCharBudget && index < files.length - 1) {
      // shortcut: the exact count covers collected patch text; remaining files are reported separately.
      const omitted = `\n[${files.length - index - 1} additional changed files not collected: diff budget]`;
      return packDiff(review, config.diffCharBudget - omitted.length) + omitted;
    }
  }
  return packDiff(review, config.diffCharBudget);
}
