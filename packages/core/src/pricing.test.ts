import { describe, expect, it } from "vitest";
import { DEFAULT_ELEVENLABS_USD_PER_CREDIT, PRICE_VERSION, priceUsage } from "./pricing";
import { meterPrompt, summarizeCosts, type UsageReport } from "./usage";

describe("priceUsage", () => {
  it("prices the 2026-11-30 reference run", () => {
    const llm = priceUsage({ port: "TextModel", provider: "llm-openai", model: "gpt-4.1-2025-04-14", units: { inputTokens: 2602, outputTokens: 989 } });
    expect(llm.costUsd).toBeCloseTo(2602 * 2e-6 + 989 * 8e-6, 10);
    expect(llm.priceVersion).toBe(PRICE_VERSION);

    const image = priceUsage({ port: "ImageGen", provider: "image-openai", model: "gpt-image-2", units: { textInputTokens: 60, imageInputTokens: 0, imageOutputTokens: 1372 } });
    expect(image.costUsd).toBeCloseTo(60 * 5e-6 + 1372 * 30e-6, 10);
    expect(image.unitPrices).toEqual({ textInputTokens: 5e-6, imageInputTokens: 8e-6, imageOutputTokens: 30e-6 });

    const voice = priceUsage({ port: "Speech", provider: "tts-elevenlabs", model: "eleven_v3", units: { credits: 255, characters: 637 } });
    expect(voice.costUsd).toBeCloseTo(255 * DEFAULT_ELEVENLABS_USD_PER_CREDIT, 10);

    const total = (llm.costUsd ?? 0) + 2 * (image.costUsd ?? 0) + (voice.costUsd ?? 0);
    expect(total).toBeGreaterThan(0.15);
    expect(total).toBeLessThan(0.18);
  });

  it("separates cached and cache-write tokens for Anthropic", () => {
    const r = priceUsage({ port: "TextModel", provider: "llm-anthropic", model: "claude-opus-5-5", units: { inputTokens: 1000, cacheReadTokens: 10_000, cacheWriteTokens: 2000, outputTokens: 500 } });
    expect(r.costUsd).toBeCloseTo(1000 * 4e-6 + 10_000 * 0.2e-6 + 2000 * 5e-6 + 500 * 20e-6, 10);
  });

  it("takes the ElevenLabs credit price from the environment", () => {
    const report: UsageReport = { port: "Speech", provider: "tts-elevenlabs", units: { credits: 1000 } };
    expect(priceUsage(report, { ELEVENLABS_USD_PER_CREDIT: "0.0003" }).costUsd).toBeCloseTo(0.3, 10);
    expect(priceUsage(report, { ELEVENLABS_USD_PER_CREDIT: "nope" }).costUsd).toBeCloseTo(1000 * DEFAULT_ELEVENLABS_USD_PER_CREDIT, 10);
  });

  it("leaves unknown models, unpriced units and credit-less ElevenLabs calls unpriced", () => {
    expect(priceUsage({ port: "TextModel", provider: "llm-openai", model: "gpt-9", units: { inputTokens: 1 } }).costUsd).toBeNull();
    expect(priceUsage({ port: "TextModel", provider: "llm-openai", model: "gpt-4.1x", units: { inputTokens: 1 } }).costUsd).toBeNull();
    expect(priceUsage({ port: "ImageGen", provider: "image-openai", model: "gpt-image-2", units: { outputTokens: 5 } }).costUsd).toBeNull();
    expect(priceUsage({ port: "Speech", provider: "tts-elevenlabs", units: { characters: 637 } }).costUsd).toBeNull();
    expect(priceUsage({ port: "Speech", provider: "fake-tts", units: { characters: 5 } }).costUsd).toBeNull();
  });
});

describe("meterPrompt", () => {
  it("reports OpenAI input without the cached share, and still calls the caller's onUsage", () => {
    const reports: UsageReport[] = [];
    const seen: number[] = [];
    const prompt = meterPrompt({ kind: "brief", user: "x", onUsage: (u) => seen.push(u.repair) }, (r) => reports.push(r), { inputIncludesCacheReads: true });
    prompt.onUsage?.({ provider: "llm-openai", model: "gpt-4.1", requestId: "req_1", repair: 0, inputTokens: 900, outputTokens: 12, cacheReadTokens: 100 });
    expect(seen).toEqual([0]);
    expect(reports).toEqual([{
      port: "TextModel",
      provider: "llm-openai",
      model: "gpt-4.1",
      requestId: "req_1",
      units: { inputTokens: 800, cacheReadTokens: 100, cacheWriteTokens: 0, outputTokens: 12 },
    }]);
  });

  it("returns the prompt unchanged without a sink", () => {
    const prompt = { kind: "brief" as const, user: "x" };
    expect(meterPrompt(prompt, undefined, { inputIncludesCacheReads: false })).toBe(prompt);
  });
});

describe("summarizeCosts", () => {
  it("totals by stage and counts unpriced calls apart", () => {
    const summary = summarizeCosts([
      { stage: "research", costUsd: 0.01 },
      { stage: "write", costUsd: 0.02 },
      { stage: "research", costUsd: 0.005 },
      { stage: "voice", costUsd: null },
    ]);
    expect(summary.totalUsd).toBeCloseTo(0.035, 10);
    expect(summary.calls).toBe(4);
    expect(summary.unpriced).toBe(1);
    expect(summary.byStage.map((s) => [s.stage, s.calls])).toEqual([["research", 2], ["write", 1], ["voice", 1]]);
    expect(summary.byStage[0]!.costUsd).toBeCloseTo(0.015, 10);
  });
});
