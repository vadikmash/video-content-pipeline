import type { PortName, Prompt, PromptUsage } from "./ports";

/**
 * Metered units for one paid provider call, as the provider reported them.
 * Token counts are disjoint: `inputTokens` excludes cache reads and writes.
 */
export interface UsageUnits {
  /** Uncached prompt tokens (LLM). */
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  outputTokens?: number;
  /** Image models: prompt text tokens, input image tokens, generated image tokens. */
  textInputTokens?: number;
  imageInputTokens?: number;
  imageOutputTokens?: number;
  /** ElevenLabs credits (`character-cost` header). */
  credits?: number;
  /** Characters sent; context only, never priced. */
  characters?: number;
}

export type UsageUnit = keyof UsageUnits;

/** One paid call reported by an adapter through `ProviderContext.usage`. */
export interface UsageReport {
  port: PortName;
  /** Provider id, e.g. "llm-openai". */
  provider: string;
  /** Model that actually served the call, when the provider has one. */
  model?: string;
  requestId?: string;
  units: UsageUnits;
}

export type UsageSink = (report: UsageReport) => void;

/** A priced usage report, ready to be stored in the cost ledger. */
export interface CostRecord extends UsageReport {
  projectId: string | null;
  stage: string;
  /** USD per unit for each unit that was priced. */
  unitPrices: Partial<Record<UsageUnit, number>>;
  priceVersion: string;
  /** Null when no price is known for this provider and model. */
  costUsd: number | null;
}

/** Totals for one project, as shown in the dashboard. */
export interface ProjectCost {
  totalUsd: number;
  calls: number;
  /** Calls whose model had no price; their cost is not in `totalUsd`. */
  unpriced: number;
  byStage: { stage: string; costUsd: number; calls: number; unpriced: number }[];
}

/** Sum ledger rows into the dashboard shape. Stage order follows first appearance. */
export function summarizeCosts(rows: Pick<CostRecord, "stage" | "costUsd">[]): ProjectCost {
  const byStage = new Map<string, { stage: string; costUsd: number; calls: number; unpriced: number }>();
  let totalUsd = 0;
  let unpriced = 0;
  for (const row of rows) {
    const entry = byStage.get(row.stage) ?? { stage: row.stage, costUsd: 0, calls: 0, unpriced: 0 };
    entry.calls += 1;
    if (row.costUsd === null) {
      entry.unpriced += 1;
      unpriced += 1;
    } else {
      entry.costUsd += row.costUsd;
      totalUsd += row.costUsd;
    }
    byStage.set(row.stage, entry);
  }
  return { totalUsd, calls: rows.length, unpriced, byStage: [...byStage.values()] };
}

/**
 * A copy of `prompt` whose `onUsage` also reports each response to `usage`, so a
 * TextModel adapter meters every call (schema repairs included) in one place.
 * OpenAI counts cached tokens inside the prompt total; Anthropic reports them apart.
 */
export function meterPrompt(prompt: Prompt, usage: UsageSink | undefined, opts: { inputIncludesCacheReads: boolean }): Prompt {
  if (!usage) return prompt;
  return {
    ...prompt,
    onUsage: (u: PromptUsage) => {
      prompt.onUsage?.(u);
      const cacheRead = u.cacheReadTokens ?? 0;
      const input = u.inputTokens ?? 0;
      usage({
        port: "TextModel",
        provider: u.provider,
        model: u.model,
        requestId: u.requestId,
        units: {
          inputTokens: opts.inputIncludesCacheReads ? Math.max(0, input - cacheRead) : input,
          cacheReadTokens: cacheRead,
          cacheWriteTokens: u.cacheWriteTokens ?? 0,
          outputTokens: u.outputTokens ?? 0,
        },
      });
    },
  };
}
