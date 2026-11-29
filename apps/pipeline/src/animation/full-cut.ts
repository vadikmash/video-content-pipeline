/**
 * The full Fully animated cut: one direction pass, then every directed
 * sequence through the bounded author -> preview -> critique loop.
 *
 * - Pinned sequences (an accepted pilot) are reused as they are. Directed
 *   sequences that overlap a pin are split around it.
 * - Without a pin, the mechanism sequence is authored first. Either way, the
 *   accepted sequences are anchors. Every other sequence depends on the
 *   neighbour on the side of its nearest anchor and joins to that neighbour's
 *   poses. The dependency is static, so a retry builds the same inputs and
 *   reuses its checkpoints.
 * - At most `concurrency` sequences are in flight. A rejection stops the cut:
 *   no new sequence starts and the ones in flight are aborted, since nothing
 *   they produce can change the outcome (in the third real cut the hook kept
 *   revising for two more paid rounds after b6 was rejected). Sequences that
 *   were accepted stay in the project's accepted cache, so the next request
 *   reuses them. The run fails with the sequence, its failed criteria and its
 *   last draft. A rejected draft never reaches the storyboard.
 */
import {
  SequenceManifest,
  sequenceSpans,
  verifySequenceManifest,
  type BlobRef,
  type DirectedSequence,
  type Scene,
  type SequenceDirection,
} from "@vcp/core";
import {
  authorSequence,
  directSequences,
  plannedSpan,
  type AttemptCheckpoint,
  type Handoff,
  type HandoffSide,
  type SequenceAuthoringDeps,
  type SequenceAuthoringInput,
  type StepUsage,
} from "./sequence-author";

export const FULL_CUT_CONCURRENCY = 3;

/** An accepted sequence an operator pinned for reuse in this project (for example the reviewed pilot). */
export interface PinnedSequence {
  sequenceId: string;
  beatIds: string[];
  manifest: BlobRef & { digest: string };
}

export interface PlannedSequence extends DirectedSequence {
  pinned?: PinnedSequence;
}

export interface AcceptedSequence {
  sequenceId: string;
  beatIds: string[];
  manifest: { key: string; digest: string };
  value: SequenceManifest;
  pinned: boolean;
  attempts: AttemptCheckpoint[];
  /** Draft stills of the first and last frame, shown to neighbours that join to it. */
  boundary: { start?: { frame: number; image: BlobRef }; end?: { frame: number; image: BlobRef } };
}

export type FullCutOutcome =
  | { status: "accepted"; direction: SequenceDirection; scenes: Scene[]; sequences: AcceptedSequence[]; usage: StepUsage[] }
  | {
    status: "rejected";
    direction: SequenceDirection;
    sequenceId: string;
    failedCriteria: string[];
    lastAttempt?: AttemptCheckpoint;
    accepted: AcceptedSequence[];
    usage: StepUsage[];
  };

export function pinnedKey(projectId: string): string {
  return `projects/${projectId}/animations/pinned.json`;
}

/** Pinned sequences for a project; an absent or unreadable file means none. */
export async function loadPins(deps: Pick<SequenceAuthoringDeps, "blob">, projectId: string): Promise<PinnedSequence[]> {
  try {
    const raw = JSON.parse(new TextDecoder().decode(await deps.blob.get({ key: pinnedKey(projectId), contentType: "application/json" })));
    return Array.isArray(raw?.sequences) ? raw.sequences as PinnedSequence[] : [];
  } catch {
    return [];
  }
}

/**
 * Replace the beats a pin covers. A directed sequence that overlaps a pin keeps
 * its plan for the beats left over on each side, under a suffixed id.
 */
export function planAroundPins(direction: SequenceDirection, pins: readonly PinnedSequence[]): PlannedSequence[] {
  const pinOf = new Map<string, PinnedSequence>();
  for (const pin of pins) for (const beat of pin.beatIds) pinOf.set(beat, pin);
  const planned: PlannedSequence[] = [];
  const placed = new Set<PinnedSequence>();
  for (const sequence of direction.sequences) {
    let run: string[] = [];
    let split = false;
    const flush = () => {
      if (!run.length) return;
      const sequenceId = split || sequence.beatIds.some((beat) => pinOf.has(beat))
        ? `${sequence.sequenceId}-${run[0]!.toLowerCase().replace(/[^a-z0-9-]/g, "")}`.slice(0, 64)
        : sequence.sequenceId;
      planned.push({ ...sequence, sequenceId, beatIds: run });
      run = [];
    };
    for (const beat of sequence.beatIds) {
      const pin = pinOf.get(beat);
      if (!pin) {
        run.push(beat);
        continue;
      }
      flush();
      split = true;
      if (!placed.has(pin)) {
        placed.add(pin);
        planned.push({
          ...sequence,
          sequenceId: pin.sequenceId,
          beatIds: pin.beatIds,
          transitionIn: sequence.beatIds[0] === pin.beatIds[0] ? sequence.transitionIn : "Continuous from the previous sequence.",
          pinned: pin,
        });
      }
    }
    flush();
  }
  const ids = new Set<string>();
  for (const sequence of planned) {
    if (ids.has(sequence.sequenceId)) throw new Error(`Sequence id ${sequence.sequenceId} is used twice after placing pinned sequences`);
    ids.add(sequence.sequenceId);
  }
  for (const pin of pins) {
    if (!placed.has(pin)) throw new Error(`Pinned sequence ${pin.sequenceId} covers beats the direction does not have`);
  }
  // Placing a pin must not reorder beats: a pin over b3 and b5 would pull b5 ahead of b4.
  const order = direction.sequences.flatMap((s) => s.beatIds);
  const flat = planned.flatMap((s) => s.beatIds);
  if (flat.length !== order.length || flat.some((beat, i) => beat !== order[i])) {
    const bad = pins.find((pin) => pin.beatIds.some((beat, i) => i > 0 && order.indexOf(beat) !== order.indexOf(pin.beatIds[i - 1]!) + 1));
    throw new Error(`Pinned sequence ${bad?.sequenceId ?? ""} does not cover contiguous beats in script order`);
  }
  return planned;
}

/**
 * For each planned sequence, the index of the neighbour it joins to: the side
 * of its nearest anchor (ties go to the earlier side), or none for an anchor.
 */
export function dependencies(planned: readonly PlannedSequence[], anchors: ReadonlySet<number>): (number | undefined)[] {
  return planned.map((_, index) => {
    if (anchors.has(index)) return undefined;
    const anchorList = [...anchors];
    if (!anchorList.length) return index > 0 ? index - 1 : undefined;
    let best = anchorList[0]!;
    for (const anchor of anchorList) {
      const d = Math.abs(anchor - index);
      if (d < Math.abs(best - index) || (d === Math.abs(best - index) && anchor < best)) best = anchor;
    }
    return best < index ? index - 1 : index + 1;
  });
}

async function handoffFor(deps: SequenceAuthoringDeps, index: number, planned: readonly PlannedSequence[], accepted: ReadonlyMap<number, AcceptedSequence>): Promise<Handoff> {
  const side = async (neighbour: AcceptedSequence, edge: "start" | "end"): Promise<HandoffSide> => ({
    sequenceId: neighbour.sequenceId,
    poses: neighbour.value.poses[edge],
    manifestDigest: neighbour.manifest.digest,
    source: new TextDecoder().decode(await deps.blob.get({ key: neighbour.value.source.key, contentType: "text/plain" })),
    ...(neighbour.boundary[edge] ? { frame: neighbour.boundary[edge] } : {}),
  });
  const handoff: Handoff = {};
  const before = accepted.get(index - 1);
  const after = accepted.get(index + 1);
  if (before) handoff.from = await side(before, "end");
  if (after) handoff.to = await side(after, "start");
  return handoff;
}

/** Boundary stills from the accepted attempt's own draft preview (the sampler always includes both ends). */
function boundaryFromAttempt(checkpoint: AttemptCheckpoint, startFrame: number, endFrame: number): AcceptedSequence["boundary"] {
  const still = (frame: number) => checkpoint.preview?.frames.find((f) => f.frame === frame);
  const start = still(startFrame);
  const end = still(endFrame - 1);
  return {
    ...(start ? { start: { frame: start.frame, image: start.blob } } : {}),
    ...(end ? { end: { frame: end.frame, image: end.blob } } : {}),
  };
}

/**
 * A sequence split off around a pin inherits the whole directed mechanism. In
 * the first real full cut, the critic then asked b6 to show the pop again,
 * although the pinned b3-b5 already shows it. Tell each split-off part which
 * beats it covers and what the pinned neighbour already shows.
 */
export function scopeAroundPins(planned: PlannedSequence[], accepted: ReadonlyMap<number, AcceptedSequence>): void {
  for (const [index, sequence] of planned.entries()) {
    if (sequence.pinned) continue;
    const notes: string[] = [];
    const before = planned[index - 1];
    const after = planned[index + 1];
    if (before?.pinned) notes.push(`It follows the accepted sequence for ${before.beatIds.join(", ")}, which already shows: ${accepted.get(index - 1)?.value.description ?? before.mechanism}. Continue from its end state; do not repeat its events.`);
    if (after?.pinned) notes.push(`It leads into the accepted sequence for ${after.beatIds.join(", ")}, which will show: ${accepted.get(index + 1)?.value.description ?? after.mechanism}. Set it up; do not show its events early.`);
    if (!notes.length) continue;
    planned[index] = {
      ...sequence,
      mechanism: `${sequence.mechanism} This part covers only beats ${sequence.beatIds.join(", ")}. ${notes.join(" ")}`,
      keyCues: sequence.keyCues,
    };
  }
}

async function verifyPin(deps: SequenceAuthoringDeps, input: SequenceAuthoringInput, sequence: PlannedSequence): Promise<AcceptedSequence> {
  const pin = sequence.pinned!;
  const bytes = await deps.blob.get({ key: pin.manifest.key, contentType: "application/json" });
  const value = SequenceManifest.parse(JSON.parse(new TextDecoder().decode(bytes)));
  // Throws when the narration timing, beat membership or cue frames changed since the pin was accepted.
  const span = plannedSpan(input, sequence);
  verifySequenceManifest(value, { projectId: input.projectId, span, narration: input.narration, fps: input.fps });
  // Its boundary frames, drafted once through the worker, are what the neighbours join to.
  await deps.guard?.("preview");
  const scenes = input.scenes.map((scene) => pin.beatIds.includes(scene.beatId)
    ? { ...scene, visual: { kind: "animationSequence" as const, sequenceId: pin.sequenceId, manifest: { key: pin.manifest.key, digest: pin.manifest.digest }, description: value.description } }
    : scene);
  const preview = await deps.renderer.preview!(deps.renderInput(scenes), { profile: "draft", startFrame: span.startFrame, endFrame: span.endFrame, frames: [span.startFrame, span.endFrame - 1], signal: deps.signal });
  const still = (frame: number) => preview.frames.find((f) => f.frame === frame);
  const start = still(span.startFrame);
  const end = still(span.endFrame - 1);
  return {
    sequenceId: pin.sequenceId,
    beatIds: pin.beatIds,
    manifest: { key: pin.manifest.key, digest: pin.manifest.digest },
    value,
    pinned: true,
    attempts: [],
    boundary: { ...(start ? { start: { frame: start.frame, image: start.blob } } : {}), ...(end ? { end: { frame: end.frame, image: end.blob } } : {}) },
  };
}

export async function authorFullCut(
  deps: SequenceAuthoringDeps,
  input: SequenceAuthoringInput,
  options: { pins?: PinnedSequence[]; concurrency?: number } = {},
): Promise<FullCutOutcome> {
  const usage: StepUsage[] = [];
  const { direction, usage: directionUsage } = await directSequences(deps, input);
  usage.push(...directionUsage);
  const planned = planAroundPins(direction, options.pins ?? []);

  const accepted = new Map<number, AcceptedSequence>();
  for (const [index, sequence] of planned.entries()) {
    if (sequence.pinned) accepted.set(index, await verifyPin(deps, input, sequence));
  }
  scopeAroundPins(planned, accepted);

  let rejection: Extract<FullCutOutcome, { status: "rejected" }> | undefined;
  // Aborts the sequences still in flight once one is rejected.
  const stop = new AbortController();
  const stopped = () => new CutStopped(rejection?.sequenceId ?? "");
  const sequenceDeps: SequenceAuthoringDeps = {
    ...deps,
    signal: deps.signal ? AbortSignal.any([deps.signal, stop.signal]) : stop.signal,
    guard: async (step) => {
      if (rejection) throw stopped();
      await deps.guard?.(step);
    },
  };
  const run = async (index: number) => {
    const sequence = planned[index]!;
    let outcome: Awaited<ReturnType<typeof authorSequence>>;
    try {
      outcome = await authorSequence(sequenceDeps, input, { ...direction, sequences: planned }, {
      sequenceId: sequence.sequenceId,
        handoff: await handoffFor(deps, index, planned, accepted),
      });
    } catch (error) {
      // Stopped because another sequence was rejected (not cancelled from outside): not a failure of its own.
      if (rejection && !deps.signal?.aborted) {
        deps.log?.({ step: "author", sequenceId: sequence.sequenceId, outcome: "failed", detail: `stopped: ${rejection.sequenceId} was rejected` });
        return;
      }
      throw error;
    }
    usage.push(...outcome.attempts.flatMap((attempt) => attempt.usage));
    if (outcome.status === "rejected") {
      rejection ??= {
        status: "rejected",
        direction,
        sequenceId: sequence.sequenceId,
        failedCriteria: outcome.failedCriteria,
        lastAttempt: outcome.attempts.at(-1),
        accepted: [],
        usage,
      };
      stop.abort(stopped());
      return;
    }
    const manifest = outcome.checkpoint.manifest!;
    accepted.set(index, {
      sequenceId: sequence.sequenceId,
      beatIds: sequence.beatIds,
      manifest: manifest.ref,
      value: manifest.value,
      pinned: false,
      attempts: outcome.attempts,
      boundary: boundaryFromAttempt(outcome.checkpoint, manifest.value.startFrame, manifest.value.endFrame),
    });
  };

  // Without a pin the mechanism sequence goes first and becomes the anchor.
  if (!accepted.size) {
    const mechanism = Math.max(0, planned.findIndex((s) => s.sequenceId === direction.mechanismSequenceId));
    await run(mechanism);
  }
  if (!rejection) {
    const depends = dependencies(planned, new Set(accepted.keys()));
    const limit = Math.max(1, options.concurrency ?? FULL_CUT_CONCURRENCY);
    const pending = new Set(planned.map((_, index) => index).filter((index) => !accepted.has(index)));
    const inFlight = new Map<number, Promise<void>>();
    while (pending.size || inFlight.size) {
      if (!rejection) {
        for (const index of [...pending]) {
          if (inFlight.size >= limit) break;
          const dependency = depends[index];
          if (dependency !== undefined && !accepted.has(dependency)) continue;
          pending.delete(index);
          inFlight.set(index, run(index).finally(() => inFlight.delete(index)));
        }
      }
      if (!inFlight.size) break;
      // A failure of one sequence (an infrastructure error, a cancelled request) stops the run after the others settle.
      const results = await Promise.allSettled([Promise.race(inFlight.values())]);
      if (results[0]!.status === "rejected") {
        await Promise.allSettled(inFlight.values());
        throw (results[0] as PromiseRejectedResult).reason;
      }
    }
  }
  const acceptedList = planned.flatMap((_, index) => accepted.get(index) ?? []);
  if (rejection) return { ...rejection, accepted: acceptedList };

  const byBeat = new Map(acceptedList.flatMap((sequence) => sequence.beatIds.map((beat) => [beat, sequence] as const)));
  const scenes: Scene[] = input.scenes.map((scene) => {
    const sequence = byBeat.get(scene.beatId);
    if (!sequence) return scene;
    return { ...scene, visual: { kind: "animationSequence", sequenceId: sequence.sequenceId, manifest: sequence.manifest, description: sequence.value.description } };
  });
  // Every timed beat must now belong to exactly one contiguous sequence.
  const spans = sequenceSpans(scenes.filter((scene) => scene.end > scene.start), input.fps, input.durationFrames);
  if (spans.length !== acceptedList.length) throw new Error(`Full cut has ${spans.length} sequence spans for ${acceptedList.length} accepted sequences`);
  return { status: "accepted", direction, scenes, sequences: acceptedList, usage };
}

/** Thrown into sequences still in flight when another sequence of the cut is rejected. */
export class CutStopped extends Error {
  constructor(rejectedSequenceId: string) {
    super(`Stopped: sequence ${rejectedSequenceId} was rejected`);
    this.name = "CutStopped";
  }
}

/** One line for the editor: which sequence failed and why. */
export function rejectionMessage(outcome: Extract<FullCutOutcome, { status: "rejected" }>): string {
  const findings = outcome.lastAttempt?.critique?.findings.filter((f) => f.verdict === "revise").slice(0, 3)
    .map((f) => `${f.criterion} @${f.frame}: ${f.observed.slice(0, 140)}`) ?? [];
  const diagnostics = outcome.lastAttempt?.diagnostics.slice(0, 2) ?? [];
  return [
    `Animation sequence ${outcome.sequenceId} was not accepted after ${outcome.lastAttempt ? outcome.lastAttempt.ordinal + 1 : 0} attempts (failed: ${outcome.failedCriteria.join(", ") || "unknown"}).`,
    ...findings,
    ...diagnostics,
  ].join(" ").slice(0, 900);
}
