import { z } from "zod";

export function parseModel(value: string) {
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1 || /\s/.test(value)) {
    throw new Error("Invalid advisor model ID. Use provider/model; see `opencode models`.");
  }
  return { providerID: value.slice(0, slash), id: value.slice(slash + 1) };
}

const integer = (min: number, max: number, fallback: number) => z.int().min(min).max(max).default(fallback);
const patterns = z.array(z.string().min(1).max(512)).max(64);
const model = z.string().min(1).max(256);
const nudge = z.strictObject({
  enabled: z.boolean().default(true),
  repeatedFailures: integer(2, 50, 3),
});

export const configSchema = z.strictObject({
  $schema: z.string().optional(),
  advisorModels: z.union([model, z.array(model).min(1).max(16)]).default(["openai/gpt-6.2-sol"]),
  maxCallsPerSession: integer(0, 10_000, 20),
  maxReviewsPerSession: integer(0, 10_000, 10),
  cooldownSeconds: integer(0, 86_400, 5),
  timeoutSeconds: integer(1, 3_600, 90),
  maxOutputTokens: z.int().min(1).max(128_000).optional(),
  transcriptCharBudget: integer(256, 1_000_000, 24_000),
  diffCharBudget: integer(128, 1_000_000, 60_000),
  perFileDiffCharBudget: integer(128, 1_000_000, 12_000),
  maxCostPerSession: z.number().positive().optional(),
  redact: z.boolean().default(true),
  redactPatterns: patterns.refine((values) => values.every((value) => {
    try { new RegExp(value, "g"); return true; } catch { return false; }
  }), "Expected valid JavaScript regular expressions").default([]),
  ignoreGlobs: patterns.default([]),
  stuckNudge: nudge.default({ enabled: true, repeatedFailures: 3 }),
  injectReminder: z.boolean().default(false),
  showAdvisorThinking: z.boolean().default(false).describe("Accepted for compatibility; OpenCode V2 transient requests do not expose reasoning text."),
  disabled: z.boolean().default(false),
});

export type Config = Omit<z.output<typeof configSchema>, "advisorModels"> & { advisorModels: string[] };

export function resolveConfig(layers: readonly { source: string; value: unknown }[]) {
  const merged: Record<string, unknown> = {};
  const sources = new Map<string, string>();
  const warnings: string[] = [];
  for (const { source, value } of layers) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      warnings.push(`${source}: root must be an object`);
      continue;
    }
    for (const [key, raw] of Object.entries(value)) {
      if (!Object.hasOwn(configSchema.shape, key)) {
        warnings.push(`${source}: rejected unknown key ${JSON.stringify(key)}`);
        continue;
      }
      if (key === "$schema") continue;
      const field = configSchema.shape[key as keyof typeof configSchema.shape];
      if (key === "stuckNudge" && typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
        const valid: Record<string, unknown> = {};
        for (const [name, setting] of Object.entries(raw)) {
          if (Object.hasOwn(nudge.shape, name) && nudge.shape[name as keyof typeof nudge.shape].safeParse(setting).success) {
            valid[name] = setting;
          } else warnings.push(`${source}: rejected stuckNudge.${JSON.stringify(name)}`);
        }
        if (Object.keys(valid).length === 0) continue;
        merged[key] = { ...(merged[key] as object | undefined), ...valid };
      } else {
        const parsed = field.safeParse(raw);
        if (!parsed.success) {
          warnings.push(`${source}: rejected ${key} (${parsed.error.issues[0]?.message})`);
          continue;
        }
        merged[key] = parsed.data;
      }
      sources.set(key, source);
    }
  }
  const parsed = configSchema.parse(merged);
  const advisorModels = [...new Set(typeof parsed.advisorModels === "string" ? [parsed.advisorModels] : parsed.advisorModels)];
  return { config: { ...parsed, advisorModels }, sources, warnings };
}
