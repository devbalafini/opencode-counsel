import { afterEach, beforeEach, expect, test } from "bun:test";
import type { SessionMessageInfo } from "@opencode/client";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advisor, guardMessage } from "../src/adapter-v2/advisor";
import { collectDiff, ReviewPermissionError } from "../src/adapter-v2/git";
import { dotenvValues, settings } from "../src/adapter-v2/settings";
import { resolveConfig } from "../src/core/config";
import { ignorePaths } from "../src/core/privacy";
import { transcript } from "../src/adapter-v2/transcript";

let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "opencode-counsel-test-")); });
afterEach(() => { rmSync(directory, { recursive: true, force: true }); });

const signal = () => new AbortController().signal;
const request = { kind: "design" as const, question: "Use opaque-dotenv-value and Bearer fake.test.token.123?" };

function fake(outcomes: Record<string, "success" | "429" | "500" | "400" | "cancel" | "create-503" | "missing-model" | "invalid-review" | "valid-review" | "truncated">,
  beforeRemove?: () => Promise<void>, overrides = {}, controls: {
    beforeGet?: () => Promise<void>; cleanupTimeout?: number; messages?: SessionMessageInfo[];
    afterSignalCheck?: (model: string, signal: AbortSignal) => Promise<void>;
  } = {}) {
  const createOrder: string[] = [];
  const deleted: string[] = [];
  const sent: string[] = [];
  const limits: number[] = [];
  const live = new Map<string, { model: { providerID: string; id: string }; metadata?: Record<string, unknown> }>();
  const clock = { now: 10_000 };
  const control = new AbortController();
  const counters = settings(directory, { advisorModels: Object.keys(outcomes), maxCallsPerSession: 2, ...overrides });
  const service = advisor({
    async get({ sessionID }) {
      if (sessionID === "parent") await controls.beforeGet?.();
      const child = live.get(sessionID);
      return { location: { directory }, metadata: child?.metadata, cost: child ? 0.02 : undefined };
    },
    async create(input) {
      if (!input?.id || !input.model) throw new Error("Missing child fields");
      expect(input.parentID).toBe("parent");
      expect(input.title).toBe("advisor");
      expect(input.permissions).toEqual([{ action: "*", resource: "*", effect: "deny" }]);
      const model = `${input.model.providerID}/${input.model.id}`;
      createOrder.push(model);
      if (outcomes[model] === "create-503") throw { status: 503 };
      live.set(input.id, { model: input.model, metadata: input.metadata ?? undefined });
      return { id: input.id };
    },
    async generate({ sessionID, prompt }, options) {
      expect(prompt).toBe("Counsel consultation");
      const captured = service.children.get(sessionID);
      if (!captured) throw new Error("Child guard missing");
      await expect(service.run(sessionID, request, signal())).rejects.toThrow(guardMessage);
      captured.dispatched = true;
      sent.push(captured.text);
      limits.push(captured.maxOutputTokens);
      const model = live.get(sessionID)?.model;
      const outcome = model && outcomes[`${model.providerID}/${model.id}`];
      if (outcome === "cancel") control.abort();
      options.signal.throwIfAborted();
      if (model) await controls.afterSignalCheck?.(model.id, options.signal);
      if (outcome === "missing-model") throw { _tag: "SessionRunnerModel.ModelUnavailableError" };
      if (outcome && /^\d+$/.test(outcome)) throw { status: Number(outcome), message: "upstream" };
      const text = outcome === "invalid-review" ? '{"verdict":"approve"'
        : outcome === "valid-review" ? 'Review below:\n{"verdict":"approve","findings":[],"missingTests":[],"risks":[]}\nDone.'
        : outcome === "truncated" ? "" : "Check the contract first.";
      return { text, cost: 0.02, tokens: {
        input: 20, output: outcome === "truncated" ? 0 : 8,
        reasoning: outcome === "truncated" ? captured.maxOutputTokens : 0, cache: { read: 0, write: 0 },
      } };
    },
    async context({ sessionID }): Promise<SessionMessageInfo[]> {
      if (sessionID === "parent") return controls.messages ?? [
        { id: "msg_start", type: "user", time: { created: 0 }, text: "Original task with ghp_123456789012" },
      ];
      throw new Error("Transient advisor responses should not enter child history");
    },
    async remove({ sessionID }) {
      await beforeRemove?.();
      if (!live.delete(sessionID)) throw { _tag: "Session.NotFoundError" };
      deleted.push(sessionID);
    },
  }, counters, () => clock.now, controls.cleanupTimeout);
  return { service, createOrder, sent, deleted, live, clock, control, limits };
}

test("root dotenv values are selected by credential name or entropy", () => {
  writeFileSync(join(directory, ".env"), "DEBUG=true\nPORT=3000\nNODE_ENV=development\nLABEL=authentication\nPRIVATE=false\nTOKEN=null\nBASE_URL=https://localhost:8080\n");
  writeFileSync(join(directory, ".env.local"), "DBPASSWORD='test credential'\nOPAQUE=G9m4K2q7\nLETTERS=PqRstUvWxY\nLOWER=qzvxpkmjwfrtnsbhgu\nREPEATED=aaaaaaaa1\n");
  expect(dotenvValues(directory).sort()).toEqual(["G9m4K2q7", "PqRstUvWxY", "qzvxpkmjwfrtnsbhgu", "test credential"]);
});

test("failover preserves order, redacts before send, deletes all children and enforces cooldown", async () => {
  const database = "postgres://test:fixture-pass@localhost/db";
  writeFileSync(join(directory, ".env"), `KEY=opaque-dotenv-value\nDEBUG=true\nDATABASE_URL=${database}\nPUBLIC_URL=https://localhost:8080\n`);
  const { service, createOrder, sent, deleted, live, clock, limits } = fake({
    "primary/one": "429", "fallback/org/two": "500", "last/three": "success",
  });
  const context = `const enabled = true; // true by default\nLogs show ${database} and https://localhost:8080`;
  expect(await service.run("parent", { ...request, context }, signal())).toContain("last/three");
  expect(createOrder).toEqual(["primary/one", "fallback/org/two", "last/three"]);
  expect(deleted).toHaveLength(3);
  expect(live.size).toBe(0);
  expect(sent).toHaveLength(3);
  expect(limits).toEqual([4_096, 4_096, 4_096]);
  for (const payload of sent) {
    expect(payload).toContain("Original task");
    expect(payload).toContain("const enabled = true; // true by default");
    expect(payload).toContain("https://localhost:8080");
    expect(payload).not.toContain(database);
    expect(payload).toContain("[redacted]");
    expect(payload).not.toMatch(/opaque-dotenv-value|fake\.test\.token|ghp_123456789012/);
  }
  expect(service.status("parent")).toContain("1/2 calls");
  expect(service.status("parent")).toContain("$0.060000");
  await expect(service.run("parent", request, signal())).rejects.toThrow("cooldown");
  clock.now += 5_000;
  expect(await service.run("parent", request, signal())).toContain("last/three");
  service.cleanup("parent");
  expect(service.status("parent")).toContain("0/2 calls");
});

function prepareReview() {
  execFileSync("git", ["init", "-b", "main"], { cwd: directory, stdio: "pipe" });
  writeFileSync(join(directory, "change.ts"), "export const value = 1;\n");
  return {
    kind: "review" as const, review: { scope: "working-tree" as const }, projectDirectory: directory,
    authorize: async () => {},
  };
}

test("an invalid paid review fails over, charges both attempts and counts one review", async () => {
  const { service, createOrder, deleted, limits } = fake({ "primary/one": "invalid-review", "backup/two": "valid-review" });
  const result = await service.run("parent", prepareReview(), signal());
  expect(result).toContain("Advisor: backup/two");
  expect(result).toContain("Verdict: approve");
  expect(createOrder).toEqual(["primary/one", "backup/two"]);
  expect(limits).toEqual([8_192, 8_192]);
  expect(deleted).toHaveLength(2);
  expect(service.status("parent")).toContain("1/2 calls · 1/10 reviews");
  expect(service.status("parent")).toContain("$0.040000");
});

test("a review returned after its deadline is charged but cannot stop failover", async () => {
  const { service, createOrder } = fake({ "primary/one": "valid-review", "backup/two": "valid-review" },
    undefined, { timeoutSeconds: 1 }, {
      afterSignalCheck: async (model, attempt) => {
        if (model === "one") await new Promise<void>((resolve) => attempt.addEventListener("abort", () => resolve(), { once: true }));
      },
    });
  await expect(service.run("parent", prepareReview(), signal())).resolves.toContain("Advisor: backup/two");
  expect(createOrder).toEqual(["primary/one", "backup/two"]);
  expect(service.status("parent")).toContain("1/2 calls · 1/10 reviews");
  expect(service.status("parent")).toContain("$0.040000");
});

test("exhausted output has actionable guidance and its spend can stop failover without counting a review", async () => {
  const { service, createOrder, deleted, limits } = fake({ "primary/one": "truncated", "backup/two": "valid-review" },
    undefined, { maxOutputTokens: 128, maxCostPerSession: 0.02 });
  const review = prepareReview();
  await expect(service.run("parent", review, signal())).rejects.toThrow("output appears truncated; raise maxOutputTokens");
  expect(createOrder).toEqual(["primary/one"]);
  expect(limits).toEqual([128]);
  expect(deleted).toHaveLength(1);
  expect(service.status("parent")).toContain("0/2 calls · 0/10 reviews");
  expect(service.status("parent")).toContain("$0.020000 / $0.02");
});

test("an advice reply at the output cap reports likely truncation instead of returning partial text", async () => {
  const { service, limits } = fake({ "primary/one": "success" }, undefined, { maxOutputTokens: 8 });
  await expect(service.run("parent", request, signal())).rejects.toThrow("output appears truncated; raise maxOutputTokens");
  expect(limits).toEqual([8]);
  expect(service.status("parent")).toContain("0/2 calls");
});

test("terminal errors refund call quota but start cooldown after dispatch", async () => {
  const outcomes = { "primary/one": "400", "secondary/two": "success" } as const;
  const { service, createOrder, deleted, live, clock } = fake({ ...outcomes });
  for (let index = 0; index < 3; index++) {
    await expect(service.run("parent", request, signal())).rejects.toThrow("could not complete");
    await expect(service.run("parent", request, signal())).rejects.toThrow("cooldown");
    clock.now += 5_000;
  }
  expect(createOrder).toEqual(Array(3).fill("primary/one"));
  expect(deleted).toHaveLength(3);
  expect(live.size).toBe(0);
  expect(service.status("parent")).toContain("0/2 calls");
});

test("abort stops failover and deletes the child", async () => {
  const { service, control, live, deleted, createOrder } = fake({ "primary/one": "cancel", "secondary/two": "success" });
  await expect(service.run("parent", request, control.signal)).rejects.toThrow("aborted");
  expect(deleted).toHaveLength(1);
  expect(live.size).toBe(0);
  expect(createOrder).toEqual(["primary/one"]);
  expect(service.status("parent")).toContain("0/2 calls");
});

test("a transient create error can fail over even if no child was persisted", async () => {
  const { service, createOrder, deleted, live } = fake({ "primary/one": "create-503", "secondary/two": "success" });
  expect(await service.run("parent", request, signal())).toContain("secondary/two");
  expect(createOrder).toEqual(["primary/one", "secondary/two"]);
  expect(deleted).toHaveLength(1);
  expect(live.size).toBe(0);
  expect(service.children.size).toBe(0);
});

test("an unavailable primary model falls back in order", async () => {
  const { service, createOrder, deleted } = fake({ "missing/one": "missing-model", "backup/two": "success" });
  expect(await service.run("parent", request, signal())).toContain("backup/two");
  expect(createOrder).toEqual(["missing/one", "backup/two"]);
  expect(deleted).toHaveLength(2);
});

test("a malformed middle model cannot stop a later fallback", async () => {
  const { service, createOrder } = fake({ "primary/one": "429", typo: "success", "backup/two": "success" });
  await expect(service.run("parent", request, signal())).resolves.toContain("backup/two");
  expect(createOrder).toEqual(["primary/one", "backup/two"]);
});

test("a stalled child deletion releases the slot and keeps the child guarded", async () => {
  const stalled = Promise.withResolvers<void>();
  let removals = 0;
  const { service, clock, live } = fake({ "primary/one": "success" },
    async () => { if (removals++ === 0) await stalled.promise; }, {}, { cleanupTimeout: 25 });
  try {
    await expect(service.run("parent", request, signal())).rejects.toThrow("Could not delete");
    expect(service.status("parent")).not.toContain("in progress");
    expect(service.status("parent")).toContain("$0.020000");
    const childID = [...live.keys()][0]!;
    await expect(service.run(childID, request, signal())).rejects.toThrow(guardMessage);
    clock.now += 5_000;
    await expect(service.run("parent", request, signal())).resolves.toContain("primary/one");
  } finally {
    stalled.resolve();
  }
});

test("unload cancels a consultation waiting on the parent lookup", async () => {
  const waiting = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const { service, createOrder } = fake({ "primary/one": "success" }, undefined, {}, {
    beforeGet: async () => { started.resolve(); await waiting.promise; },
  });
  const work = service.run("parent", request, signal());
  await started.promise;
  service.dispose();
  waiting.resolve();
  await expect(work).rejects.toThrow("aborted");
  expect(createOrder).toEqual([]);
});

test("session cleanup keeps the advisor slot until the interrupted run settles", async () => {
  let removing!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { removing = resolve; });
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const { service, createOrder } = fake({ "primary/one": "success" }, async () => {
    removing();
    await wait;
  });
  const first = service.run("parent", request, signal());
  await entered;
  service.cleanup("parent");
  try {
    await expect(service.run("parent", request, signal())).rejects.toThrow("already in progress");
    expect(createOrder).toHaveLength(1);
  } finally {
    release();
    await expect(first).rejects.toThrow("aborted");
  }
  expect(service.status("parent")).toContain("0/2 calls");
  await expect(service.run("parent", request, signal())).resolves.toContain("primary/one");
});

test("child metadata still blocks recursion without an in-memory guard", async () => {
  const { service, live } = fake({ "primary/one": "success" });
  live.set("orphan", { model: { providerID: "primary", id: "one" }, metadata: { "opencode-counsel.child": true } });
  await expect(service.run("orphan", request, signal())).rejects.toThrow(guardMessage);
});

test("side-file changes and command overrides apply immediately", () => {
  mkdirSync(join(directory, ".opencode"));
  const path = join(directory, ".opencode", "counsel.json");
  const config = settings(directory, { cooldownSeconds: 1 });
  writeFileSync(path, JSON.stringify({ advisorModels: ["live/one", "live/two"], cooldownSeconds: 8 }));
  expect(config.read().config).toMatchObject({ advisorModels: ["live/one", "live/two"], cooldownSeconds: 1 });
  expect(config.command("live/two").config.advisorModels).toEqual(["live/two", "live/one"]);
  expect(config.command("off").config.disabled).toBe(true);
  writeFileSync(path, JSON.stringify({ advisorModels: "live/new" }));
  expect(config.command("on").config).toMatchObject({ advisorModels: ["live/two", "live/new"], disabled: false });
});

test("broken side files cannot silently relax existing privacy settings or enable billing", () => {
  mkdirSync(join(directory, ".opencode"));
  const path = join(directory, ".opencode", "counsel.json");
  writeFileSync(path, "{");
  const config = settings(directory, {});
  expect(config.command("on").config.disabled).toBe(true);
  writeFileSync(path, JSON.stringify({ disabled: true, ignoreGlobs: ["private/**"] }));
  const protectedSettings = settings(directory, {});
  expect(protectedSettings.read().config.disabled).toBe(true);
  writeFileSync(path, "{");
  expect(protectedSettings.read().config).toMatchObject({ disabled: true, ignoreGlobs: ["private/**"] });
  writeFileSync(path, JSON.stringify({ ignoreGlobs: false }));
  expect(protectedSettings.read().warnings.join("\n")).toContain("last valid settings");
  expect(protectedSettings.read().config.ignoreGlobs).toEqual(["private/**"]);
});

test("rejected plugin options block consultation even after an on command", async () => {
  const opts = { ignoreGlobs: false, redactPatterns: ["["], maxCostPerSession: "1" };
  const config = settings(directory, opts);
  expect(config.command("on").config.disabled).toBe(true);
  expect(config.read().warnings.join("\n")).toContain("rejected maxCostPerSession");
  const { service, createOrder } = fake({ "primary/one": "success" }, undefined, opts);
  await expect(service.run("parent", request, signal())).rejects.toThrow("blocked");
  expect(createOrder).toEqual([]);
});

test("path-bearing search and shell results omit ignored files", () => {
  const messages = [{
    id: "msg_search", type: "assistant", time: { created: 0 }, agent: "build", model: { providerID: "test", id: "test" },
    content: [{
      type: "tool", id: "tool_search", name: "grep", time: { created: 0 },
      state: {
        status: "completed", input: { pattern: "contract" },
        content: [{ type: "text", text: "private/customer info.txt:1:confidential content" }],
      },
    }],
  }, {
    id: "msg_shell", type: "shell", time: { created: 0 }, shellID: "shell_list", command: "find src", status: "exited",
    output: { output: "src/public.ts", size: 13, cursor: 13, truncated: false },
  }] satisfies SessionMessageInfo[];
  const packed = transcript([...messages, {
    id: "msg_private", type: "shell", time: { created: 0 }, shellID: "shell_private",
    command: "cat private/./customer.txt", status: "exited",
    output: { output: "confidential shell output", size: 25, cursor: 25, truncated: false },
  }], ignorePaths(["private/customer info.txt", "private/customer.txt"]));
  expect(packed).toHaveLength(1);
  expect(packed[0]?.text).toContain("src/public.ts");
});

test("quoted ignored paths and escaped dotenv secrets never enter the advisor payload", async () => {
  const secret = 'fixture"with-quote';
  writeFileSync(join(directory, ".env"), `PASSWORD='${secret}'\n`);
  const shell = (command: string, output: string): SessionMessageInfo => ({
    id: "msg_shell", type: "shell", time: { created: 0 }, shellID: "shell_list", command, status: "exited",
    output: { output, size: output.length, cursor: output.length, truncated: false },
  });
  const messages: SessionMessageInfo[] = [
    shell('cat "private/customer info.txt"', "private shell output"),
    { id: "msg_tool", type: "assistant", time: { created: 0 }, agent: "build", model: { providerID: "test", id: "test" },
      content: [
        { type: "tool", id: "tool_hidden", name: "shell", time: { created: 0 }, state: {
          status: "completed", input: { command: "cat 'private/customer info.txt'" },
          content: [{ type: "text", text: "private tool output" }],
        } },
        { type: "tool", id: "tool_public", name: "shell", time: { created: 0 }, state: {
          status: "completed", input: { command: `echo ${secret}` },
          content: [{ type: "text", text: "public tool output" }],
        } },
      ],
    },
  ];
  const { service, sent } = fake({ "primary/one": "success" }, undefined, {
    ignoreGlobs: ["private/customer info.txt"],
  }, { messages });
  await service.run("parent", request, signal());
  expect(sent[0]).toContain("public tool output");
  expect(sent[0]).toContain("echo [redacted]");
  expect(sent[0]).not.toMatch(/with-quote|private shell output|private tool output/);
});

test("denying the Git permission stops before spawning Git or creating an advisor", async () => {
  const { service, createOrder } = fake({ "primary/one": "success" });
  const denied = new Error("Test policy denied Git");
  const calls: string[] = [];
  const review = service.run("parent", {
    kind: "review", review: { scope: "working-tree" }, projectDirectory: directory,
    authorize: async (action, resources) => { calls.push(`${action}:${resources.join(",")}`); throw denied; },
  }, signal());
  await expect(review).rejects.toBeInstanceOf(ReviewPermissionError);
  expect(calls).toEqual(["shell:git rev-parse --show-toplevel"]);
  expect(createOrder).toEqual([]);
  expect(service.status("parent")).toContain("0/2 calls");
});

test("real Git review scopes collect changes and exclude ignored, binary and lock file bodies", async () => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, stdio: "pipe" });
  git("init", "-b", "main");
  writeFileSync(join(directory, "main.ts"), "export const number = 1;\n");
  writeFileSync(join(directory, "untouched.txt"), "same content\n");
  git("add", ".");
  git("-c", "user.name=Counsel Test", "-c", "user.email=counsel@example.test", "commit", "-m", "initial");
  const touched = Date.now() / 1_000 + 2;
  utimesSync(join(directory, "untouched.txt"), touched, touched);
  git("switch", "-c", "topic");
  writeFileSync(join(directory, "main.ts"), "export const number = 2;\n");
  git("add", "main.ts");
  git("-c", "user.name=Counsel Test", "-c", "user.email=counsel@example.test", "commit", "-m", "topic");
  writeFileSync(join(directory, "main.ts"), "export const number = 3;\n");
  git("add", "main.ts");
  writeFileSync(join(directory, "main.ts"), "export const number = 4;\n");
  writeFileSync(join(directory, "untracked [test].ts"), "export const newFile = true;\n");
  writeFileSync(join(directory, "binary"), Buffer.from([0, 4, 1]));
  writeFileSync(join(directory, ".env"), "PRIVATE=ignored-secret\n");
  writeFileSync(join(directory, "package-lock.json"), "lock content\n");
  const { config } = resolveConfig([]);
  const allow = async () => {};
  const diff = (input: Parameters<typeof collectDiff>[2]) => collectDiff(directory, directory, input, config, (text) => text, signal(), allow);
  const working = await diff({ scope: "working-tree" });
  expect(working).toContain("+export const number = 4;");
  expect(working).toContain("+export const newFile");
  expect(working).not.toMatch(/PRIVATE|ignored-secret|binary|package-lock|untouched\.txt/);
  expect(await diff({ scope: "staged" })).toContain("+export const number = 3;");
  expect(await diff({ scope: "branch", base: "main" })).toContain("+export const number = 2;");
  const files = await diff({ scope: "files", files: ["untracked [test].ts"] });
  expect(files).toContain("+export const newFile");
  expect(files).not.toContain("number =");

  git("rm", "--force", "main.ts");
  writeFileSync(join(directory, "main.ts"), "export const recreated = 5;\n");
  const recreated = await diff({ scope: "files", files: ["main.ts"] });
  expect(recreated).toContain("-export const number = 2;");
  expect(recreated).toContain("+export const recreated = 5;");
  writeFileSync(join(directory, "main.ts"), "export const number = 2;\n");
  await expect(diff({ scope: "files", files: ["main.ts"] })).resolves.toBe("");
  writeFileSync(join(directory, ".git", "info", "exclude"), "main.ts\n");
  writeFileSync(join(directory, "main.ts"), "export const localOnly = 6;\n");
  const ignoredReplacement = await diff({ scope: "files", files: ["main.ts"] });
  expect(ignoredReplacement).toContain("-export const number = 2;");
  expect(ignoredReplacement).not.toContain("localOnly");

  const deniedRead = await collectDiff(directory, directory, { scope: "files", files: ["main.ts"] }, config,
    (text) => text, signal(), async (action, paths) => {
      if (action === "read") {
        expect(paths).toEqual([join(directory, "main.ts")]);
        throw new Error("Test policy denied reading the file");
      }
    }).catch((error: unknown) => error);
  expect(deniedRead).toBeInstanceOf(ReviewPermissionError);
});

test("working-tree discovery skips clean files and keeps staged changes and same-size edits", async () => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, stdio: "pipe" });
  git("init", "-b", "main");
  const old = Date.now() / 1_000 - 60;
  for (let index = 0; index < 101; index++) {
    const file = join(directory, `file-${index}.txt`);
    writeFileSync(file, "base\n");
    utimesSync(file, old, old);
  }
  git("add", ".");
  git("-c", "user.name=Counsel Test", "-c", "user.email=counsel@example.test", "commit", "-m", "base");
  const reads: string[] = [];
  const diff = () => collectDiff(directory, directory, { scope: "working-tree" }, resolveConfig([]).config, String,
    signal(), async (action, resources) => { if (action === "read") reads.push(...resources); });
  await expect(diff()).resolves.toBe("");
  expect(reads).toEqual([]);
  writeFileSync(join(directory, "file-1.txt"), "next\n");
  git("add", "file-1.txt");
  writeFileSync(join(directory, "file-50.txt"), "diff\n");
  const result = await diff();
  expect(result).toContain("+next");
  expect(result).toContain("+diff");
  expect(reads.sort()).toEqual([join(directory, "file-1.txt"), join(directory, "file-50.txt")].sort());
});

test("working-tree review checks read permission before Git sends a file to its clean filter", async () => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, stdio: "pipe" });
  git("init");
  git("config", "filter.normalize.clean", "cat");
  writeFileSync(join(directory, ".gitattributes"), "*.txt filter=normalize\n");
  writeFileSync(join(directory, "sample.txt"), "before\n");
  git("add", ".");
  git("-c", "user.name=Counsel Test", "-c", "user.email=counsel@example.test", "commit", "-m", "base");
  writeFileSync(join(directory, "sample.txt"), "after, with a longer line\n");
  const trace = join(directory, ".git", "counsel-trace").replaceAll("\\", "/");
  const previous = process.env.GIT_TRACE;
  process.env.GIT_TRACE = trace;
  const ranFilter = () => existsSync(trace) && /run_command: cat\b/.test(readFileSync(trace, "utf8"));
  const diff = (allow: boolean) => collectDiff(directory, directory, { scope: "working-tree" },
    resolveConfig([]).config, String, signal(), async (action) => {
      if (action !== "read") return;
      expect(ranFilter()).toBe(false);
      if (!allow) throw new Error("Read denied");
    });
  try {
    await expect(diff(false)).rejects.toBeInstanceOf(ReviewPermissionError);
    expect(ranFilter()).toBe(false);
    await expect(diff(true)).resolves.toContain("+after, with a longer line");
    expect(ranFilter()).toBe(true);
  } finally {
    if (previous === undefined) delete process.env.GIT_TRACE;
    else process.env.GIT_TRACE = previous;
  }
});

test("review preparation times out while a permission prompt is unanswered", async () => {
  execFileSync("git", ["init"], { cwd: directory, stdio: "pipe" });
  let approve!: () => void;
  const waiting = new Promise<void>((resolve) => { approve = resolve; });
  const requests: string[] = [];
  const result = collectDiff(directory, directory, { scope: "staged" }, resolveConfig([]).config, String,
    AbortSignal.timeout(30), async (action) => { requests.push(action); await waiting; });
  try {
    await expect(result).rejects.toHaveProperty("name", "TimeoutError");
  } finally {
    approve();
  }
  await Bun.sleep(25);
  expect(requests).toEqual(["shell"]);
});

test("working-tree review uses the final contents before the first commit", async () => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, stdio: "pipe" });
  git("init");
  writeFileSync(join(directory, "removed.txt"), "staged and then removed\n");
  writeFileSync(join(directory, "updated.txt"), "staged draft\n");
  git("add", ".");
  unlinkSync(join(directory, "removed.txt"));
  writeFileSync(join(directory, "updated.txt"), "updated draft in the working tree\n");
  const diff = (scope: "staged" | "working-tree" | "files") => collectDiff(directory, directory,
    scope === "files" ? { scope, files: ["removed.txt"] } : { scope },
    resolveConfig([]).config, String, signal(), async () => {});
  const working = await diff("working-tree");
  expect(working).toContain("+updated draft in the working tree");
  expect(working).not.toMatch(/staged draft|removed.txt/);
  await expect(diff("files")).resolves.toBe("");
  await expect(diff("staged")).resolves.toContain("+staged and then removed");
});

test("staged review batches tracked patches regardless of spaces in filenames", async () => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, stdio: "pipe" });
  git("init", "-b", "main");
  for (let index = 0; index < 51; index++) writeFileSync(join(directory, `file ${index}.txt`), `content ${index}\n`);
  git("add", ".");
  const commands: string[] = [];
  const diff = await collectDiff(directory, directory, { scope: "staged" }, resolveConfig([]).config,
    (text) => text, signal(), async (action, resources) => {
      if (action === "shell") commands.push(...resources);
    });
  expect(diff).toContain("+content 0");
  expect(diff).toContain("+content 50");
  expect(commands.filter((command) => command.includes("--patch"))).toHaveLength(2);
});
