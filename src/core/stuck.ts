export type Step = { tool: string; error?: string; command?: string; path?: string; edit?: boolean; verified?: boolean };
export type Loop = { step: number; at: number; history: readonly Step[] };
export const emptyLoop: Loop = { step: 0, at: -Infinity, history: [] };

function signature(value: string) {
  return value.toLowerCase().replace(/\b(?:0x[\da-f]+|\d+)\b/g, "#").replace(/\s+/g, " ").trim().slice(-500);
}

export function detectLoop(state: Loop, current: Step, threshold: number) {
  const step = state.step + 1;
  const prior = state.history.filter((step) => {
    if (current.verified && step.edit) return false;
    if (current.error || !step.error) return true;
    return current.command ? current.command !== step.command : current.tool !== step.tool;
  });
  const history = [...prior, current].slice(-Math.max(10, threshold * 3));
  const similar = history.filter((prior) => {
    if (current.command && current.error) {
      return prior.command === current.command && prior.error !== undefined
        && signature(prior.error) === signature(current.error);
    }
    if (current.error) return prior.tool === current.tool && prior.error !== undefined;
    return current.edit && current.path && prior.edit && prior.path === current.path;
  });
  const nudge = step - state.at >= 10 && similar.length >= threshold;
  return { state: { step, at: nudge ? step : state.at, history }, nudge };
}
