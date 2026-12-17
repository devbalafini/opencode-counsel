import { afterEach, beforeEach, expect, test } from "bun:test";
import type { SessionMessageInfo } from "@opencode/client";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advisor, guardMessage } from "../src/adapter-v2/advisor";
import { collectDiff, ReviewPermissionError } from "../src/adapter-v2/git";
import { settings } from "../src/adapter-v2/settings";
import { resolveConfig } from "../src/core/config";
import { ignorePaths } from "../src/core/privacy";
import { transcript } from "../src/adapter-v2/transcript";

let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "opencode-counsel-test-")); });
afterEach(() => { rmSync(directory, { recursive: true, force: true }); });

const signal = () => new AbortController().signal;
const request = { kind: "design" as const, question: "Use opaque-dotenv-value and Bearer fake.test.token?" };

function fake(outcomes: Record<string, "success" | "429" | "500" | "400" | "cancel" | "create-503" | "missing-model">,
  beforeRemove?: () => Promise<void>) {
  const createOrder: string[] = [];
  const deleted: string[] = [];
  const sent: string[] = [];
  const live = new Map<string, { model: { providerID: string; id: string }; metadata?: Record<string, unknown> }>();
  const clock = { now: 10_000 };
  const control = new AbortController();
  const counters = settings(directory, { advisorModels: Object.keys(outcomes), maxCallsPerSession: 2 });
  const service = advisor({
    async get({ sessionID }) {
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
      const model = live.get(sessionID)?.model;
      const outcome = model && outcomes[`${model.providerID}/${model.id}`];
      if (outcome === "cancel") control.abort();
      options.signal.throwIfAborted();
      if (outcome === "missing-model") throw { _tag: "SessionRunnerModel.ModelUnavailableError" };
      if (outcome && /^\d+$/.test(outcome)) throw { status: Number(outcome), message: "upstream" };
      return {
        text: "Check the contract first.", cost: 0.02,
        tokens: { input: 20, output: 8, reasoning: 0, cache: { read: 0, write: 0 } },
      };
    },
    async context({ sessionID }): Promise<SessionMessageInfo[]> {
      if (sessionID === "parent") return [
        { id: "msg_start", type: "user", time: { created: 0 }, text: "Original task with ghp_123456789012" },
      ];
      throw new Error("Transient advisor responses should not enter child history");
    },
    async remove({ sessionID }) {
      await beforeRemove?.();
      if (!live.delete(sessionID)) throw { _tag: "Session.NotFoundError" };
      deleted.push(sessionID);
    },
  }, counters, () => clock.now);
  return { service, createOrder, sent, deleted, live, clock, control };
}

test("failover preserves order, redacts before send, deletes all children and enforces cooldown", async () => {
  writeFileSync(join(directory, ".env"), "KEY=opaque-dotenv-value\n");
  const { service, createOrder, sent, deleted, live, clock } = fake({
    "primary/one": "429", "fallback/org/two": "500", "last/three": "success",
  });
  expect(await service.run("parent", request, signal())).toContain("last/three");
  expect(createOrder).toEqual(["primary/one", "fallback/org/two", "last/three"]);
  expect(deleted).toHaveLength(3);
  expect(live.size).toBe(0);
  expect(sent).toHaveLength(3);
  for (const payload of sent) {
    expect(payload).toContain("Original task");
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

  const deniedRead = await collectDiff(directory, directory, { scope: "files", files: ["main.ts"] }, config,
    (text) => text, signal(), async (action, paths) => {
      if (action === "read") {
        expect(paths).toEqual([join(directory, "main.ts")]);
        throw new Error("Test policy denied reading the file");
      }
    }).catch((error: unknown) => error);
  expect(deniedRead).toBeInstanceOf(ReviewPermissionError);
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
  const diff = (allow: boolean) => collectDiff(directory, directory, { scope: "files", files: ["sample.txt"] },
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
