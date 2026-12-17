import { clip } from "./context";

export function reviewPaths(files?: readonly string[]) {
  if (!files?.length) throw new Error("The files scope requires repository-relative file paths.");
  return [...new Set(files.map((file) => {
    const normalized = file.replaceAll("\\", "/").replace(/^\.\//, "");
    if (!normalized || /^[/:]|^[a-z]:/i.test(normalized) || /[\0\r\n]/.test(normalized)
      || normalized.split("/").some((part) => !part || part === ".." || part === ".")) {
      throw new Error("Review paths must be literal files within the Git repository.");
    }
    return normalized;
  }))];
}

export function reviewPatch(patch: string, perFile: number, redact: (text: string, patch?: boolean) => string) {
  if (/^(?:Binary files .* differ|GIT binary patch|Submodule )|^[-+]Subproject commit /m.test(patch)) return "";
  if (!patch.startsWith("diff --git ")) return "";
  return clip(redact(patch, true), perFile);
}

export function packDiff(patches: ReadonlyArray<string>, budget: number) {
  return clip(patches.filter(Boolean).join("\n"), budget, false);
}
