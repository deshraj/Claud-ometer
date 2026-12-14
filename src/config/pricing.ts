export interface ModelPricing {
  inputPerMillion: number;
  outputPerMillion: number;
  cacheWritePerMillion: number;
  cacheReadPerMillion: number;
}

// Per-million USD (first-party API, 5-minute cache writes). Lookup = longest key the model id starts with.
const P = (input: number, output: number, cacheRead = input * 0.1, cacheWrite = input * 1.25): ModelPricing =>
  ({ inputPerMillion: input, outputPerMillion: output, cacheWritePerMillion: cacheWrite, cacheReadPerMillion: cacheRead });
export const MODEL_PRICING: Record<string, ModelPricing> = {
  'claude-fable-5-2': P(8, 40, 0.20),
  'claude-fable-5-1': P(10, 50, 0.25),
  'claude-fable-5': P(10, 50, 1),
  'claude-mythos-5-2': P(8, 40, 0.20),
  'claude-mythos-5-1': P(10, 50, 0.25),
  'claude-mythos-5': P(10, 50, 1),
  'claude-opus-5-5': P(4, 20, 0.20),
  'claude-opus-5': P(5, 25),
  'claude-opus-4-8': P(5, 25),
  'claude-opus-4-7': P(5, 25),
  'claude-opus-4-6': P(5, 25),
  'claude-opus-4-5': P(5, 25),
  'claude-opus-4': P(15, 75),
  'claude-sonnet-5-5': P(2, 10, 0.10),
  'claude-sonnet-5': P(2, 10),
  'claude-sonnet-4': P(3, 15),
  'claude-3-7-sonnet': P(3, 15),
  'claude-haiku-5-5': P(0.10, 0.50),
  'claude-haiku-4-5': P(1, 5),
  'claude-3-5-haiku': P(0.80, 4),
};

/**
 * Cost estimation modes:
 *
 * "api"          — Raw API-equivalent cost. All 4 token types at published API rates.
 *                  Useful for comparing what this usage would cost on the API.
 *                  Typically 5-8x higher than what a Claude Code subscriber actually pays.
 *
 * "conservative" — Discounted estimate. Output tokens at full price, input at full price,
 *                  cache writes at 50% discount, cache reads at 90% discount.
 *                  Reflects that Anthropic likely doesn't charge subscription users
 *                  full API rate for cached context. Lands ~2-3x above real spend.
 *
 * "subscription" — Subscription-friendly estimate. Designed to approximate real Claude Code
 *                  plan billing. Output at full price, input at full price, cache tokens
 *                  heavily discounted (cache writes 80% off, cache reads 95% off).
 *                  For a $100/mo + overage plan, this tracks much closer to reality.
 */
export type CostMode = 'api' | 'conservative' | 'subscription';

export const COST_MODE_LABELS: Record<CostMode, { name: string; description: string }> = {
  api: {
    name: 'API Equivalent',
    description: 'What this usage would cost at published API rates',
  },
  conservative: {
    name: 'Conservative',
    description: 'Discounted cache tokens — upper bound for subscription users',
  },
  subscription: {
    name: 'Subscription',
    description: 'Approximates real Claude Code plan billing',
  },
};

// Multipliers applied to cache token costs relative to their API price
const COST_MODE_MULTIPLIERS: Record<CostMode, { cacheWrite: number; cacheRead: number }> = {
  api:          { cacheWrite: 1.0,  cacheRead: 1.0  },
  conservative: { cacheWrite: 0.15, cacheRead: 0.05 },
  subscription: { cacheWrite: 0.08, cacheRead: 0.01 },
};

export const DEFAULT_COST_MODE: CostMode = 'subscription';

/** claude-opus-5-5 -> "Opus 5.5", claude-haiku-4-5-20251001 -> "Haiku 4.5" */
export function getModelDisplayName(modelId: string): string {
  if (modelId === '<synthetic>') return 'Claude Code (internal)';
  const m = modelId.match(/(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2})(?!\d))?/);
  if (!m) return modelId;
  return `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? '.' + m[3] : ''}`;
}

const FAMILY_SHADES: Record<string, string[]> = {
  opus: ['#D4764E', '#E8A07A', '#A8532F'],
  sonnet: ['#6B8AE6', '#9DB3F0', '#4462C4'],
  haiku: ['#5CB87A', '#8FD4A5', '#3E9159'],
  fable: ['#B07CD8', '#CFA8EC', '#8A55B5'],
  mythos: ['#D45C8A', '#E890B2', '#A8406A'],
};

/** Same hue per family, different shade per version so versions stay distinguishable */
export function getModelColor(modelId: string): string {
  const m = modelId.match(/(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2})(?!\d))?/);
  if (!m) return '#888888';
  return FAMILY_SHADES[m[1]][(Number(m[2]) + Number(m[3] || 0)) % 3];
}

export function calculateCost(
  model: string,
  inputTokens: number,
  outputTokens: number,
  cacheWriteTokens: number,
  cacheReadTokens: number,
  mode: CostMode = DEFAULT_COST_MODE
): number {
  const pricing = MODEL_PRICING[model] || findClosestPricing(model);
  if (!pricing) return 0;
  const multipliers = COST_MODE_MULTIPLIERS[mode];
  return (
    (inputTokens / 1_000_000) * pricing.inputPerMillion +
    (outputTokens / 1_000_000) * pricing.outputPerMillion +
    (cacheWriteTokens / 1_000_000) * pricing.cacheWritePerMillion * multipliers.cacheWrite +
    (cacheReadTokens / 1_000_000) * pricing.cacheReadPerMillion * multipliers.cacheRead
  );
}

/** Calculate cost in all three modes at once (avoids triple-parsing in hot paths) */
export function calculateCostAllModes(
  model: string,
  inputTokens: number,
  outputTokens: number,
  cacheWriteTokens: number,
  cacheReadTokens: number
): Record<CostMode, number> {
  const pricing = MODEL_PRICING[model] || findClosestPricing(model);
  if (!pricing) return { api: 0, conservative: 0, subscription: 0 };

  const baseCost =
    (inputTokens / 1_000_000) * pricing.inputPerMillion +
    (outputTokens / 1_000_000) * pricing.outputPerMillion;

  const cacheWriteCost = (cacheWriteTokens / 1_000_000) * pricing.cacheWritePerMillion;
  const cacheReadCost = (cacheReadTokens / 1_000_000) * pricing.cacheReadPerMillion;

  return {
    api: baseCost + cacheWriteCost + cacheReadCost,
    conservative: baseCost + cacheWriteCost * 0.15 + cacheReadCost * 0.05,
    subscription: baseCost + cacheWriteCost * 0.08 + cacheReadCost * 0.01,
  };
}

const pricingCache = new Map<string, ModelPricing | null>();
function findClosestPricing(model: string): ModelPricing | null {
  if (pricingCache.has(model)) return pricingCache.get(model)!;
  let best = '';
  for (const key of Object.keys(MODEL_PRICING)) {
    if (model.startsWith(key) && key.length > best.length) best = key;
  }
  // Unknown future version: fall back to the newest entry of the same family
  if (!best) {
    const family = model.match(/opus|sonnet|haiku|fable|mythos/)?.[0];
    best = Object.keys(MODEL_PRICING).find(k => family && k.includes(family)) || '';
  }
  const result = best ? MODEL_PRICING[best] : null;
  pricingCache.set(model, result);
  return result;
}
