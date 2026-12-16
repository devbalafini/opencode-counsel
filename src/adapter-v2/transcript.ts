import type { SessionMessageInfo } from "@opencode/client";
import type { Entry } from "../core/context";

const counselTools = new Set(["ask_advisor", "advisor_review", "advisor_status"]);
const pathPattern = /(?:^|[\s"'`(=:])((?:[^\s"'`():=<>]+[\\/])?[^\s"'`():=<>]+)/g;

export function touchesIgnored(text: string, ignored: (path: string) => boolean) {
  return [...text.matchAll(pathPattern)].some((match) => ignored(match[1] ?? ""));
}

export function transcript(messages: readonly SessionMessageInfo[], ignored: (path: string) => boolean): Entry[] {
  const entries: Entry[] = [];
  for (const message of messages) {
    if (message.type === "user") {
      entries.push({ role: "user", text: message.text });
    } else if (message.type === "shell") {
      if (touchesIgnored(message.command, ignored)) continue;
      entries.push({
        role: message.status === "timeout" || message.status === "killed" || (message.exit !== undefined && message.exit !== 0) ? "error" : "tool",
        text: `${message.command}\n${message.output?.output ?? ""}`,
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
        const input = JSON.stringify(state.input);
        if (touchesIgnored(input.replace(/\\\\/g, "/"), ignored)) continue;
        const output = state.content?.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n") ?? "";
        if (/^(?:todo_?write|plan_?(?:update|write)|update_plan)$/.test(part.name) && state.status === "completed") {
          entries.push({ role: "plan", text: input });
        }
        entries.push({
          role: state.status === "error" ? "error" : "tool",
          text: `${part.name} ${input}\n${state.status === "error" ? state.error.message + "\n" : ""}${output}`,
        });
      }
    }
  }
  return entries.filter(({ text }) => text.trim());
}
