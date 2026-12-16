export type Entry = { role: "user" | "assistant" | "tool" | "plan" | "error"; text: string };

export function clip(text: string, budget: number, middle = true): string {
  if (text.length <= budget) return text;
  const marker = (count: number) => `[truncated ${count} chars]`;
  let retained = Math.max(0, budget - marker(text.length).length);
  while (retained + marker(text.length - retained).length < budget && retained < text.length - 1) retained++;
  const label = marker(text.length - retained);
  if (label.length > budget) return "";
  const head = middle ? Math.ceil(retained / 2) : retained;
  const tail = retained - head;
  return text.slice(0, head) + label + (tail > 0 ? text.slice(-tail) : "");
}

export function packContext(entries: readonly Entry[], budget: number, redact: (text: string) => string) {
  const first = entries.find((entry) => entry.role === "user");
  const latest = entries.findLast((entry) => entry.role === "user");
  const plan = entries.findLast((entry) => entry.role === "plan");
  const pinned = [
    ["Original task", first],
    ["Latest user message", latest],
    ["Latest plan / todo", plan],
  ] as const;
  const header = pinned.flatMap(([label, entry]) => entry
    ? [`${label}: ${clip(redact(entry.text), Math.floor(budget / 6) - label.length - 3)}`]
    : []).join("\n");
  const prefix = `${header}\n\nRecent transcript:\n`;
  const remaining = budget - prefix.length;
  const lines = entries.flatMap((entry) => {
    if (entry === first || entry === latest || entry === plan) return [];
    const limit = entry.role === "error" ? 900 : entry.role === "tool" ? 1_200 : 4_000;
    return [{ error: entry.role === "error", text: `[${entry.role}] ${clip(redact(entry.text), limit)}\n` }];
  });
  const errors = lines.filter((line) => line.error);
  const keep = new Map<(typeof lines)[number], string>();
  let used = 0;
  for (const line of [...errors].reverse().concat(lines.filter((line) => !line.error).reverse())) {
    const allowance = line.error ? Math.floor(remaining / Math.max(1, errors.length)) : remaining - used;
    if (allowance < 32 || used >= remaining) continue;
    const text = clip(line.text.trimEnd(), Math.min(allowance, remaining - used) - 1) + "\n";
    keep.set(line, text);
    used += text.length;
  }
  const errorsOmitted = errors.filter((line) => !keep.has(line)).length;
  const transcript = lines.flatMap((line) => keep.get(line) ?? []).join("");
  if (!errorsOmitted) return prefix + transcript;
  const note = `[${errorsOmitted} older errors omitted: context budget]\n`;
  return prefix + note + clip(transcript, remaining - note.length);
}
