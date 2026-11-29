/**
 * Product entry to authored sequences, shared by the storyboard stage
 * (a new Fully animated project) and the review conversion (Make fully
 * animated / Regenerate animation). Both start the same full-cut loop. Only
 * the attempt id and the ownership check differ.
 */
import {
  compositionDurationFrames,
  compositionDurationSec,
  nowIso,
  type Narration,
  type Scene,
  type Script,
  type Storyboard,
} from "@vcp/core";
import { limits } from "@vcp/limits";
import { authorFullCut, loadPins, rejectionMessage } from "../animation/full-cut";
import type { AuthoringEvent, AuthoringStep } from "../animation/sequence-author";
import { StageError, type StageCtx } from "./context";
import { buildRenderInput } from "./render";
import type { BeatTiming } from "./storyboard";

const FPS = 30;
/** How often a running attempt re-checks that it still owns the request, so a cancel stops paid calls and worker jobs. */
const OWNERSHIP_POLL_MS = 15_000;

export interface SequencePlanRequest {
  /** Owner of this creative attempt and the key of its checkpoints: the review request id, or one per narration. */
  attemptId: string;
  /** Throws a non-retriable StageError when the attempt no longer owns its request. */
  assertOwner(): Promise<void>;
}

export async function planAuthoredScenes(
  ctx: StageCtx,
  timings: BeatTiming[],
  narration: Narration,
  script: Script,
  request: SequencePlanRequest,
): Promise<Scene[]> {
  const timed = timings.filter((beat) => beat.end > beat.start);
  if (!timed.length) throw new StageError("Animation needs timed narration", false);
  const scenes: Scene[] = timed.map(({ beatId, start, end }) => ({ beatId, start, end, visual: { kind: "type" } }));
  const durationSec = compositionDurationSec(narration.durationSec, scenes.map((scene) => scene.end));
  // Everything may come from cache with no paid step to guard, so check ownership once up front.
  await request.assertOwner();

  const controller = new AbortController();
  let lost: unknown;
  const poll = setInterval(() => {
    request.assertOwner().catch((error) => {
      lost ??= error;
      controller.abort(error);
    });
  }, OWNERSHIP_POLL_MS);
  poll.unref?.();
  const guard = async (step: AuthoringStep) => {
    if (lost) throw lost;
    await request.assertOwner();
    if (step === "direction" || step === "author" || step === "critique") await limits.acquire(ctx.ports.TextModel.id);
  };
  // Writes are queued so events keep their order; the project page reads the latest per sequence.
  let logged: Promise<void> = Promise.resolve();
  const log = (event: AuthoringEvent) => {
    logged = logged.then(() => ctx.store.logEvent(ctx.project.id, "animation.step", { attemptId: request.attemptId, ...event })).catch(() => {});
  };

  const board = (boardScenes: Scene[]): Storyboard => ({
    id: request.attemptId,
    projectId: ctx.project.id,
    narrationId: narration.id,
    version: 0,
    scenes: boardScenes,
    containsSyntheticMedia: false,
    provider: ctx.ports.TextModel.id,
    createdAt: nowIso(),
  });
  // The preview shares assets, captions and audio with the final render.
  const base = await buildRenderInput(ctx, board(scenes));
  const input = {
    projectId: ctx.project.id,
    attemptId: request.attemptId,
    title: ctx.idea.title,
    script: { hook: script.hook, beats: script.beats.map((beat) => ({ id: beat.id, text: beat.text })), outro: script.outro, claims: script.claims },
    narration: { id: narration.id, words: narration.words, durationSec: narration.durationSec },
    scenes,
    fps: FPS,
    durationFrames: compositionDurationFrames(durationSec, FPS),
    // Per narration, not per request, so a new request reuses sequences accepted for the same inputs.
    seed: seedFor(narration.id),
  };
  try {
    const outcome = await authorFullCut({
      text: ctx.ports.TextModel,
      blob: ctx.ports.BlobStore,
      renderer: ctx.ports.Renderer,
      renderInput: (previewScenes) => ({ ...base, storyboard: board(previewScenes) }),
      log,
      guard,
      signal: controller.signal,
    }, input, { pins: await loadPins({ blob: ctx.ports.BlobStore }, ctx.project.id) });
    const totals = outcome.usage.reduce((t, u) => ({ input: t.input + (u.inputTokens ?? 0), output: t.output + (u.outputTokens ?? 0), calls: t.calls + 1 }), { input: 0, output: 0, calls: 0 });
    await logged;
    await ctx.store.logEvent(ctx.project.id, "animation.outcome", {
      attemptId: request.attemptId,
      status: outcome.status,
      sequences: outcome.status === "accepted"
        ? outcome.sequences.map((s) => ({ sequenceId: s.sequenceId, beatIds: s.beatIds, pinned: s.pinned, attempts: s.attempts.length, manifest: s.manifest.key }))
        : outcome.accepted.map((s) => ({ sequenceId: s.sequenceId, pinned: s.pinned })),
      ...(outcome.status === "rejected" ? { sequenceId: outcome.sequenceId, failedCriteria: outcome.failedCriteria, lastPreview: outcome.lastAttempt?.preview?.video.key } : {}),
      usage: totals,
    }).catch(() => {});
    if (outcome.status === "rejected") throw new StageError(rejectionMessage(outcome), false);
    // Zero-length beats have no frames; keep them as typography so the storyboard still lists every beat.
    const byBeat = new Map(outcome.scenes.map((scene) => [scene.beatId, scene]));
    return timings.map(({ beatId, start, end }) => byBeat.get(beatId) ?? { beatId, start, end, visual: { kind: "type" } });
  } catch (error) {
    if (lost) throw lost;
    const name = (error as Error)?.name;
    if (name === "SequenceWorkerError" && (error as { repairable?: boolean }).repairable === false) {
      throw new StageError(`Animation worker failed: ${(error as Error).message.slice(0, 300)}`, true);
    }
    throw error;
  } finally {
    clearInterval(poll);
  }
}

/** A stable seed, so a retry renders the same particles. */
function seedFor(key: string): number {
  let h = 2166136261;
  for (const c of key) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  return h % 1_000_000;
}

export function storyboardAttemptId(narrationId: string): string {
  return `sb-${narrationId}`.slice(0, 80);
}

