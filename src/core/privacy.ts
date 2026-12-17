import { posix } from "node:path";
import picomatch from "picomatch";

const privateGlobs = [
  "**/.git/**", "**/.env", "**/.env.*", "**/*.env", "**/*.pem", "**/*.p12", "**/*.key",
  "**/id_rsa*", "**/id_ed25519*",
];
const reviewGlobs = [
  "**/node_modules/**", "**/vendor/**", "**/third_party/**", "**/dist/**", "**/build/**",
  "**/generated/**", "**/coverage/**", "**/*.generated.*", "**/*.gen.*", "**/*.pb.go", "**/*.g.cs", "**/*.min.*", "**/*.map",
  "**/*.lock", "**/*.lockb", "**/package-lock.json", "**/npm-shrinkwrap.json",
  "**/pnpm-lock.yaml", "**/go.sum", "**/Podfile.lock", "**/packages.lock.json",
];

export function ignorePaths(globs: readonly string[], review = false) {
  const match = picomatch([...privateGlobs, ...globs, ...(review ? reviewGlobs : [])], { dot: true, nocase: true });
  return (path: string) => {
    const normalized = posix.normalize(path.replaceAll("\\", "/")).replace(/^\/+/, "");
    return match(normalized) || normalized.split("/").some((_, index, segments) => match(segments.slice(index).join("/")));
  };
}

const secretName = /(?:^|[_-])(?:key|token|secret|password|passwd|credential[s]?|private|authorization)(?:$|[_-])/i;
const commonValue = /^(?:true|false|null|undefined|yes|no|on|off|development|production|staging|test|local|default|public|localhost|[+-]?\d{1,6})$/i;

function isSecretName(name: string) {
  return secretName.test(name.replace(/([a-z\d])([A-Z])/g, "$1_$2"))
    || /(?:apikey|token|secret|password|passwd|credentials?|authorization)$/i.test(name);
}

export function isSecretEnvValue(name: string, raw: string) {
  const value = raw.trim();
  if (!value || commonValue.test(value)) return false;
  if (isSecretName(name)) return true;
  if (value.includes("://") && URL.canParse(value) && new URL(value).password) return true;
  if (value.length < 8 || !/^[a-z\d._~+/=-]+$/i.test(value) || /^\d+$/.test(value)) return false;
  const counts = new Map<string, number>();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const frequency = count / value.length;
    entropy -= frequency * Math.log2(frequency);
  }
  // Plain words need stronger evidence before they are replaced everywhere.
  return entropy >= (/^[a-z]+$|^[A-Z]+$/.test(value) ? 4 : 3);
}

const credential = /(^[ +\-]|(?<![\w-]))(["']?)((?=[\w-]*(?:key|token|secret|password|passwd|credential|private|authorization))[a-z_][\w-]*)\2([ \t]*[:=][ \t]*)(?:(["'])(?:\\(?:[^\r\n]|(?=\r?$))|(?!\5)[^\\\r\n])*(?:\5|(?=\r?$))|(?:Bearer[ \t]+)?[^\s"',;]+)/gim;
const quotedValue = String.raw`(?:"(?:\\[^\r\n]|[^"\\\r\n])*"|'(?:\\[^\r\n]|[^'\\\r\n])*')`;
const valueLine = String.raw`([ +\-]?[ \t]*)${quotedValue}(?=[ \t]*(?:[,}\]]|\r?$))`;
const splitCredential = new RegExp(String.raw`(^[ +\-]?[ \t]*(["'])([\w-]+)\2[ \t]*:[ \t]*)(\r?\n(?:${valueLine}[^\r\n]*\r?\n)*${valueLine})`, "gm");
const splitValue = new RegExp(`^${valueLine}`, "gm");
const primitiveType = /^(?:string|number|boolean|bigint|symbol|any|unknown|never|void|object)(?:\[\])?(?=$|[)\]}])/;
const customType = /^[A-Z][\w.]*(?:\[\])*[ \t]*(?:<[\w[{]|[|&);},])/;
const secrets = [
  /-----BEGIN [^\r\n-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\r\n-]*PRIVATE KEY-----|$)/g,
  /(?<=\bAuthorization["']?[ \t]*[:=][ \t]*["']?Basic[ \t]+)[A-Za-z0-9+/]+={0,2}/gi,
  /(?<=\bBearer[ \t]+)[A-Za-z0-9._~+/=-]{16,}/gi,
  /\b(?:sk-[\w-]{10,}|sk_(?:live|test)_[\w-]{8,}|gh[pousr]_[\w-]{10,}|github_pat_[\w-]{10,}|xox[baprs]-[\w-]{8,}|AKIA[A-Z0-9]{16}|AIza[\w-]{30,})\b/g,
];

export function makeRedactor(enabled: boolean, extra: readonly string[], known: readonly string[] = []) {
  if (!enabled) return (text: string) => text;
  const values = [...new Set(known.filter(Boolean))].sort((a, b) => b.length - a.length);
  const literals = values.length ? new RegExp(values.map((value) => {
    const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return /^\w{1,3}$/.test(value) ? `\\b${escaped}\\b` : escaped;
  }).join("|"), "g") : undefined;
  const custom = extra.map((pattern) => new RegExp(pattern, "g"));
  const patterns = [...(literals ? [literals] : []), ...secrets, ...custom];
  return (text: string, patch = false) => {
    let output = text;
    for (const pattern of patterns) {
      if (!patch) {
        output = output.replace(pattern, "[redacted]");
        continue;
      }
      const source = output;
      output = source.replace(pattern, (match: string, ...args: unknown[]) => {
        const offset = args.at(typeof args.at(-1) === "object" ? -3 : -2) as number;
        const startsLine = offset === 0 || source[offset - 1] === "\n";
        return match.split("\n").map((line, index) => {
          if (!line) return "";
          const prefix = (startsLine || index > 0) ? (/^[ +\-]/.exec(line)?.[0] ?? "") : "";
          return `${prefix}[redacted]`;
        }).join("\n");
      });
    }
    // A diff can show both the old and new values below the same unchanged key.
    output = output.replace(splitCredential, (match, key: string, _quote: string, name: string, values: string) =>
      isSecretName(name) ? key + values.replace(splitValue, "$1[redacted]") : match);
    return output.replace(credential, (match, marker: string, quote: string, name: string, separator: string,
      valueQuote: string | undefined, offset: number, source: string) => {
      const prefix = `${marker}${quote}${name}${quote}${separator}`;
      const value = match.slice(prefix.length);
      if (!isSecretName(name) || commonValue.test(value)) return match;
      if (!quote && !valueQuote && separator.includes(":")) {
        if (primitiveType.test(value)) return match;
        const before = source.slice(source.lastIndexOf("\n", offset - 1) + 1, offset);
        if (/(?:[{(,]|\b(?:const|let|var))[ \t]*$/.test(before) && customType.test(source.slice(offset + prefix.length))) return match;
      }
      return `${prefix}[redacted]`;
    });
  };
}
