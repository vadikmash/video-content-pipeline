import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AnimationDraft } from "@vcp/core";
import { WORK_STAGES, runStage, storyboard } from "../src/stages/index";
import { resolveAnimation } from "../src/stages/animation";
import { StageError, loadStageCtx } from "../src/stages/context";
import { planAuthoredScenes, storyboardAttemptId } from "../src/stages/sequences";
import { beatTimings } from "../src/stages/storyboard";
import { makeWorld } from "./helpers";

describe("fully animated production", () => {
  let world: ReturnType<typeof makeWorld>;
  beforeEach(() => {
    world = makeWorld();
  });
  afterEach(() => world.cleanup());

  it("authors sequences for every timed beat and obtains zero media assets", async () => {
    await world.store.updateProject(world.project.id, { visualMode: "animated" });
    for (const stage of WORK_STAGES.slice(0, 5)) await runStage(stage, world.project.id, world.deps);
    const board = (await world.store.latestStoryboard(world.project.id))!;
    const timed = board.scenes.filter((scene) => scene.end > scene.start);
    expect(timed.every((scene) => scene.visual.kind === "animationSequence")).toBe(true);
    expect(new Set(timed.map((scene) => (scene.visual as { sequenceId: string }).sequenceId))).toEqual(new Set(["opening", "mechanism"]));
    expect(board.scenes[0]!.beatId).toBe("hook");
    expect(board.scenes.at(-1)!.beatId).toBe("outro");
    expect(world.store.assets.size).toBe(0);
    const steps = world.store.events.filter((event) => event.type === "animation.step");
    expect(steps.some((event) => event.payload?.step === "critique" && event.payload?.outcome === "done")).toBe(true);
    expect(world.store.events.find((event) => event.type === "animation.outcome")?.payload).toMatchObject({ status: "accepted" });
    expect((await runStage(storyboard, world.project.id, world.deps)).skipped).toBe(true);
  });

  it("reuses accepted work across requests and stops an obsolete request before model calls", async () => {
    await world.store.updateProject(world.project.id, { visualMode: "animated" });
    for (const stage of WORK_STAGES.slice(0, 4)) await runStage(stage, world.project.id, world.deps);
    const narration = (await world.store.latestNarration(world.project.id))!;
    const script = (await world.store.latestScript(world.project.id))!;
    const ctx = await loadStageCtx(world.project.id, world.store, world.registry, "storyboard");
    const generate = vi.spyOn(ctx.ports.TextModel, "generate");
    const timings = beatTimings(script, narration.words);
    const owner = { attemptId: storyboardAttemptId(narration.id), assertOwner: async () => {} };
    await planAuthoredScenes(ctx, timings, narration, script, owner);
    expect(generate).not.toHaveBeenCalled();
    // A new review request with the same inputs reuses the direction and the accepted sequences.
    await planAuthoredScenes(ctx, timings, narration, script, { attemptId: "new-request", assertOwner: async () => {} });
    expect(generate).not.toHaveBeenCalled();
    await expect(planAuthoredScenes(ctx, timings, narration, script, {
      attemptId: "obsolete-request",
      assertOwner: async () => {
        throw new StageError("Animation request is no longer current", false);
      },
    })).rejects.toMatchObject({ retriable: false });
    expect(generate).not.toHaveBeenCalled();
  });

  it("fails the stage with the rejected sequence and keeps no storyboard", async () => {
    await world.store.updateProject(world.project.id, { visualMode: "animated" });
    for (const stage of WORK_STAGES.slice(0, 3)) await runStage(stage, world.project.id, world.deps);
    const ctx = await loadStageCtx(world.project.id, world.store, world.registry, "storyboard");
    const real = ctx.ports.TextModel.generate.bind(ctx.ports.TextModel);
    vi.spyOn(ctx.ports.TextModel, "generate").mockImplementation(async (schema, prompt) => {
      const out = await real(schema, prompt);
      if (prompt.context?.step !== "critique") return out;
      const critique = out as { findings: { criterion: string; verdict: string; change: string }[] };
      return { ...critique, findings: critique.findings.map((f) => (f.criterion === "motion" ? { ...f, verdict: "revise", change: "faster" } : f)) } as typeof out;
    });
    const narration = (await world.store.latestNarration(world.project.id))!;
    const script = (await world.store.latestScript(world.project.id))!;
    await expect(planAuthoredScenes(ctx, beatTimings(script, narration.words), narration, script, { attemptId: "req-x", assertOwner: async () => {} }))
      .rejects.toMatchObject({ retriable: false, message: expect.stringMatching(/^Animation sequence mechanism was not accepted after 3 attempts \(failed: motion\)/) });
    expect(await world.store.latestStoryboard(world.project.id)).toBeUndefined();
  });
});

describe("narration anchored motion", () => {
  const node = {
    id: "water",
    parentId: null,
    x: 500,
    y: 700,
    fill: "#63c6ff",
    stroke: "none",
    strokeWidth: 0,
    shape: { kind: "ellipse" as const, rx: 40, ry: 60 },
  };
  const draft: AnimationDraft = {
    description: "Water rises into steam",
    nodes: [node, { ...node, id: "hull" }],
    tracks: [
      {
        nodeId: "water",
        property: "y",
        keyframes: [
          { word: 1, edge: "start", value: 0 },
          { word: 2, edge: "end", value: -150 },
        ],
      },
    ],
  };
  const scene = {
    beatId: "b1",
    start: 1,
    end: 3,
    text: "Water vaporizes",
    visual: { kind: "type" as const },
  };
  const narration = {
    words: [
      { text: "intro", start: 0, end: 0.8 },
      { text: "Water", start: 1, end: 1.8 },
      { text: "vaporizes", start: 2, end: 3 },
    ],
  };

  it("resolves global word anchors and rejects cues from a different beat", () => {
    const full = narration as Parameters<typeof resolveAnimation>[2];
    expect(resolveAnimation(draft, scene, full).tracks[0]!.keyframes).toEqual([
      { time: 1, value: 0 },
      { time: 3, value: -150 },
    ]);
    const invalid = structuredClone(draft);
    invalid.tracks[0]!.keyframes[0]!.word = 0;
    expect(() => resolveAnimation(invalid, scene, full)).toThrow(
      "outside beat",
    );
  });

  it("rejects dangling groups and duplicate property tracks", () => {
    const invalid = structuredClone(draft);
    invalid.nodes[0]!.parentId = "missing";
    expect(() =>
      resolveAnimation(
        invalid,
        scene,
        narration as Parameters<typeof resolveAnimation>[2],
      ),
    ).toThrow("earlier group");
    invalid.nodes[0]!.parentId = null;
    invalid.tracks.push(invalid.tracks[0]!);
    expect(() =>
      resolveAnimation(
        invalid,
        scene,
        narration as Parameters<typeof resolveAnimation>[2],
      ),
    ).toThrow("duplicate motion track");
  });
});
