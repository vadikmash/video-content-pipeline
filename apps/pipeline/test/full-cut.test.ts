import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ZodType } from "zod";
import { describe, expect, it } from "vitest";
import {
  buildSequenceManifest,
  compositionDurationFrames,
  compositionDurationSec,
  type Prompt,
  type RenderInput,
  type Renderer,
  type Scene,
  type SequenceCritique,
  type SequenceDirection,
  type TextModel,
} from "@vcp/core";
import { createLocalBlobStore } from "@vcp/provider-blob-local";
import { create as createFakeRenderer } from "@vcp/provider-fake-render";
import { FAKE_SEQUENCE_SOURCE } from "@vcp/provider-fake-llm";
import { preflight } from "@vcp/animation-worker/preflight";
import {
  authorFullCut,
  dependencies,
  loadPins,
  pinnedKey,
  planAroundPins,
  rejectionMessage,
  type PinnedSequence,
} from "../src/animation/full-cut";
import { plannedSpan, type SequenceAuthoringDeps, type SequenceAuthoringInput } from "../src/animation/sequence-author";

const fixture = JSON.parse(readFileSync(new URL("../../../fixtures/animation/popcorn-pilot.json", import.meta.url), "utf8"));
const kernel = readFileSync(new URL("../../../fixtures/animation/popcorn-kernel.tsx", import.meta.url), "utf8");
const FPS = 30;
const scenes: Scene[] = fixture.scenes.map((s: Scene) => ({ beatId: s.beatId, start: s.start, end: s.end, visual: { kind: "type" } }));
const allBeats = scenes.map((s) => s.beatId);
const durationFrames = compositionDurationFrames(compositionDurationSec(fixture.narrationDurationSec, scenes.map((s) => s.end)), FPS);

function input(overrides: Partial<SequenceAuthoringInput> = {}): SequenceAuthoringInput {
  return {
    projectId: "p1",
    attemptId: "req-1",
    title: "Popcorn",
    script: fixture.script,
    narration: { id: fixture.provenance.narrationId, words: fixture.words, durationSec: fixture.narrationDurationSec },
    scenes,
    fps: FPS,
    durationFrames,
    seed: 7,
    ...overrides,
  };
}

const seq = (sequenceId: string, beatIds: string[]) => ({ sequenceId, beatIds, mechanism: "m", objects: [], framing: "f", transitionIn: "t", keyCues: [] });

// The shape the real a2 direction had: the mechanism spans b1-b6, and the pilot covers b3-b5.
const realShape: SequenceDirection = {
  styleNotes: "notes",
  set: "Dark gradient background, ground line, fixed camera.",
  palette: [{ name: "background", hex: "#101820" }, { name: "hull", hex: "#c8742c" }],
  mechanismSequenceId: "kernel-pressure-pop",
  sequences: [seq("hook-pan", ["hook"]), seq("kernel-pressure-pop", ["b1", "b2", "b3", "b4", "b5", "b6"]), seq("leaky-hull", allBeats.slice(7))],
};

const pose = { x: 540, y: 700, width: 400, height: 500, scale: 1, rotate: 0 };

function critique(verdict: "pass" | "revise", frame = 0): SequenceCritique {
  return {
    summary: verdict,
    findings: ["mechanism", "art", "continuity", "motion", "delivery"].map((criterion) => ({
      criterion: criterion as SequenceCritique["findings"][number]["criterion"],
      frame,
      observed: `${criterion} observed`,
      change: verdict === "revise" && criterion === "motion" ? "faster" : "",
      verdict: verdict === "revise" && criterion === "motion" ? "revise" : "pass",
    })),
  };
}

/** Author output bound to the words of whatever span it is asked for. */
function authored(prompt: Prompt) {
  const words = prompt.context?.words as { i: number }[];
  return {
    description: `sequence ${String((prompt.context?.sequence as { sequenceId: string }).sequenceId)}`,
    cues: [{ name: "begin", word: words[0]!.i, edge: "start", offsetFrames: 0 }, { name: "land", word: words.at(-1)!.i, edge: "start", offsetFrames: 0 }],
    poses: { start: [{ id: "drop", ...pose }], end: [{ id: "drop", ...pose, y: 900 }] },
    source: FAKE_SEQUENCE_SOURCE,
    revisionNotes: "",
    edits: [],
  };
}

type Reply = unknown | ((prompt: Prompt) => unknown);
function scripted(script: { direction: SequenceDirection; critique?: (sequenceId: string, prompt: Prompt) => SequenceCritique }) {
  const calls: Prompt[] = [];
  const model: TextModel = {
    id: "scripted",
    capabilities: { images: true, model: "scripted-1" },
    async generate<T>(schema: ZodType<T>, prompt: Prompt) {
      calls.push(prompt);
      const step = prompt.context?.step;
      const sequenceId = (prompt.context as { sequence?: { sequenceId: string } } | undefined)?.sequence?.sequenceId;
      let reply: Reply;
      if (step === "direction") reply = script.direction;
      else if (step === "author") reply = authored;
      else reply = script.critique?.(String(prompt.user.match(/sequence "([^"]+)"/)?.[1] ?? sequenceId), prompt) ?? critique("pass");
      prompt.onUsage?.({ provider: "scripted", model: "scripted-1", repair: 0, inputTokens: 10, outputTokens: 5 });
      return schema.parse(typeof reply === "function" ? (reply as (p: Prompt) => unknown)(prompt) : reply);
    },
  };
  const authoredIds = () => calls.filter((c) => c.context?.step === "author").map((c) => (c.context?.sequence as { sequenceId: string }).sequenceId);
  return { model, calls, authoredIds };
}

function world(text: TextModel) {
  const blob = createLocalBlobStore({ dir: mkdtempSync(path.join(os.tmpdir(), "vcp-full-cut-")) });
  const renderer: Renderer = createFakeRenderer({ env: {}, options: {}, blob });
  const deps: SequenceAuthoringDeps = {
    text,
    blob,
    renderer,
    renderInput: (s) => ({ projectId: "p1", storyboard: { scenes: s } } as unknown as RenderInput),
  };
  return { deps, blob };
}

/** Store an accepted manifest for b3-b5 the way the seeding script does, and pin it. */
async function pinPilot(deps: SequenceAuthoringDeps, sequenceId = "kernel-pressure-pop"): Promise<PinnedSequence> {
  const span = plannedSpan(input(), { sequenceId, beatIds: ["b3", "b4", "b5"] });
  const built = buildSequenceManifest({
    projectId: "p1",
    sequenceId,
    description: "pilot",
    span,
    narration: { id: fixture.provenance.narrationId, words: fixture.words },
    fps: FPS,
    cues: fixture.pilot.cues.map(({ name, word, edge }: { name: string; word: number; edge: "start" | "end" }) => ({ name, word, edge, offsetFrames: 0 })),
    poses: { start: { kernel: { ...pose } }, end: { kernel: { ...pose, scale: 1.2 } } },
    style: { id: "s", palette: { background: "#101820" }, notes: "n" },
    source: kernel,
    toolkitVersion: "t",
    compilerVersion: "c",
    seed: 1729,
  });
  await deps.blob.put(built.manifest.source.key, built.sourceBytes, "text/plain; charset=utf-8");
  const ref = await deps.blob.put(built.manifestRef.key, built.manifestBytes, "application/json");
  const pin = { sequenceId, beatIds: ["b3", "b4", "b5"], manifest: { ...ref, digest: built.manifestRef.digest } };
  await deps.blob.put(pinnedKey("p1"), new TextEncoder().encode(JSON.stringify({ sequences: [pin] })), "application/json");
  return pin;
}

describe("planning around a pinned pilot", () => {
  it("splits the directed mechanism around the pin and keeps script order", () => {
    const pin: PinnedSequence = { sequenceId: "kernel-pressure-pop", beatIds: ["b3", "b4", "b5"], manifest: { key: "k", contentType: "application/json", digest: "d" } };
    const planned = planAroundPins(realShape, [pin]);
    expect(planned.map((s) => [s.sequenceId, s.beatIds])).toEqual([
      ["hook-pan", ["hook"]],
      ["kernel-pressure-pop-b1", ["b1", "b2"]],
      ["kernel-pressure-pop", ["b3", "b4", "b5"]],
      ["kernel-pressure-pop-b6", ["b6"]],
      ["leaky-hull", allBeats.slice(7)],
    ]);
    expect(planned[2]!.pinned).toBe(pin);
  });

  it("rejects a pin over beats that are not contiguous", () => {
    const pin: PinnedSequence = { sequenceId: "p", beatIds: ["b3", "b5"], manifest: { key: "k", contentType: "application/json", digest: "d" } };
    expect(() => planAroundPins(realShape, [pin])).toThrow(/contiguous/);
  });

  it("makes each sequence join toward its nearest anchor", () => {
    const five = [seq("a", ["x"]), seq("b", ["y"]), seq("c", ["z"]), seq("d", ["w"]), seq("e", ["v"])];
    expect(dependencies(five, new Set([2]))).toEqual([1, 2, undefined, 2, 3]);
    expect(dependencies(five, new Set([0, 4]))).toEqual([undefined, 0, 1, 4, undefined]);
  });

  it("the fake author's module passes the worker preflight", () => {
    expect(preflight(FAKE_SEQUENCE_SOURCE).ok).toBe(true);
  });
});

describe("full cut", () => {
  it("reuses the pinned pilot, joins neighbours to its poses and covers every beat", async () => {
    const { model, calls, authoredIds } = scripted({ direction: realShape });
    const { deps } = world(model);
    await pinPilot(deps);
    const outcome = await authorFullCut(deps, input(), { pins: await loadPins(deps, "p1") });
    expect(outcome.status).toBe("accepted");
    if (outcome.status !== "accepted") return;
    // The pilot is never re-authored; the two sequences that touch it run first, then the outer two.
    expect(authoredIds()).not.toContain("kernel-pressure-pop");
    expect(authoredIds().slice(0, 2).sort()).toEqual(["kernel-pressure-pop-b1", "kernel-pressure-pop-b6"]);
    expect(authoredIds().slice(2).sort()).toEqual(["hook-pan", "leaky-hull"]);
    const before = calls.find((c) => c.context?.step === "author" && (c.context.sequence as { sequenceId: string }).sequenceId === "kernel-pressure-pop-b1")!;
    expect((before.context!.handoff as { to: { poses: unknown } }).to.poses).toEqual({ kernel: pose });
    const after = calls.find((c) => c.context?.step === "author" && (c.context.sequence as { sequenceId: string }).sequenceId === "kernel-pressure-pop-b6")!;
    expect((after.context!.handoff as { from: { poses: unknown } }).from.poses).toEqual({ kernel: { ...pose, scale: 1.2 } });
    expect(after.user).toContain('Start where "kernel-pressure-pop" ends');
    // Split-off parts are told what the pinned pilot already shows, so neither the author nor the critic repeats it.
    const scoped = (c: typeof after) => (c.context!.sequence as { mechanism: string }).mechanism;
    expect(scoped(after)).toContain("This part covers only beats b6. It follows the accepted sequence for b3, b4, b5, which already shows: pilot.");
    expect(scoped(before)).toContain("It leads into the accepted sequence for b3, b4, b5");
    const critic = calls.find((c) => c.context?.step === "critique" && (c.context.plan as { mechanism: string }).mechanism.includes("covers only beats b6"));
    expect(critic).toBeDefined();
    // The joining author sees the pilot's last frame and its source; the critic sees that frame before the draft's own.
    expect(after.images?.map((i) => i.label)).toEqual([expect.stringMatching(/^accepted neighbour "kernel-pressure-pop", its last frame \(global 715\)/)]);
    expect(after.user).toContain('Accepted source of "kernel-pressure-pop"');
    expect(after.user).toContain(kernel.slice(0, 200));
    expect(before.images?.[0]?.label).toMatch(/its first frame \(global 384\)/);
    expect(critic!.images![0]!.label).toMatch(/^accepted neighbour "kernel-pressure-pop"/);
    expect((critic!.context!.handoff as { from: Record<string, unknown> }).from).not.toHaveProperty("source");
    // The outer sequences join to accepted, non-pinned neighbours through those neighbours' own draft stills.
    const hook = calls.find((c) => c.context?.step === "author" && (c.context.sequence as { sequenceId: string }).sequenceId === "hook-pan")!;
    expect(hook.images?.[0]?.label).toMatch(/accepted neighbour "kernel-pressure-pop-b1", its first frame/);

    expect(outcome.scenes.every((s) => s.visual.kind === "animationSequence")).toBe(true);
    const ids = outcome.scenes.map((s) => (s.visual as { sequenceId: string }).sequenceId);
    expect([...new Set(ids)]).toEqual(["hook-pan", "kernel-pressure-pop-b1", "kernel-pressure-pop", "kernel-pressure-pop-b6", "leaky-hull"]);
    expect(outcome.sequences.find((s) => s.pinned)?.sequenceId).toBe("kernel-pressure-pop");

    // A duplicate delivery or retry of the same attempt makes no paid calls.
    const before2 = calls.length;
    const again = await authorFullCut(deps, input(), { pins: await loadPins(deps, "p1") });
    expect(again.status).toBe("accepted");
    expect(calls.length).toBe(before2);
  });

  it("without a pin authors the mechanism sequence before any other", async () => {
    const direction: SequenceDirection = { ...realShape, sequences: [seq("hook-pan", ["hook"]), seq("kernel-pressure-pop", allBeats.slice(1, 7)), seq("leaky-hull", allBeats.slice(7))] };
    const { model, authoredIds } = scripted({ direction });
    const { deps } = world(model);
    const outcome = await authorFullCut(deps, input());
    expect(outcome.status).toBe("accepted");
    expect(authoredIds()[0]).toBe("kernel-pressure-pop");
    expect(authoredIds().slice(1).sort()).toEqual(["hook-pan", "leaky-hull"]);
  });

  it("stops starting sequences after one is rejected and reports its failed criteria", async () => {
    const { model, authoredIds } = scripted({
      direction: realShape,
      critique: (sequenceId) => critique(sequenceId === "kernel-pressure-pop-b1" ? "revise" : "pass", 400),
    });
    const { deps } = world(model);
    await pinPilot(deps);
    const outcome = await authorFullCut(deps, input(), { pins: await loadPins(deps, "p1"), concurrency: 1 });
    expect(outcome.status).toBe("rejected");
    if (outcome.status !== "rejected") return;
    expect(outcome.sequenceId).toBe("kernel-pressure-pop-b1");
    expect(outcome.failedCriteria).toEqual(["motion"]);
    expect(outcome.lastAttempt?.ordinal).toBe(2);
    // Initial attempt plus two revisions, then nothing else starts.
    expect(authoredIds()).toEqual(["kernel-pressure-pop-b1", "kernel-pressure-pop-b1", "kernel-pressure-pop-b1"]);
    expect(rejectionMessage(outcome)).toMatch(/^Animation sequence kernel-pressure-pop-b1 was not accepted after 3 attempts \(failed: motion\)/);
  });

  it("aborts sequences in flight after a rejection, and a new request reuses what was accepted", async () => {
    let rejectB1 = true;
    const { model, calls, authoredIds } = scripted({
      direction: realShape,
      critique: (sequenceId) => critique(rejectB1 && sequenceId === "kernel-pressure-pop-b1" ? "revise" : "pass", 400),
    });
    // leaky-hull's author call hangs until the cut aborts it, so it is in flight when b1 is rejected.
    let leakyAborted = false;
    const hanging: TextModel = {
      ...model,
      async generate(schema, prompt) {
        const id = (prompt.context?.sequence as { sequenceId?: string } | undefined)?.sequenceId;
        if (rejectB1 && prompt.context?.step === "author" && id === "leaky-hull") {
          calls.push(prompt);
          return new Promise((_, reject) => prompt.signal?.addEventListener("abort", () => {
            leakyAborted = true;
            reject(prompt.signal!.reason);
          }));
        }
        return model.generate(schema, prompt);
      },
    };
    const { deps } = world(hanging);
    await pinPilot(deps);
    const outcome = await authorFullCut(deps, input(), { pins: await loadPins(deps, "p1"), concurrency: 2 });
    expect(outcome.status).toBe("rejected");
    if (outcome.status !== "rejected") return;
    expect(outcome.sequenceId).toBe("kernel-pressure-pop-b1");
    expect(leakyAborted).toBe(true);
    expect(outcome.accepted.map((s) => s.sequenceId).sort()).toEqual(["kernel-pressure-pop", "kernel-pressure-pop-b6"]);

    // A new review request with the same inputs reuses the direction and b6, and authors only the rest.
    rejectB1 = false;
    const firstRun = calls.length;
    const again = await authorFullCut(deps, input({ attemptId: "req-2" }), { pins: await loadPins(deps, "p1") });
    expect(again.status).toBe("accepted");
    const second = calls.slice(firstRun);
    expect(second.some((c) => c.context?.step === "direction")).toBe(false);
    expect(authoredIds().slice(-3).sort()).toEqual(["hook-pan", "kernel-pressure-pop-b1", "leaky-hull"]);
    if (again.status === "accepted") {
      expect(again.sequences.find((s) => s.sequenceId === "kernel-pressure-pop-b6")?.attempts[0]?.usage).toEqual([]);
    }
  });

  it("stops before a paid call when the attempt no longer owns its request", async () => {
    const { model, calls } = scripted({ direction: realShape });
    const { deps } = world(model);
    let owner = true;
    deps.guard = async () => {
      if (!owner) throw new Error("Animation request is no longer current");
    };
    await pinPilot(deps);
    owner = false;
    await expect(authorFullCut(deps, input(), { pins: await loadPins(deps, "p1") })).rejects.toThrow(/no longer current/);
    expect(calls).toHaveLength(0);
  });

  it("refuses a pin whose narration timing changed", async () => {
    const { model } = scripted({ direction: realShape });
    const { deps } = world(model);
    await pinPilot(deps);
    const shifted = fixture.words.map((w: { start: number; end: number }, i: number) => (i > 40 ? { ...w, start: w.start + 0.2, end: w.end + 0.2 } : w));
    await expect(authorFullCut(deps, input({ narration: { id: fixture.provenance.narrationId, words: shifted, durationSec: fixture.narrationDurationSec } }), { pins: await loadPins(deps, "p1") }))
      .rejects.toThrow();
  });
});
