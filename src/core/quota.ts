import type { Config } from "./config";

export const emptyUsage = {
  calls: 0, reviews: 0, pending: false, completedAt: -Infinity,
  cost: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, measured: false,
};
export type Usage = typeof emptyUsage;

export function acquire(usage: Usage, config: Config, review: boolean, now: number): Usage {
  if (usage.pending) throw new Error("An advisor request is already in progress.");
  if (config.disabled) throw new Error("Counsel is off. Use `/advisor on` to enable it.");
  if (usage.calls >= config.maxCallsPerSession) throw new Error("Advisor call budget exhausted.");
  if (review && usage.reviews >= config.maxReviewsPerSession) throw new Error("Advisor review budget exhausted.");
  if (config.maxCostPerSession !== undefined && usage.cost >= config.maxCostPerSession) {
    throw new Error("Advisor cost budget exhausted.");
  }
  const remaining = config.cooldownSeconds * 1_000 - (now - usage.completedAt);
  if (remaining > 0) throw new Error(`Advisor cooldown: retry in ${Math.ceil(remaining / 1_000)}s.`);
  return { ...usage, pending: true };
}

export function settle(usage: Usage, review: boolean, success: boolean, dispatchedAt?: number): Usage {
  return {
    ...usage, pending: false,
    calls: usage.calls + Number(success),
    reviews: usage.reviews + Number(success && review),
    completedAt: dispatchedAt ?? usage.completedAt,
  };
}
