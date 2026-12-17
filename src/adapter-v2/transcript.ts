import type { SessionMessageInfo } from "@opencode/client";
import type { Entry } from "../core/context";

export const counselTools = new Set(["ask_advisor", "advisor_review", "advisor_status"]);
const pathPattern = /(?:^|[\s"'`(=:])((?:[^\s"'`():=<>]+[\\/])?[^\s"'`():=<>]+)/g;

function touchesIgnored(text: string, ignored: (path: string) => boolean) {
  for (const match of text.matchAll(/"([^"\r\n]+)"|'([^'\r\n]+)'/g)) {
    if (ignored((match[1] ?? match[2])!)) return true;
  }
  for (const match of text.matchAll(pathPattern)) {
    if (ignored(match[1] ?? "")) return true;
  }
  // Search and read results can report a filename with spaces in a path header.
  for (const match of text.matchAll(/<path>([^<\r\n]+)<\/path>|^\s*((?:[A-Za-z]:)?[^:\r\n]+):\d+:/gm)) {
    if (ignored((match[1] ?? match[2] ?? "").trim())) return true;
  }
  return false;
}

export function transcript(messages: readonly SessionMessageInfo[], ignored: (path: string) => boolean,
  redact: (text: string) => string = String): Entry[] {
  const entries: Entry[] = [];
  for (const message of messages) {
    if (message.type === "user") {
      entries.push({ role: "user", text: message.text });
    } else if (message.type === "shell") {
      const output = message.output?.output ?? "";
      if (touchesIgnored(message.command, ignored) || touchesIgnored(output, ignored)) continue;
      entries.push({
        role: message.status === "timeout" || message.status === "killed" || (message.exit !== undefined && message.exit !== 0) ? "error" : "tool",
        text: `${message.command}\n${output}`,
      });
    } else if (message.type === "assistant") {
      if (message.error) entries.push({ role: "error", text: message.error.message });
      for (const part of message.content) {
        if (part.type === "text") {
          entries.push({ role: "assistant", text: part.text });
          continue;
        }
        if (part.type !== "tool" || counselTools.has(part.name)) continue;
        const state = part.state;
        if (state.status !== "completed" && state.status !== "error") continue;
        const paths = [state.input.path, state.input.filePath, state.input.file_path, state.input.workdir];
        if (paths.some((path) => typeof path === "string" && ignored(path))) continue;
        const command = state.input.command;
        if (typeof command === "string" && touchesIgnored(command, ignored)) continue;
        const rawInput = JSON.stringify(state.input);
        if (touchesIgnored(rawInput.replace(/\\\\/g, "/"), ignored)) continue;
        const output = state.content?.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n") ?? "";
        const error = state.status === "error" ? state.error.message : "";
        if (touchesIgnored(output, ignored) || (error && touchesIgnored(error, ignored))) continue;
        const input = JSON.stringify(state.input, (_, value: unknown) => typeof value === "string" ? redact(value) : value);
        if (/^(?:todo_?write|plan_?(?:update|write)|update_plan)$/.test(part.name) && state.status === "completed") {
          entries.push({ role: "plan", text: input });
        }
        entries.push({
          role: state.status === "error" ? "error" : "tool",
          text: `${part.name} ${input}\n${error ? error + "\n" : ""}${output}`,
        });
      }
    }
  }
  return entries.filter(({ text }) => text.trim());
}
