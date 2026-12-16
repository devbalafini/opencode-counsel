import { afterEach, beforeEach, expect, test } from "bun:test";
import type { SessionMessageInfo } from "@opencode/client";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advisor, guardMessage } from "../src/adapter-v2/advisor";
import { collectDiff } from "../src/adapter-v2/git";
import { settings } from "../src/adapter-v2/settings";
import { resolveConfig } from "../src/core/config";

let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "opencode-counsel-test-")); });
afterEach(() => { rmSync(directory, { recursive: true, force: true }); });

const signal = () => new AbortController().signal;
const request = { kind: "design" as const, question: "Use opaque-dotenv-value and Bearer fake.test.token?" };

function fake(outcomes: Record<string, "success" | "429" | "500" | "400" | "cancel" | "create-503">) {
  const createOrder: string[] = [];
  const deleted: string[] = [];
  const sent: string[] = [];
  const live = new Map<string, { model: { providerID: string; id: string }; metadata?: Record<string, unknown> }>();
  const clock = { now: 10_000 };
  const control = new AbortController();
  const counters = settings(directory, { advisorModels: Object.keys(outcomes), maxCallsPerSession: 2 });
  const service = advisor({
    async get({ sessionID }) { return { location: { directory }, metadata: live.get(sessionID)?.metadata }; },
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
    async prompt({ sessionID, text }) {
      expect(text).toBe("Counsel consultation");
      const captured = service.children.get(sessionID);
      if (!captured) throw new Error("Child guard missing");
      await expect(service.run(sessionID, request, signal())).rejects.toThrow(guardMessage);
      captured.dispatched = true;
      sent.push(captured.text);
      const model = live.get(sessionID)?.model;
      if (model && outcomes[`${model.providerID}/${model.id}`] === "cancel") control.abort();
    },
    async wait(_, options) { options.signal.throwIfAborted(); },
    async context({ sessionID }): Promise<SessionMessageInfo[]> {
      if (sessionID === "parent") return [
        { id: "msg_start", type: "user", time: { created: 0 }, text: "Original task with ghp_123456789012" },
      ];
      const model = live.get(sessionID)?.model;
      if (!model) return [];
      const outcome = outcomes[`${model.providerID}/${model.id}`];
      return [{
        id: "msg_reply", type: "assistant", time: { created: 1 }, agent: "build", model,
        content: [{ type: "text", text: "Check the contract first." }],
        cost: 0.02, tokens: { input: 20, output: 8, reasoning: 0, cache: { read: 0, write: 0 } },
        error: outcome && /^\d+$/.test(outcome) ? { type: "api", status: Number(outcome), message: "upstream" } : undefined,
      }];
    },
    async remove({ sessionID }) {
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

test("terminal errors refund quota without failover and remove the child", async () => {
  const outcomes = { "primary/one": "400", "secondary/two": "success" } as const;
  const { service, createOrder, deleted, live } = fake({ ...outcomes });
  for (let index = 0; index < 3; index++) {
    await expect(service.run("parent", request, signal())).rejects.toThrow("could not complete");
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

test("real Git review scopes collect changes and exclude ignored, binary and lock file bodies", async () => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, stdio: "pipe" });
  git("init", "-b", "main");
  writeFileSync(join(directory, "main.ts"), "export const number = 1;\n");
  git("add", "main.ts");
  git("-c", "user.name=Counsel Test", "-c", "user.email=counsel@example.test", "commit", "-m", "initial");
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
  const diff = (input: Parameters<typeof collectDiff>[1]) => collectDiff(directory, input, config, String, signal());
  const working = await diff({ scope: "working-tree" });
  expect(working).toContain("+export const number = 4;");
  expect(working).toContain("+export const newFile");
  expect(working).not.toMatch(/PRIVATE|ignored-secret|binary|package-lock/);
  expect(await diff({ scope: "staged" })).toContain("+export const number = 3;");
  expect(await diff({ scope: "branch", base: "main" })).toContain("+export const number = 2;");
  const files = await diff({ scope: "files", files: ["untracked [test].ts"] });
  expect(files).toContain("+export const newFile");
  expect(files).not.toContain("number =");
});
