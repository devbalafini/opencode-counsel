import picomatch from "picomatch";

const privateGlobs = [
  "**/.git/**", "**/.env", "**/.env.*", "**/*.env", "**/*.pem", "**/*.p12", "**/*.key",
  "**/id_rsa*", "**/id_ed25519*",
];
const reviewGlobs = [
  "**/node_modules/**", "**/vendor/**", "**/third_party/**", "**/dist/**", "**/build/**",
  "**/generated/**", "**/coverage/**", "**/*.generated.*", "**/*.gen.*", "**/*.pb.go", "**/*.g.cs", "**/*.min.*", "**/*.map",
  "**/*.lock", "**/*.lockb", "**/package-lock.json", "**/npm-shrinkwrap.json",
  "**/pnpm-lock.yaml", "**/deno.lock", "**/uv.lock", "**/Cargo.lock", "**/go.sum",
  "**/Gemfile.lock", "**/Podfile.lock", "**/composer.lock", "**/packages.lock.json",
];

export function ignorePaths(globs: readonly string[], review = false) {
  const match = picomatch([...privateGlobs, ...globs, ...(review ? reviewGlobs : [])], { dot: true, nocase: true });
  return (path: string) => {
    const normalized = path.replaceAll("\\", "/").replace(/^\.\/|^\/+/g, "");
    return match(normalized) || normalized.split("/").some((_, index, segments) => match(segments.slice(index).join("/")));
  };
}

const secrets = [
  /-----BEGIN [^\r\n-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\r\n-]*PRIVATE KEY-----|$)/g,
  /\bBearer[ \t]+[A-Za-z0-9._~+/=-]+/gi,
  /\b(?:sk-[\w-]{10,}|sk_(?:live|test)_[\w-]{8,}|gh[pousr]_[\w-]{10,}|github_pat_[\w-]{10,}|xox[baprs]-[\w-]{8,}|AKIA[A-Z0-9]{16}|AIza[\w-]{30,})\b/g,
  /^([+\- ]?(?:\d+[:|]\s*)?[ \t]*(?:export[ \t]+)?[A-Z_][A-Z0-9_]*[ \t]*=[ \t]*).+$/gm,
  /(?:"|')?\b(?:[\w-]*(?:api[-_]?key|token|password|secret)|authorization)(?:"|')?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi,
];

export function makeRedactor(enabled: boolean, extra: readonly string[], known: readonly string[] = []) {
  if (!enabled) return (text: string) => text;
  const values = [...new Set(known.filter(Boolean))].sort((a, b) => b.length - a.length);
  const literals = values.length ? new RegExp(values.map((value) => {
    const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return /^\w{1,3}$/.test(value) ? `\\b${escaped}\\b` : escaped;
  }).join("|"), "g") : undefined;
  const custom = extra.map((pattern) => new RegExp(pattern, "g"));
  return (text: string) => {
    let output = literals ? text.replace(literals, "[redacted]") : text;
    for (const pattern of [...secrets, ...custom]) output = output.replace(pattern, "[redacted]");
    return output;
  };
}
