import { Plugin } from "@opencode/plugin";
import { Tool } from "@opencode/schema/tool";
import { z } from "zod";
import { adviceKinds, nudge, reminder } from "../core/prompts";
import { detectLoop, emptyLoop, type Loop } from "../core/stuck";
import { advisor } from "./advisor";
import { reviewInput } from "./git";
import { counselRpc } from "./rpc";
import { settings } from "./settings";

const askInput = z.strictObject({
  question: z.string().trim().min(1).max(8_000),
  context: z.string().max(12_000).optional(),
  kind: z.enum(adviceKinds).optional(),
});

export default Plugin.define({
  id: "opencode-counsel",
  async setup(ctx) {
    const config = settings(ctx.location.directory, ctx.options);
    config.read();
    const counsel = advisor(ctx.session, config);
    const loops = new Map<string, Loop>();
    const lifecycle = new AbortController();
    const ownTools = new Set(["ask_advisor", "advisor_review", "advisor_status"]);

    await ctx.session.hook("context", (event) => {
      const child = counsel.children.get(event.sessionID);
      if (child) {
        event.tools = {};
        event.system = [{ type: "text", text: child.system }];
        event.messages = [{ role: "user", content: [{ type: "text", text: child.text }] }];
        event.options.maxTokens = 4_096;
        child.dispatched = true;
      } else {
        const { config: active } = config.read();
        if (active.injectReminder && !active.disabled) event.system.push({ type: "text", text: reminder });
      }
    });
    await ctx.session.hook("retry", (event) => {
      if (counsel.children.has(event.sessionID)) event.decision = { retry: false };
    });
    await ctx.session.hook("title", (event) => {
      if (counsel.children.has(event.sessionID)) event.result = "advisor";
    });
    await ctx.session.hook("compaction", (event) => {
      if (counsel.children.has(event.sessionID)) event.result = { summary: "Counsel consultation" };
    });
    await ctx.tool.hook("execute.before", (event) => {
      if (counsel.children.has(event.sessionID)) throw new Tool.Error({ message: "Advisor sessions cannot execute tools." });
    });
    await ctx.tool.hook("execute.after", (event) => {
      if (ownTools.has(event.tool) || counsel.children.has(event.sessionID)) return;
      const { disabled, stuckNudge } = config.read().config;
      if (disabled || !stuckNudge.enabled) {
        loops.delete(event.sessionID);
        return;
      }
      const input = typeof event.input === "object" && event.input !== null
        ? event.input as Record<string, unknown> : {};
      const edit = /(?:^|_)(?:edit|write|patch|replace)(?:$|_)/.test(event.tool);
      const path = [input.filePath, input.file_path, input.path,
        typeof input.patchText === "string" ? /^\*\*\* (?:Update|Add|Delete) File: (.+)$/m.exec(input.patchText)?.[1] : undefined]
        .find((value): value is string => typeof value === "string");
      const content = event.status === "completed" ? event.result.content : undefined;
      const output = typeof content === "string" ? content
        : content?.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n") ?? "";
      const structured = event.status === "completed" ? event.result.output : undefined;
      const exit = structured && typeof structured === "object" && "exitCode" in structured ? structured.exitCode
        : event.status === "completed" ? (event.result.metadata?.exitCode ?? event.result.metadata?.exit) : undefined;
      const command = typeof input.command === "string" ? input.command : undefined;
      const failed = typeof exit === "number" ? exit !== 0
        : !!command && /(?:exit(?:ed)?(?: with)?(?: code| status)?[: (]+\s*[1-9]\d*|\bFAIL\b|\btests? failed\b|error TS\d+)/m.test(output);
      const error = event.status === "error" ? event.error.message : failed ? output || `exit ${exit}` : undefined;
      const step = { tool: event.tool, edit: edit && !error, path: path?.replaceAll("\\", "/"),
        command: command?.slice(0, 2_000), error: error?.slice(-2_000),
        verified: !!command && !error && /\b(test|build|check|lint|typecheck|pytest|vitest|tsc)\b/.test(command) };
      const next = detectLoop(loops.get(event.sessionID) ?? emptyLoop, step, stuckNudge.repeatedFailures);
      loops.set(event.sessionID, next.state);
      if (!next.nudge) return;
      if (event.status === "completed") {
        event.result = { ...event.result, content: typeof content === "string" ? `${content}\n\n${nudge}`
          : [...(content ?? []), { type: "text", text: nudge }] };
      } else {
        // The V2 Promise adapter copies the updated error back into the failed result.
        Object.assign(event, { error: new Tool.Error({
          message: `${event.error.message}\n\n${nudge}`, error: event.error.error, metadata: event.error.metadata,
        }) });
      }
    });

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "ask_advisor",
        description: `${reminder} Ask a concrete question and include relevant constraints or attempts. The separate advisor provides advice only.`,
        input: askInput,
        execute: async ({ question, context, kind }, tool) => {
          try {
            return { content: await counsel.run(tool.sessionID, { kind: kind ?? "stuck", question, context }, tool.signal) };
          } catch (error) {
            return { content: tool.signal.aborted ? "Advisor call cancelled." : `Counsel: ${error instanceof Error ? error.message : "Advisor request failed."}` };
          }
        },
      });
      editor.add({
        name: "advisor_review",
        description: "Get an independent review of Git changes before finishing substantial code work. Choose working-tree, staged, branch (with optional base), or files (literal repository-relative paths). The plugin collects the diff. Fix blockers and majors, then re-review at most once.",
        input: reviewInput,
        execute: async (review, tool) => {
          try {
            return { content: await counsel.run(tool.sessionID, { kind: "review", review }, tool.signal) };
          } catch (error) {
            return { content: tool.signal.aborted ? "Advisor review cancelled." : `Counsel: ${error instanceof Error ? error.message : "Advisor review failed."}` };
          }
        },
      });
      editor.add({
        name: "advisor_status",
        description: "Show configured advisor models, quota, usage, and config sources for this session. Read-only; no advisor inference.",
        input: z.strictObject({}),
        async execute(_, tool) {
          await counsel.parent(tool.sessionID, tool.signal);
          return { content: counsel.status(tool.sessionID) };
        },
      });
    });

    await ctx.command.transform((editor) => {
      editor.add({
        name: "advisor",
        description: "Show Counsel status or set the advisor model / on / off",
        async execute({ sessionID, prompt }) {
          let text: string;
          try { text = counsel.status(sessionID, config.command(prompt.text.trim())); }
          catch (error) { text = error instanceof Error ? error.message : "Counsel setting could not be applied."; }
          await ctx.session.synthetic({ sessionID, description: "Counsel status", text, resume: false });
        },
      });
      editor.add({
        name: "advisor-review",
        description: "Review Git changes with Counsel, fix findings, and summarize",
        async execute({ sessionID, prompt, delivery }) {
          await ctx.session.prompt({
            ...prompt, sessionID, delivery,
            text: `Call advisor_review on the working tree (or the scope requested below). Pass the requested review focus as the focus argument. Fix verified blockers and majors, re-review at most once if needed, and summarize what changed and what you tested.\n\n${prompt.text}`,
          });
        },
      });
    });
    await ctx.rpc.register(counselRpc, {
      async manage({ sessionID, argument }) {
        const loaded = config.command(argument?.trim() ?? "");
        return { text: counsel.status(sessionID, loaded), models: loaded.config.advisorModels };
      },
    });

    void (async () => {
      for await (const event of ctx.event.subscribe({ types: ["session.deleted", "session.archived", "session.moved"], signal: lifecycle.signal })) {
        counsel.cleanup(event.data.sessionID);
        loops.delete(event.data.sessionID);
      }
    })().catch((error) => {
      if (!lifecycle.signal.aborted) console.warn("opencode-counsel: session cleanup subscription stopped", error);
    });
    return () => {
      lifecycle.abort();
      counsel.dispose();
      loops.clear();
    };
  },
});
