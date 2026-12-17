import { describe, expect, test } from "bun:test";
import { parseModel, resolveConfig } from "../src/core/config";
import { clip, packContext } from "../src/core/context";
import { packDiff, reviewPatch, reviewPaths } from "../src/core/diff";
import { ignorePaths, makeRedactor } from "../src/core/privacy";
import { adviceKinds, formatReview, systemPrompt } from "../src/core/prompts";
import { acquire, emptyUsage, settle } from "../src/core/quota";
import { detectLoop, emptyLoop } from "../src/core/stuck";

test("model IDs split only on the first slash; malformed IDs are deferred to the call", () => {
  expect(parseModel("router/org/model")).toEqual({ providerID: "router", id: "org/model" });
  expect(() => parseModel("provider/")).toThrow("provider/model");
  expect(resolveConfig([{ source: "options", value: { advisorModels: "bad-model" } }]).config.advisorModels)
    .toEqual(["bad-model"]);
});

test("config keeps valid lower-priority values and reports rejected keys", () => {
  const resolved = resolveConfig([
    { source: "global", value: { cooldownSeconds: 8, stuckNudge: { enabled: false }, disabled: true } },
    { source: "project", value: { cooldownSeconds: -1, redactPatterns: ["["], unknown: 1 } },
    { source: "options", value: { stuckNudge: { repeatedFailures: 5, typo: true }, disabled: false } },
  ]);
  expect(resolved.config).toMatchObject({ cooldownSeconds: 8, disabled: false, stuckNudge: { enabled: false, repeatedFailures: 5 } });
  expect(resolved.sources.get("cooldownSeconds")).toBe("global");
  expect(resolved.warnings).toHaveLength(4);
  expect(resolved.warnings.join(" ")).toContain('stuckNudge."typo"');
});

test("redacts real-shaped synthetic secrets, dotenv values and custom patterns", () => {
  const redact = makeRedactor(true, ["custom-[a-z]+"], ["known-value", "a=b"]);
  const input = [
    "Header: Bearer abc.def.1234567890", "ghp_123456789012", "sk-proj-123456789012",
    "export SERVICE_KEY=dotenv-value", "api_key: \"a quoted value\"", "custom-hide",
    "-----BEGIN PRIVATE KEY-----\nSECRET-BODY\n-----END PRIVATE KEY-----", "known-value a=b",
  ].join("\n");
  const output = redact(input);
  for (const secret of ["abc.def", "123456789012", "dotenv-value", "quoted value", "custom-hide", "SECRET-BODY", "known-value", "a=b"]) {
    expect(output).not.toContain(secret);
  }
  expect(output).toContain("export SERVICE_KEY=[redacted]");
  expect(makeRedactor(false, [])(input)).toBe(input);
});

test("redaction preserves ordinary code and bearer documentation", () => {
  const redact = makeRedactor(true, []);
  const lines = [
    "MAX_RETRIES = 5", "CONFIG_PATH = build/settings.json", "SHELL := /bin/sh",
    "const enabled = true; // true by default", "Use Bearer authentication for the API",
    "password: string;", "const settings: { accessToken: string[] } = input;",
    "function f(token: Token) {}", "interface Config { password: Promise<string>; }",
    "type Options = { token: Token | null };", "type Config = { password: Alpha & Beta };",
  ];
  for (const line of lines) {
    expect(redact(line)).toBe(line);
    expect(redact(`+${line}`, true)).toBe(`+${line}`);
  }
  expect(redact("DBPASSWORD=compact-test-credential")).toBe("DBPASSWORD=[redacted]");
  expect(redact("password: AbCdEfGhIjKl")).toBe("password: [redacted]");
  expect(redact("password: Alpha&Beta")).toBe("password: [redacted]");
  expect(redact("Authorization: Bearer a1b2c3d4e5f6g7h8")).toBe("Authorization: [redacted]");
  expect(redact("Authorization: Basic dGVzdDpmaXh0dXJl")).not.toContain("dGVzdDpmaXh0dXJl");
  expect(redact('+  "Authorization": "Basic dGVzdDpmaXh0dXJl"', true)).not.toContain("dGVzdDpmaXh0dXJl");
  expect(redact("PASSWORD=part(one){two}<three>")).toBe("PASSWORD=[redacted]");
  expect(redact("-PASSWORD=part(one){two}<three>", true)).toBe("-PASSWORD=[redacted]");
});

test("quoted secrets with escaped quotes are redacted in text and patches", () => {
  const redact = makeRedactor(true, []);
  for (const assignment of [
    String.raw`"password": "prefix\"sensitive suffix", other: ok`,
    String.raw`'token': 'prefix\'sensitive suffix', other: ok`,
    String.raw`secret: "prefix\"sensitive suffix`,
  ]) {
    for (const patch of [false, true]) {
      const result = redact(patch ? `+${assignment}\n+keep` : assignment, patch);
      const name = assignment.slice(0, assignment.indexOf(":"));
      expect(result.startsWith(`${patch ? "+" : ""}${name}: [redacted]`)).toBe(true);
      if (patch) expect(result.endsWith("\n+keep")).toBe(true);
      expect(result).not.toMatch(/prefix|sensitive suffix/);
      if (assignment.endsWith("other: ok")) expect(result).toContain("other: ok");
    }
  }
});

test("a credential on the next JSON line is masked without dropping diff markers", () => {
  const redact = makeRedactor(true, []);
  expect(redact('  "password":\n    "fixture-pass"')).toBe('  "password":\n    [redacted]');
  expect(redact('+  "password":\n+    "fixture-pass"\n+  "next": true', true))
    .toBe('+  "password":\n+    [redacted]\n+  "next": true');
  expect(redact('   "password":\n-    "previous",\n+    "replacement",', true))
    .toBe('   "password":\n-    [redacted],\n+    [redacted],');
  expect(redact('-  "password":\n+  "password": "replacement"', true))
    .toBe('-  "password":\n+  "password": [redacted]');
});

test("redacting a long non-secret line stays responsive", () => {
  const line = "summary-part-".repeat(16_000);
  const redact = makeRedactor(true, []);
  const start = performance.now();
  expect(redact(line)).toBe(line);
  expect(performance.now() - start).toBeLessThan(2_000);
});

test("review path filters cover ignored, binary, dependency and generated files", () => {
  const ignored = ignorePaths(["private/**"], true);
  for (const path of ["sub/.env.local", "src\\vendor\\data.js", "dist/output.js", "package-lock.json", "src/a.generated.ts", "private/a.ts", "Cargo.lock", "sub/deno.lock"]) {
    expect(ignored(path)).toBe(true);
  }
  expect(ignored("src/util.ts")).toBe(false);
  const exact = ignorePaths(["private/customer.txt"]);
  expect(exact("private/./customer.txt")).toBe(true);
  expect(exact("C:\\work\\docs\\..\\private\\customer.txt")).toBe(true);
  expect(exact("private/../customer.txt")).toBe(false);
  expect(reviewPaths(["./src/a.ts", "src\\a.ts"])).toEqual(["src/a.ts"]);
  expect(() => reviewPaths(["../outside"])).toThrow("within");
  expect(reviewPatch("diff --git a/a b/a\nBinary files a/a and b/a differ\n", 128, String)).toBe("");
  expect(packDiff(["x".repeat(150), "y".repeat(150)], 128)).toHaveLength(128);
});

test("redaction preserves diff signs and every line of a multiline secret patch", () => {
  const patch = [
    "diff --git a/f b/f", "--- a/f", "+++ b/f", "@@ -1 +1,4 @@",
    "-API_KEY=old-value", "+API_KEY=new-value", "+-----BEGIN PRIVATE KEY-----",
    "+private-key-body", "+-----END PRIVATE KEY-----",
  ].join("\n");
  const result = reviewPatch(patch, 2_000, makeRedactor(true, []));
  expect(result).toContain("-API_KEY=[redacted]\n+API_KEY=[redacted]\n+[redacted]\n+[redacted]\n+[redacted]");
  expect(result).not.toMatch(/old-value|new-value|private-key-body/);
});

test("bounded context pins task/latest/plan, prioritizes old errors and redacts before clipping", () => {
  const transcript = packContext([
    { role: "user", text: "the original task" },
    { role: "error", text: "old error needs attention" },
    { role: "tool", text: "old".repeat(1_000) },
    { role: "plan", text: "step one" },
    { role: "user", text: "the latest clarification" },
    { role: "tool", text: `HEAD ${"x".repeat(2_000)} hidden-value TAIL` },
  ], 900, makeRedactor(true, ["hidden-value"]));
  for (const required of ["the original task", "old error", "step one", "the latest clarification", "HEAD", "TAIL", "[truncated "]) {
    expect(transcript).toContain(required);
  }
  expect(transcript).not.toContain("hidden-value");
  expect(transcript.length).toBeLessThanOrEqual(900);
  expect(clip(`head${"x".repeat(40)}tail`, 30)).toMatch(/^head.*\[truncated \d+ chars\].*tail$/);
});

test("a full transcript keeps recent errors instead of dropping all of them", () => {
  const errors = Array.from({ length: 800 }, (_, i) => ({ role: "error" as const, text: `error #${i} ${"detail ".repeat(30)}` }));
  const transcript = packContext(errors, 24_000, String);
  expect(transcript).toContain("error #799");
  expect(transcript).not.toContain("error #0 ");
  expect(transcript).toContain("older errors omitted");
  expect(transcript.length).toBeLessThanOrEqual(24_000);
});

test("quota reserves atomically, refunds without cooldown, and counts reviews inside the call budget", () => {
  const { config } = resolveConfig([{ source: "test", value: { maxCallsPerSession: 2, maxReviewsPerSession: 1 } }]);
  const pending = acquire(emptyUsage, config, true, 100);
  expect(() => acquire(pending, config, false, 100)).toThrow("already in progress");
  const refunded = settle(pending, true, false);
  const review = settle(acquire(refunded, config, true, 100), true, true, 100);
  expect(() => acquire(review, config, false, 101)).toThrow("cooldown");
  expect(() => acquire(review, config, true, 5_100)).toThrow("review budget");
  const spent = settle(acquire(review, config, false, 5_100), false, true, 5_100);
  expect(() => acquire(spent, config, false, 10_100)).toThrow("call budget");
  expect(() => acquire({ ...emptyUsage, cost: 1 }, { ...config, maxCostPerSession: 1 }, false, 100)).toThrow("cost budget");
});

describe("stuck detection", () => {
  test("successful verification clears prior edits", () => {
    const edit = { tool: "edit", edit: true, path: "src/file.ts" };
    let state = detectLoop(emptyLoop, edit, 3).state;
    state = detectLoop(state, edit, 3).state;
    state = detectLoop(state, { tool: "bash", command: "bun test", verified: true }, 3).state;
    expect(detectLoop(state, edit, 3).nudge).toBe(false);
  });
  for (const steps of [
    [{ tool: "read", error: "permission" }, { tool: "read", error: "ENOENT" }, { tool: "read", error: "timeout" }],
    [10, 12, 19].map((line) => ({ tool: "bash", command: "bun test", error: `error at line ${line}` })),
    [1, 2, 3].map(() => ({ tool: "edit", edit: true, path: "src/file.ts" })),
  ]) {
    test(`nudges for repeated ${steps[0]?.tool} and respects a ten-step gap`, () => {
      let state = emptyLoop;
      for (const [index, step] of steps.entries()) {
        const result = detectLoop(state, step, 3);
        expect(result.nudge).toBe(index === 2);
        state = result.state;
      }
      const step = steps.at(-1)!;
      for (let index = 1; index <= 10; index++) {
        const result = detectLoop(state, step, 3);
        expect(result.nudge).toBe(index === 10);
        state = result.state;
      }
    });
  }
});

test("prompts are kind-specific and reviews validate verdict and line ranges", () => {
  expect(new Set(adviceKinds.map(systemPrompt)).size).toBe(4);
  expect(systemPrompt("review")).toContain("Return only JSON");
  const review = {
    verdict: "changes-requested",
    findings: [{ severity: "major", file: "src/main.ts", startLine: 2, endLine: 4, problem: 'Broken "}" handling.', why: "Data can disappear.", fix: "Await the write." }],
    missingTests: ["Concurrent write"], risks: ["Existing callers"],
  };
  const json = JSON.stringify(review);
  for (const text of [json, `\`\`\`json\n${json}\n\`\`\``, `Here's my {review}:\n${json}`, `${json}\nEnd of review.`,
    `Example: {}\nInvalid: {"example":}\nActual review:\n${json}`, `Unfinished example: {"verdict":\nActual review:\n${json}`]) {
    const markdown = formatReview(text);
    expect(markdown).toContain("major** src/main.ts:2–4");
    expect(markdown).toContain("re-review at most once");
  }
  expect(formatReview(json.slice(0, -1))).toBeUndefined();
  expect(formatReview('{"verdict":"made up"}')).toBeUndefined();
  expect(formatReview(JSON.stringify({ ...review, findings: [{ ...review.findings[0], endLine: 1 }] }))).toBeUndefined();
  expect(formatReview(JSON.stringify({ ...review, verdict: "approve" }))).toContain("Verdict: changes-requested");
});
