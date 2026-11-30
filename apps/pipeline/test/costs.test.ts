import { afterEach, describe, expect, it } from "vitest";
import type { TextModel } from "@vcp/core";
import { WORK_STAGES, approveGate, research, runStage, write } from "../src/stages/index";
import { UsageMeter } from "../src/stages/meter";
import { makeWorld } from "./helpers";

/** fake-llm that reports usage like llm-openai would, so the ledger path runs without a network. */
function registerMeteredModel(world: ReturnType<typeof makeWorld>, fail = false) {
  world.registry.register(
    { id: "metered-llm", port: "TextModel", env: [], limits: {}, attributionRequired: false, costModel: { unit: "token", approxUsd: 0 } },
    (ctx) => {
      const inner = world.registry.instantiate("TextModel", "fake-llm", ctx.options, ctx.blob);
      const model: TextModel = {
        id: "metered-llm",
        async generate(schema, prompt) {
          ctx.usage?.({ port: "TextModel", provider: "llm-openai", model: "gpt-4.1-2025-04-14", requestId: `req_${prompt.kind}`, units: { inputTokens: 1000, outputTokens: 100 } });
          if (fail) throw new Error("model output rejected");
          return inner.generate(schema, prompt);
        },
      };
      return model;
    },
  );
  world.config.ports.TextModel = { providerId: "metered-llm", options: {} };
}

describe("cost ledger", () => {
  let world: ReturnType<typeof makeWorld>;
  afterEach(() => world?.cleanup());

  it("records nothing for a run on fakes", async () => {
    world = makeWorld();
    for (const def of WORK_STAGES) {
      await runStage(def, world.project.id, world.deps);
      if (def.name === "render") await approveGate(world.project.id, "approve-video", "auto", {}, world.store);
    }
    expect(world.store.costs).toEqual([]);
  });

  it("records each paid call under the stage that made it, priced", async () => {
    world = makeWorld();
    registerMeteredModel(world);
    await runStage(research, world.project.id, world.deps);
    await runStage(write, world.project.id, world.deps);
    expect(world.store.costs.map((c) => [c.stage, c.requestId])).toEqual([["research", "req_brief"], ["write", "req_script"]]);
    const row = world.store.costs[0]!;
    expect(row).toMatchObject({ projectId: world.project.id, port: "TextModel", provider: "llm-openai", model: "gpt-4.1-2025-04-14" });
    expect(row.costUsd).toBeCloseTo(1000 * 2e-6 + 100 * 8e-6, 10);
    expect(row.unitPrices).toEqual({ inputTokens: 2e-6, outputTokens: 8e-6 });
  });

  it("does not record again when a done stage is skipped", async () => {
    world = makeWorld();
    registerMeteredModel(world);
    await runStage(research, world.project.id, world.deps);
    expect((await runStage(research, world.project.id, world.deps)).skipped).toBe(true);
    expect(world.store.costs).toHaveLength(1);
  });

  it("keeps the cost of a call made by a stage that then fails", async () => {
    world = makeWorld();
    registerMeteredModel(world, true);
    await expect(runStage(research, world.project.id, world.deps)).rejects.toThrow("model output rejected");
    expect(world.store.costs).toHaveLength(1);
    expect(world.store.costs[0]!.stage).toBe("research");
  });

  it("never fails the stage when the ledger write fails", async () => {
    const meter = new UsageMeter({ insertCosts: async () => { throw new Error("db down"); } }, "p1", "voice", {});
    meter.report({ port: "Speech", provider: "tts-elevenlabs", units: { credits: 10, characters: 25 } });
    await expect(meter.flush()).resolves.toBeUndefined();
    expect(meter.records[0]!.costUsd).toBeGreaterThan(0);
  });
});
