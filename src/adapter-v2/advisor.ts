import type { Plugin } from "@opencode/plugin";
import type { SessionMessageInfo, TokenUsageInfo } from "@opencode/client";
import { Session } from "@opencode/schema/session";
import { parseModel } from "../core/config";
import { clip, packContext } from "../core/context";
import { ignorePaths, makeRedactor } from "../core/privacy";
import { formatReview, systemPrompt, type Kind } from "../core/prompts";
import { acquire, emptyUsage, settle, type Usage } from "../core/quota";
import { collectDiff, type ReviewInput } from "./git";
import { dotenvValues, type settings } from "./settings";
import { transcript } from "./transcript";

type Domain = Plugin.Context["session"];
type Client = {
  create(input: Parameters<Domain["create"]>[0], options: { signal: AbortSignal }): Promise<{ id: string }>;
  get(input: Parameters<Domain["get"]>[0], options: { signal: AbortSignal }): Promise<{
    metadata?: { [key: string]: unknown }; location: { directory: string };
  }>;
  prompt(input: Parameters<Domain["prompt"]>[0], options: { signal: AbortSignal }): Promise<unknown>;
  wait(input: Parameters<Domain["wait"]>[0], options: { signal: AbortSignal }): Promise<unknown>;
  context(input: Parameters<Domain["context"]>[0], options: { signal: AbortSignal }): Promise<readonly SessionMessageInfo[]>;
  remove(input: Parameters<Domain["remove"]>[0]): Promise<unknown>;
};
type Request = { kind: Exclude<Kind, "review">; question: string; context?: string }
  | { kind: "review"; review: ReviewInput };
const childMarker = "opencode-counsel.child";
export const guardMessage = "Counsel tools are unavailable in advisor sessions.";
const failureHelp = "Check `opencode models`, provider sign-in, and the configured advisorModels list.";

function failure(error: unknown) {
  const record = error && typeof error === "object"
    ? error as { message?: unknown; status?: number; statusCode?: number; type?: string; name?: string; cause?: unknown }
    : {};
  const status = record.status ?? record.statusCode;
  const text = [record.type, record.name, record.message, String(record.cause ?? "")].join(" ");
  if (status === 401 || status === 403 || /\b401\b|\b403\b|auth|credential|api key/i.test(text)) return "authentication";
  if (status === 429 || /\b429\b|rate.?limit|too many requests|overloaded/i.test(text)) return "rate limit";
  if (status === 408 || /timeout|timed out|\b408\b/i.test(text)) return "timeout";
  if ((status !== undefined && status >= 500 && status <= 599) || /\b5\d\d\b|server error|service unavailable/i.test(text)) return "provider unavailable";
  return undefined;
}

function charge(usage: Usage, cost?: number, tokens?: TokenUsageInfo): Usage {
  return {
    ...usage,
    measured: usage.measured || cost !== undefined || tokens !== undefined,
    cost: usage.cost + (cost ?? 0),
    input: usage.input + (tokens?.input ?? 0),
    output: usage.output + (tokens?.output ?? 0),
    reasoning: usage.reasoning + (tokens?.reasoning ?? 0),
    cacheRead: usage.cacheRead + (tokens?.cache.read ?? 0),
    cacheWrite: usage.cacheWrite + (tokens?.cache.write ?? 0),
  };
}

export function advisor(client: Client, configStore: ReturnType<typeof settings>, now = Date.now) {
  const sessions = new Map<string, { usage: Usage; abort: AbortController }>();
  const children = new Map<string, { system: string; text: string; dispatched: boolean }>();

  function cleanup(sessionID: string) {
    sessions.get(sessionID)?.abort.abort();
    sessions.delete(sessionID);
  }

  function status(sessionID?: string, loaded = configStore.read()): string {
    const { config, sources, warnings } = loaded;
    const usage = (sessionID && sessions.get(sessionID)?.usage) || emptyUsage;
    const usageText = usage.measured
      ? `$${usage.cost.toFixed(6)}${config.maxCostPerSession === undefined ? "" : ` / $${config.maxCostPerSession}`} · tokens: ${usage.input} input, ${usage.output} output, ${usage.reasoning} reasoning, ${usage.cacheRead} cache read, ${usage.cacheWrite} cache write`
      : `usage unavailable${config.maxCostPerSession === undefined ? "" : ` · $${config.maxCostPerSession} cost budget`}`;
    return [
      `Counsel ${config.disabled ? "off" : "on"} · models: ${config.advisorModels.join(" → ")}`,
      `${sessionID ? "Session" : "No session"}: ${usage.calls}/${config.maxCallsPerSession} calls · ${usage.reviews}/${config.maxReviewsPerSession} reviews${usage.pending ? " · in progress" : ""}`,
      usageText,
      `Config: ${[...new Set(sources.values())].join(", ") || "defaults"} (models: ${sources.get("advisorModels") ?? "defaults"})`,
      ...warnings.map((warning) => `Warning: ${warning}`),
    ].join("\n");
  }

  async function parent(sessionID: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (children.has(sessionID)) throw new Error(guardMessage);
    const info = await client.get({ sessionID }, { signal });
    if (info.metadata?.[childMarker] === true) throw new Error(guardMessage);
    return info;
  }

  async function run(sessionID: string, input: Request, toolSignal: AbortSignal): Promise<string> {
    const { config } = configStore.read();
    const info = await parent(sessionID, toolSignal);
    const state = sessions.get(sessionID) ?? { usage: emptyUsage, abort: new AbortController() };
    const isReview = input.kind === "review";
    state.usage = acquire(state.usage, config, isReview, now());
    sessions.set(sessionID, state);
    const signal = AbortSignal.any([toolSignal, state.abort.signal]);
    const directory = info.location.directory;
    let success = false;
    try {
      const redact = makeRedactor(config.redact, config.redactPatterns, config.redact ? dotenvValues(directory) : []);
      const preparation = AbortSignal.any([signal, AbortSignal.timeout(config.timeoutSeconds * 1_000)]);
      const context = packContext(transcript(
        await client.context({ sessionID }, { signal: preparation }),
        ignorePaths(config.ignoreGlobs, isReview),
      ), config.transcriptCharBudget, redact);
      const data = isReview
        ? { focus: redact(input.review.focus ?? ""), notes: redact(input.review.notes ?? ""),
          diff: await collectDiff(directory, input.review, config, redact, preparation) }
        : { question: redact(input.question), context: redact(input.context ?? "") };
      if ("diff" in data && !data.diff) throw new Error("No eligible Git changes in that scope. No advisor was called.");
      const text = JSON.stringify({ request: data, conversation: context });
      const system = systemPrompt(input.kind);
      const failures: string[] = [];
      for (const model of config.advisorModels) {
        signal.throwIfAborted();
        if (config.maxCostPerSession !== undefined && state.usage.cost >= config.maxCostPerSession) break;
        const ref = parseModel(model);
        const childID = Session.ID.create();
        const attempt = { system, text, dispatched: false };
        children.set(childID, attempt);
        const timeout = AbortSignal.timeout(config.timeoutSeconds * 1_000);
        const attemptSignal = AbortSignal.any([signal, timeout]);
        let started = false;
        let measured = false;
        let reply: string | undefined;
        try {
          const child = await client.create({
            id: childID, parentID: sessionID, title: "advisor", model: ref,
            location: { directory },
            metadata: { [childMarker]: true },
            permissions: [{ action: "*", resource: "*", effect: "deny" }],
          }, { signal: attemptSignal });
          if (child.id !== childID) {
            await client.remove({ sessionID: child.id });
            throw new Error("OpenCode did not honor the requested advisor session ID.");
          }
          // The context hook supplies the real payload after attachment and skill resolution.
          started = true;
          await client.prompt({ sessionID: childID, text: "Counsel consultation" }, { signal: attemptSignal });
          let waitFailure: unknown;
          try { await client.wait({ sessionID: childID }, { signal: attemptSignal }); }
          catch (error) { attemptSignal.throwIfAborted(); waitFailure = error; }
          const messages = await client.context({ sessionID: childID }, { signal: attemptSignal });
          const replies = messages.filter((message) => message.type === "assistant");
          for (const message of replies) state.usage = charge(state.usage, message.cost, message.tokens);
          measured = true;
          const last = replies.at(-1);
          if (last?.error) throw last.error;
          if (waitFailure) throw waitFailure;
          if (!attempt.dispatched || !last || last.content.some((part) => part.type === "tool")) {
            throw new Error("Advisor-only request could not be verified.");
          }
          const response = last.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n").trim();
          if (!response) throw new Error("Advisor returned no text.");
          const reasoning = config.showAdvisorThinking
            ? last.content.flatMap((part) => part.type === "reasoning" ? [part.text] : []).join("\n").trim()
            : "";
          reply = `**Advisor: ${redact(model)}**\n\n${isReview ? redact(formatReview(response)) : clip(redact(response), 8_000)}`
            + (reasoning ? `\n\n**Advisor reasoning:**\n${clip(redact(reasoning), 4_000)}` : "");
        } catch (error) {
          signal.throwIfAborted();
          const retry = timeout.aborted ? "timeout" : failure(error);
          if (!retry) {
            if (error instanceof Error && /^(Advisor |OpenCode did not)/.test(error.message)) throw error;
            throw new Error(`Advisor model ${redact(model)} could not complete the request. ${failureHelp}`);
          }
          failures.push(`${redact(model)}: ${retry}`);
        } finally {
          attempt.text = "Counsel consultation ended.";
          if (started && !measured) {
            try {
              const observed = await client.context({ sessionID: childID }, { signal: AbortSignal.timeout(2_000) });
              for (const message of observed) {
                if (message.type === "assistant") state.usage = charge(state.usage, message.cost, message.tokens);
              }
            } catch { /* Interrupted attempts may not have recorded usage. */ }
          }
          // An aborted create may have persisted the supplied ID before returning.
          try {
            await client.remove({ sessionID: childID });
            children.delete(childID);
          } catch (error) {
            const failure = error as { status?: number; _tag?: string; name?: string } | undefined;
            const missing = failure?.status === 404
              || /Session\.?NotFound/.test(failure?._tag ?? failure?.name ?? "");
            if (missing) children.delete(childID);
            else {
              console.warn(`opencode-counsel: could not delete guarded child ${childID}`);
              throw new Error("Could not delete the guarded advisor session. See the OpenCode server log.");
            }
          }
        }
        signal.throwIfAborted();
        if (reply) {
          success = true;
          return reply;
        }
      }
      throw new Error(`No advisor response (${failures.join("; ") || "cost budget exhausted"}). ${failureHelp}`);
    } finally {
      state.usage = settle(state.usage, isReview, success, now());
    }
  }

  return { run, status, parent, children, cleanup, dispose: () => { for (const id of sessions.keys()) cleanup(id); } };
}
