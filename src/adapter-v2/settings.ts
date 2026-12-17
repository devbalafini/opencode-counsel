import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { parseModel, resolveConfig } from "../core/config";
import { isSecretEnvValue } from "../core/privacy";

export function settings(directory: string, options: unknown) {
  let primary: string | undefined;
  let disabled: boolean | undefined;
  let lastWarnings = "";
  const paths = [
    join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode", "counsel.json"),
    join(directory, ".opencode", "counsel.json"),
  ];
  const pluginOptions = { source: "OpenCode plugin options", value: options ?? {} };
  const optionWarnings = resolveConfig([pluginOptions]).warnings;
  const lastValid = new Map<string, unknown>();
  function read() {
    const warnings: string[] = [];
    let unreadable = false;
    const files = paths.flatMap((source) => {
      try {
        const value: unknown = JSON.parse(readFileSync(source, "utf8"));
        const checked = resolveConfig([{ source, value }]);
        if (checked.warnings.length) {
          warnings.push(...checked.warnings);
        } else {
          lastValid.set(source, value);
          return [{ source, value }];
        }
      } catch (error) {
        const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
        if (missing && !lastValid.has(source)) return [];
        warnings.push(`${source}: ${error instanceof SyntaxError ? "invalid JSON" : missing ? "file disappeared" : "file could not be read"}`);
      }
      if (lastValid.has(source)) {
        warnings.push(`${source}: using the last valid settings`);
        return [{ source, value: lastValid.get(source) }];
      }
      unreadable = true;
      return [];
    });
    warnings.push(...optionWarnings);
    const blocked = unreadable || optionWarnings.length > 0;
    const layers = optionWarnings.length ? files : [...files, pluginOptions];
    if (disabled !== undefined) layers.push({ source: "/advisor", value: { disabled } });
    const loaded = resolveConfig(layers);
    for (const [source, model] of [["/advisor", primary], ["COUNSEL_ADVISOR_MODEL", process.env.COUNSEL_ADVISOR_MODEL]] as const) {
      if (model === undefined) continue;
      if (!model.trim()) {
        warnings.push(`${source}: rejected empty model ID`);
        continue;
      }
      loaded.config.advisorModels = [model, ...loaded.config.advisorModels.filter((item) => item !== model)];
      loaded.sources.set("advisorModels", source);
    }
    loaded.warnings.unshift(...warnings);
    if (blocked) {
      loaded.config.disabled = true;
      loaded.warnings.push("Consultations are blocked until the invalid Counsel settings are corrected or removed.");
    }
    const message = loaded.warnings.join("\n");
    if (message && message !== lastWarnings) console.warn(`opencode-counsel:\n${message}`);
    lastWarnings = message;
    return { ...loaded, blocked };
  }
  return {
    read,
    command(argument: string) {
      if (argument === "on" || argument === "off") disabled = argument === "off";
      else if (argument && argument !== "status") {
        parseModel(argument);
        primary = argument;
      }
      return read();
    },
  };
}

export function dotenvValues(directory: string): string[] {
  // shortcut: only checkout-root dotenv files, add explicit redactPatterns for other layouts.
  let names: string[];
  try { names = readdirSync(directory); } catch { return []; }
  return names.filter((name) => /^\.env(?:\.|$)/.test(name)).flatMap((name) => {
    try {
      const path = join(directory, name);
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.size > 65_536) return [];
      return Object.entries(parseEnv(readFileSync(path, "utf8")))
        .flatMap(([name, value]) => typeof value === "string" && isSecretEnvValue(name, value) ? [value] : []);
    } catch { return []; }
  });
}
