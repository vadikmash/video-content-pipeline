import type { CostRecord, UsageReport, UsageUnit } from "./usage";

/**
 * Bump when any rate below changes. Each ledger row stores the version and the
 * unit prices it was costed with, so old rows keep their original figures.
 */
export const PRICE_VERSION = "2026-11-30";

/** USD per unit. Token rates are written per million and divided here. */
type Rates = Partial<Record<UsageUnit, number>>;
const perM = (r: Rates): Rates => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v / 1_000_000]));

interface PriceEntry {
  provider: string;
  /** Model id; a dated snapshot of it (gpt-4.1-2025-04-14) matches too. Omit for providers priced without a model. */
  model?: string;
  rates: (env: Record<string, string | undefined>) => Rates;
}

/** Plan-dependent: Creator is $22 per 100k credits. Set ELEVENLABS_USD_PER_CREDIT for other plans. */
export const DEFAULT_ELEVENLABS_USD_PER_CREDIT = 0.00022;

function elevenLabsRates(env: Record<string, string | undefined>): Rates {
  const raw = env.ELEVENLABS_USD_PER_CREDIT?.trim();
  const configured = raw ? Number(raw) : Number.NaN;
  return { credits: Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_ELEVENLABS_USD_PER_CREDIT };
}

const llm = (provider: string, model: string, input: number, cacheRead: number, cacheWrite: number, output: number): PriceEntry => ({
  provider,
  model,
  rates: () => perM({ inputTokens: input, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, outputTokens: output }),
});

/** Standard (non-batch) list prices. Anthropic cache writes are the 5-minute rate (1.25x input). */
export const PRICES: readonly PriceEntry[] = [
  llm("llm-openai", "gpt-4.1", 2, 0.5, 0, 8),
  llm("llm-openai", "gpt-4.1-mini", 0.4, 0.1, 0, 1.6),
  llm("llm-openai", "gpt-4.1-nano", 0.1, 0.025, 0, 0.4),
  llm("llm-anthropic", "claude-opus-5-5", 4, 0.2, 5, 20),
  llm("llm-anthropic", "claude-opus-5", 5, 0.5, 6.25, 25),
  llm("llm-anthropic", "claude-sonnet-5-5", 2, 0.1, 2.5, 10),
  llm("llm-anthropic", "claude-sonnet-5", 2, 0.2, 2.5, 10),
  llm("llm-anthropic", "claude-haiku-5-5", 0.1, 0.01, 0.125, 0.5),
  llm("llm-anthropic", "claude-fable-5-2", 8, 0.2, 10, 40),
  {
    provider: "image-openai",
    model: "gpt-image-2",
    rates: () => perM({ textInputTokens: 5, imageInputTokens: 8, imageOutputTokens: 30 }),
  },
  { provider: "tts-elevenlabs", rates: elevenLabsRates },
  { provider: "align-elevenlabs", rates: elevenLabsRates },
];

function modelMatches(entry: string, model: string | undefined): boolean {
  if (!model) return false;
  return model === entry || new RegExp(`^${entry.replace(/[.]/g, "\\.")}-(\\d{4}-\\d{2}-\\d{2}|\\d{8})$`).test(model);
}

export function findPrice(report: Pick<UsageReport, "provider" | "model">): PriceEntry | undefined {
  return PRICES.find((p) => p.provider === report.provider && (p.model === undefined || modelMatches(p.model, report.model)));
}

/** Units recorded for context only; they never carry a price. */
const INFORMATIONAL: ReadonlySet<UsageUnit> = new Set(["characters"]);

/**
 * Cost one report. It stays unpriced (`costUsd` null) when the model is unknown,
 * a billable unit has no rate, or the report carries no billable unit at all
 * (ElevenLabs without its `character-cost` header).
 */
export function priceUsage(
  report: UsageReport,
  env: Record<string, string | undefined> = {},
): Pick<CostRecord, "unitPrices" | "priceVersion" | "costUsd"> {
  const unpriced = { unitPrices: {}, priceVersion: PRICE_VERSION, costUsd: null };
  const entry = findPrice(report);
  if (!entry) return unpriced;
  const rates = entry.rates(env);
  const billable = (Object.entries(report.units) as [UsageUnit, number | undefined][])
    .filter(([unit, amount]) => amount !== undefined && !INFORMATIONAL.has(unit));
  if (!billable.length) return unpriced;
  let cost = 0;
  const unitPrices: Rates = {};
  for (const [unit, amount] of billable) {
    const rate = rates[unit];
    if (rate === undefined) return unpriced;
    unitPrices[unit] = rate;
    cost += (amount ?? 0) * rate;
  }
  return { unitPrices, priceVersion: PRICE_VERSION, costUsd: cost };
}
