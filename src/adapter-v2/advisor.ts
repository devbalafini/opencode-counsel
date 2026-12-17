import type { Plugin } from "@opencode/plugin";
import type { SessionMessageInfo, TokenUsageInfo } from "@opencode/client";
import { Session } from "@opencode/schema/session";
import { addAbortListener } from "node:events";
import { parseModel } from "../core/config";
import { clip, packContext } from "../core/context";
import { ignorePaths, makeRedactor } from "../core/privacy";
import { formatReview, systemPrompt, type Kind } from "../core/prompts";
import { acquire, emptyUsage, settle, type Usage } from "../core/quota";
import { collectDiff, type ReviewInput, type ReviewPermission } from "./git";
import { dotenvValues, type settings } from "./settings";
import { transcript } from "./transcript";

type Domain = Plugin.Context["session"];
type Client = {
  create(input: Parameters<Domain["create"]>[0], options: { signal: AbortSignal }): Promise<{ id: string }>;
  get(input: Parameters<Domain["get"]>[0], options: { signal: AbortSignal }): Promise<{
    metadata?: { [key: string]: unknown }; location: { directory: string };
    cost?: number; tokens?: TokenUsageInfo;
  }>;
  generate(input: Parameters<Domain["generate"]>[0], options: { signal: AbortSignal }): Promise<{
    text: string; cost?: number; tokens?: TokenUsageInfo;
  }>;
  context(input: Parameters<Domain["context"]>[0], options: { signal: AbortSignal }): Promise<readonly SessionMessageInfo[]>;
  remove(input: Parameters<Domain["remove"]>[0], options: { signal: AbortSignal }): Promise<unknown>;
};
type Request = { kind: Exclude<Kind, "review">; question: string; context?: string }
  | { kind: "review"; review: ReviewInput; projectDirectory: string; authorize: ReviewPermission };
const childMarker = "opencode-counsel.child";
export const guardMessage = "Counsel tools are unavailable in advisor sessions.";
const failureHelp = "Check `opencode models`, provider sign-in, and the configured advisorModels list.";

function failure(error: unknown) {
  const record = error as {
    message?: unknown; status?: number; statusCode?: number; type?: string; name?: string; cause?: unknown; _tag?: string;
    reason?: { _tag?: string; http?: { status?: number }; code?: string };
  } | undefined;
  const status = record?.reason?.http?.status ?? record?.status ?? record?.statusCode;
  if (record?._tag === "SessionRunnerModel.ModelUnavailableError"
    || record?.reason?._tag === "SessionRunnerModel.ModelUnavailableError") return "model unavailable";
  const text = [record?.reason?._tag, record?.reason?.code, record?.type, record?.name, record?.message, String(record?.cause ?? "")].join(" ");
  if (status === 401 || status === 403 || /\b401\b|\b403\b|auth|credential|api key/i.test(text)) return "authentication";
  if (status === 429 || /\b429\b|rate.?limit|too many requests|overloaded/i.test(text)) return "rate limit";
  if (status === 408 || /timeout|timed out|\b408\b/i.test(text)) return "timeout";
  if ((status !== undefined && status >= 500 && status <= 599) || /\b5\d\d\b|providerinternal|server error|service unavailable/i.test(text)) return "provider unavailable";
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

export function advisor(client: Client, configStore: ReturnType<typeof settings>, now = Date.now, cleanupTimeout = 5_000) {
  const sessions = new Map<string, { usage: Usage; abort: AbortController }>();
  const children = new Map<string, { system: string; text: string; maxOutputTokens: number; dispatched: boolean }>();
  const lifetime = new AbortController();

  function cleanup(sessionID: string) {
    const state = sessions.get(sessionID);
    if (state?.usage.pending) state.abort.abort();
    else sessions.delete(sessionID);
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
      ...(config.showAdvisorThinking ? ["Warning: OpenCode's transient advisor API does not return reasoning text."] : []),
      ...warnings.map((warning) => `Warning: ${warning}`),
    ].join("\n");
  }

  async function parent(sessionID: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (children.has(sessionID)) throw new Error(guardMessage);
    const info = await client.get({ sessionID }, { signal });
    signal.throwIfAborted();
    if (info.metadata?.[childMarker] === true) throw new Error(guardMessage);
    return info;
  }

  async function removeChild(sessionID: string) {
    const signal = AbortSignal.timeout(cleanupTimeout);
    let cancel!: (reason: unknown) => void;
    const aborted = new Promise<never>((_, reject) => { cancel = reject; });
    using listener = addAbortListener(signal, () => cancel(signal.reason));
    await Promise.race([client.remove({ sessionID }, { signal }), aborted]);
  }

  async function run(sessionID: string, input: Request, toolSignal: AbortSignal): Promise<string> {
    lifetime.signal.throwIfAborted();
    toolSignal.throwIfAborted();
    if (children.has(sessionID)) throw new Error(guardMessage);
    const { config, blocked } = configStore.read();
    if (blocked) throw new Error("Consultations are blocked by invalid Counsel settings. See `/advisor status`.");
    const prior = sessions.get(sessionID);
    const state = prior ?? { usage: emptyUsage, abort: new AbortController() };
    const isReview = input.kind === "review";
    state.usage = acquire(state.usage, config, isReview, now());
    sessions.set(sessionID, state);
    const signal = AbortSignal.any([toolSignal, state.abort.signal, lifetime.signal]);
    let success = false;
    let dispatched = false;
    let admitted = false;
    try {
      const preparation = AbortSignal.any([signal, AbortSignal.timeout(config.timeoutSeconds * 1_000)]);
      const info = await parent(sessionID, preparation);
      admitted = true;
      const directory = info.location.directory;
      const redact = makeRedactor(config.redact, config.redactPatterns, config.redact ? dotenvValues(directory) : []);
      const context = packContext(transcript(
        await client.context({ sessionID }, { signal: preparation }),
        ignorePaths(config.ignoreGlobs, isReview),
        redact,
      ), config.transcriptCharBudget, redact);
      const data = isReview
        ? { focus: redact(input.review.focus ?? ""), notes: redact(input.review.notes ?? ""),
          diff: await collectDiff(directory, input.projectDirectory, input.review, config, redact, preparation, input.authorize) }
        : { question: redact(input.question), context: redact(input.context ?? "") };
      if ("diff" in data && !data.diff) throw new Error("No eligible Git changes in that scope. No advisor was called.");
      const text = JSON.stringify({ request: data, conversation: context });
      const system = systemPrompt(input.kind);
      const maxOutputTokens = config.maxOutputTokens ?? (isReview ? 8_192 : 4_096);
      const failures: string[] = [];
      for (const model of config.advisorModels) {
        signal.throwIfAborted();
        if (config.maxCostPerSession !== undefined && state.usage.cost >= config.maxCostPerSession) break;
        let ref: ReturnType<typeof parseModel>;
        try { ref = parseModel(model); } catch {
          failures.push(`${redact(model)}: invalid model ID; use provider/model`);
          continue;
        }
        const childID = Session.ID.create();
        const attempt = { system, text, maxOutputTokens, dispatched: false };
        children.set(childID, attempt);
        const timeout = AbortSignal.timeout(config.timeoutSeconds * 1_000);
        const attemptSignal = AbortSignal.any([signal, timeout]);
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
            await removeChild(child.id);
            throw new Error("OpenCode did not honor the requested advisor session ID.");
          }
          attemptSignal.throwIfAborted();
          // The generate hook supplies the payload without admitting a child session turn.
          const generated = await client.generate({ sessionID: childID, prompt: "Counsel consultation" }, { signal: attemptSignal });
          state.usage = charge(state.usage, generated.cost, generated.tokens);
          measured = true;
          attemptSignal.throwIfAborted();
          if (!attempt.dispatched) throw new Error("Advisor-only request could not be verified.");
          const response = generated.text.trim();
          const formatted = isReview ? formatReview(response) : clip(redact(response), 8_000);
          // The transient API has no finish reason. A valid parsed review can be used even at the limit.
          const output = generated.tokens?.output ?? 0;
          const used = output + (generated.tokens?.reasoning ?? 0);
          const truncated = formatted ? !isReview && output >= maxOutputTokens : used >= maxOutputTokens;
          if (formatted && !truncated) {
            reply = `**Advisor: ${redact(model)}**\n\n${isReview ? redact(formatted) : formatted}`;
          } else {
            const problem = truncated ? "output appears truncated; raise maxOutputTokens"
              : !response ? "returned no text; try raising maxOutputTokens for reasoning models" : "returned an invalid review";
            failures.push(`${redact(model)}: ${problem}`);
          }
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
          dispatched ||= attempt.dispatched;
          if (attempt.dispatched && !measured) {
            try {
              const observed = await client.get({ sessionID: childID }, { signal: AbortSignal.timeout(2_000) });
              state.usage = charge(state.usage, observed.cost, observed.tokens);
            } catch { /* Interrupted attempts may not have recorded usage. */ }
          }
          // An aborted create may have persisted the supplied ID before returning.
          try {
            await removeChild(childID);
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
      state.usage = settle(state.usage, isReview, success, dispatched ? now() : undefined);
      if (state.abort.signal.aborted || (!prior && !admitted)) sessions.delete(sessionID);
    }
  }

  return { run, status, parent, children, cleanup, dispose() {
    lifetime.abort();
    for (const id of sessions.keys()) cleanup(id);
  } };
}
