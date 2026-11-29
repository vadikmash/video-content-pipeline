/**
 * Claude-authored sequences: a direction pass over the whole script, then for
 * one sequence an author -> draft preview -> framed visual critique loop with
 * at most two revisions. Every paid step is checkpointed in the blob store
 * before the loop moves on, so a retry of the same attempt reuses it.
 *
 * It takes its ports explicitly so a trial script, the product stages
 * (`full-cut.ts`) and tests can all run it.
 */
import {
  CRITIQUE_CRITERIA,
  SequenceAuthorDraft,
  SequenceRevisionDraft,
  applySourceEdits,
  SequenceCritique,
  SequenceDirection,
  buildSequenceManifest,
  captionBox,
  critiqueVerdict,
  poseSet,
  sequencePrefix,
  sequenceSpans,
  sha256Hex,
  validateDirection,
  type BlobRef,
  type BlobStore,
  type CritiqueFinding,
  type DirectedSequence,
  type Preview,
  type PoseSet,
  type PromptImage,
  type PromptUsage,
  type RenderInput,
  type Renderer,
  type Scene,
  type SequenceManifest,
  type SequenceSpan,
  type TextModel,
  type Word,
} from "@vcp/core";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ZodType } from "zod";
import { WORKER_VERSION } from "@vcp/animation-worker/job";
import { backdropColour, backdropDiffers, extractStill, frameDiffs, hex, motionSamples } from "./frame-analysis";
import { EXAMPLE_SEQUENCE, REFERENCE_VERSION, TOOLKIT_REFERENCE } from "@vcp/animation-worker/reference";
import { CAPTION_LAYOUT } from "@vcp/renderer/props";
import { TOOLKIT_VERSION } from "@vcp/renderer/motion-version";

// 2: schema limits as descriptions, absent-pose rule, gap-covering critique frames.
// 3: pose ranges described (and clamped), handoff joins with the neighbour's source and boundary frame, parts scoped around a pinned sequence.
// 4: a shared set in the direction, measured backdrop at joins, extra critique frames in fast change.
// 5: fixed instructions in the cached system prompt, medium author effort, revisions as edits.
export const SEQUENCE_PROMPT_VERSION = 5;
export const MAX_SEQUENCE_REVISIONS = 2;
export const AUTHOR_MAX_OUTPUT_TOKENS = 64_000;
/** Planned critique frames. With MAX_MOTION_FRAMES and two neighbour stills this stays within MAX_PROMPT_IMAGES. */
export const MAX_CRITIQUE_FRAMES = 24;
/** Longest stretch, in frames (0.8 s at 30 fps), the critic may go without a sample. */
export const MAX_CRITIQUE_GAP = 24;

export interface SequenceScript {
  hook: string;
  beats: { id: string; text: string }[];
  outro: string;
  claims: { text: string; sourceUrl?: string }[];
}

export interface SequenceAuthoringInput {
  projectId: string;
  /** Owner of this creative attempt (a review request id or a trial id). */
  attemptId: string;
  title: string;
  script: SequenceScript;
  narration: { id: string; words: Word[]; durationSec: number };
  /** Timed storyboard scenes; their visuals outside authored sequences are kept. */
  scenes: Scene[];
  fps: number;
  durationFrames: number;
  seed: number;
}

export interface SequenceAuthoringDeps {
  text: TextModel;
  blob: BlobStore;
  renderer: Renderer;
  /** Build the render input for a storyboard with the given scenes. */
  renderInput(scenes: Scene[]): RenderInput;
  log?(event: AuthoringEvent): void;
  signal?: AbortSignal;
  /**
   * Called before every paid or expensive step (direction, author, preview,
   * critique). Throw to stop: the product uses it to check that the review
   * request still owns this attempt.
   */
  guard?(step: AuthoringStep): Promise<void>;
}

/**
 * An accepted neighbour a sequence must join to: its boundary poses and, when
 * available, its accepted source and the actual boundary frame. Poses alone
 * were not enough: the first real b6 redrew the pilot's puff and hull its own
 * way, so the join read as a swap.
 */
export interface HandoffSide {
  sequenceId: string;
  poses: PoseSet;
  /** Digest of the neighbour's manifest; identifies the neighbour in the attempt digest. */
  manifestDigest?: string;
  /** The neighbour's accepted TSX, so continuing objects can reuse its drawing code. */
  source?: string;
  /** Draft still of the neighbour's boundary frame (its last frame for `from`, its first for `to`). */
  frame?: { frame: number; image: BlobRef };
}

export interface Handoff {
  from?: HandoffSide;
  to?: HandoffSide;
}

/** Stable form of a handoff for digests and model context: no source text or blob keys. */
function handoffSummary(handoff: Handoff | undefined) {
  if (!handoff?.from && !handoff?.to) return undefined;
  const side = (s: HandoffSide | undefined) => s && { sequenceId: s.sequenceId, poses: s.poses, ...(s.manifestDigest ? { manifestDigest: s.manifestDigest } : {}), ...(s.frame ? { boundaryFrame: s.frame.frame } : {}) };
  return { from: side(handoff.from), to: side(handoff.to) };
}

/** The neighbours' boundary stills, labelled, for the author and the critic. */
async function handoffImages(blob: BlobStore, handoff: Handoff | undefined): Promise<PromptImage[]> {
  const images: PromptImage[] = [];
  if (handoff?.from?.frame) images.push({ mediaType: "image/jpeg", data: await blob.get(handoff.from.frame.image), label: `accepted neighbour "${handoff.from.sequenceId}", its last frame (global ${handoff.from.frame.frame}): your first frame continues this picture` });
  if (handoff?.to?.frame) images.push({ mediaType: "image/jpeg", data: await blob.get(handoff.to.frame.image), label: `accepted neighbour "${handoff.to.sequenceId}", its first frame (global ${handoff.to.frame.frame}): your last frame leads into this picture` });
  return images;
}

export type AuthoringStep = "direction" | "author" | "compile" | "preview" | "critique";

export interface AuthoringEvent {
  step: AuthoringStep;
  sequenceId?: string;
  ordinal?: number;
  outcome: "started" | "done" | "cached" | "failed";
  elapsedMs?: number;
  detail?: string;
  /** Draft preview video key, on a finished preview, so editors can watch it while authoring runs. */
  preview?: string;
  /** On a finished critique: failed criteria and the critic's summary. */
  failed?: string[];
  summary?: string;
}

export interface StepUsage extends PromptUsage {
  step: AuthoringStep;
  ordinal?: number;
}

export interface AttemptCheckpoint {
  promptVersion: number;
  sequenceId: string;
  ordinal: number;
  inputDigest: string;
  draft: SequenceAuthorDraft;
  manifest?: { ref: { key: string; digest: string }; value: SequenceManifest };
  preview?: Pick<Preview, "id" | "profile" | "startFrame" | "endFrame" | "width" | "height" | "video" | "frames">;
  diagnostics: string[];
  critique?: SequenceCritique;
  verdict: "pass" | "revise";
  failedCriteria: string[];
  usage: StepUsage[];
  elapsedMs: Partial<Record<AuthoringStep, number>>;
}

export type SequenceOutcome =
  | { status: "accepted"; sequenceId: string; checkpoint: AttemptCheckpoint; scenes: Scene[]; attempts: AttemptCheckpoint[] }
  | { status: "rejected"; sequenceId: string; attempts: AttemptCheckpoint[]; failedCriteria: string[] };

// ---------------------------------------------------------------------------
// Keys and checkpoints
// ---------------------------------------------------------------------------

function attemptPrefix(projectId: string, attemptId: string): string {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(attemptId)) throw new Error(`Invalid attempt id ${attemptId}`);
  return `${sequencePrefix(projectId)}attempts/${attemptId}/`;
}

/**
 * Project-level caches, shared by every attempt on the project. Keyed by the
 * input digest, which leaves out the attempt id, so a new review request reuses
 * the direction and every sequence already accepted for unchanged inputs.
 * Before these existed, each rerun re-authored sequences that had passed.
 */
function directionCacheKey(projectId: string, digest: string): string {
  return `${sequencePrefix(projectId)}directions/${digest}.json`;
}

export function acceptedCacheKey(projectId: string, inputDigest: string): string {
  return `${sequencePrefix(projectId)}accepted/${inputDigest}.json`;
}

async function readJson<T>(blob: BlobStore, key: string): Promise<T | undefined> {
  try {
    return JSON.parse(new TextDecoder().decode(await blob.get({ key, contentType: "application/json" }))) as T;
  } catch {
    return undefined;
  }
}

async function writeJson(blob: BlobStore, key: string, value: unknown): Promise<BlobRef> {
  return blob.put(key, new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`), "application/json");
}

/** Everything a direction depends on; a change seeds a new direction rather than reusing a stale one. */
export function directionDigest(text: TextModel, input: SequenceAuthoringInput): string {
  return sha256Hex(JSON.stringify({
    v: SEQUENCE_PROMPT_VERSION,
    model: text.capabilities?.model ?? text.id,
    script: input.script,
    words: input.narration.words.map((w) => [w.text, w.start, w.end]),
    beats: input.scenes.map((s) => [s.beatId, s.start, s.end]),
  }));
}

// ---------------------------------------------------------------------------
// Context shared by prompts
// ---------------------------------------------------------------------------

function beatText(script: SequenceScript, beatId: string): string {
  if (beatId === "hook") return script.hook;
  if (beatId === "outro") return script.outro;
  return script.beats.find((beat) => beat.id === beatId)?.text ?? "";
}

function timedBeats(input: SequenceAuthoringInput) {
  return [...input.scenes].sort((a, b) => a.start - b.start).map((scene) => ({
    beatId: scene.beatId,
    start: scene.start,
    end: scene.end,
    text: beatText(input.script, scene.beatId),
  }));
}

/** Frame span a planned sequence would occupy, using the renderer's timeline policy. */
export function plannedSpan(input: SequenceAuthoringInput, sequence: Pick<DirectedSequence, "sequenceId" | "beatIds">): SequenceSpan {
  const placeholder = { key: `${sequencePrefix(input.projectId)}planned`, digest: "0".repeat(64) };
  const scenes = input.scenes.map((scene) => sequence.beatIds.includes(scene.beatId)
    ? { ...scene, visual: { kind: "animationSequence" as const, sequenceId: sequence.sequenceId, manifest: placeholder, description: "planned" } }
    : { ...scene, visual: { kind: "type" as const } });
  const span = sequenceSpans(scenes, input.fps, input.durationFrames).find((s) => s.sequenceId === sequence.sequenceId);
  if (!span) throw new Error(`Sequence ${sequence.sequenceId} has no frames`);
  return span;
}

function captionPosition(scene: Scene | undefined): "top" | "bottom" {
  return scene?.captionPosition?.startsWith("top") ? "top" : "bottom";
}

function spanWords(input: SequenceAuthoringInput, span: SequenceSpan) {
  return input.narration.words.flatMap((word, index) => {
    const frame = Math.round(word.start * input.fps);
    return frame >= span.startFrame && frame < span.endFrame
      ? [{ i: index, w: word.text, startFrame: frame, endFrame: Math.round(word.end * input.fps) }]
      : [];
  });
}

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

const DIRECTOR_SYSTEM = `You are the art director for a 1080x1920 vertical explainer animation drawn as flat-shaded scientific SVG.
Plan continuous authored sequences that explain the narrated mechanism. Ground every visual in the approved claims; never add facts.`;

export function directionPrompt(input: SequenceAuthoringInput) {
  return {
    kind: "animation" as const,
    system: DIRECTOR_SYSTEM,
    user: `Plan the whole video as a small number of continuous sequences.

Rules
- Cover every timed beat exactly once, in order; each sequence is a contiguous run of beats (hook and outro included).
- Group beats that show one physical process so its objects keep one geometry and one visual clock across beat boundaries.
- Name persistent objects with lowerCamel or kebab ids and give each a role.
- For each sequence say what the mechanism is, how framing and scale change, and how it starts relative to the previous one (continuous, or a planned cut and its purpose).
- keyCues are the spoken words that motion must land on.
- Choose one palette (named hex colors, including "background") and short style notes covering silhouette, light direction and three depth layers.
- Define the set every sequence shares: the background (exact hex colours and gradient direction), the ground or surface and fixed props, the light direction and the baseline camera framing. Sequences keep it unless a planned cut gives a reason to change it.
- mechanismSequenceId is the sequence that shows the core physical change; it is authored first.

Title: ${input.title}`,
    context: {
      step: "direction",
      claims: input.script.claims,
      beats: timedBeats(input).map((b) => ({ ...b, startSec: b.start, endSec: b.end })),
    },
  };
}

/**
 * Everything that is the same for every sequence of every video lives in the
 * system prompt, which the adapter caches; per-sequence text goes in the user
 * message after it.
 */
const AUTHOR_SYSTEM = `You write one Remotion sequence as a pure TSX module that draws an explanatory SVG animation for a vertical 1080x1920 video.
You follow the module contract exactly, keep motion tied to named narration cues, and keep caption boxes clear of key geometry.

Return
- cues: bind each motion beat to a narration word by its global index i and edge (start/end), with an optional offset of -30..30 frames for anticipation or follow-through. Cue frames must land inside the sequence. Read them in the module with cueFrame(cues, name).
- poses: the start and end pose of each object visible at that edge (design coordinates of its key geometry; width, height and scale above 0). Leave out an object that is absent at an edge. Neighbouring sequences use them to join.
- source: the complete module (on a revision, see the revision instructions).
- description: one sentence for editors.

Set
- The user message gives the set every sequence of the video shares; do not redesign it.
- Draw the background exactly as the set describes, as the bottom layer, outside any camera transform, so it is identical at every join. Keep the ground and fixed props at the same size unless the whole world moves under one camera transform.

Picture
- Show the mechanism so it reads with captions hidden: a recognizable silhouette, materials distinguishable by shape and position, and framing that moves attention to the active material.
- Motion: build up gradually, make the main action perceptibly faster, then follow through and settle. Keep one clock and stable object coordinates across the internal beat boundaries.
- Keep key geometry and any labels out of each beat's captionBox (captions are drawn on top by the template). Prefer no text labels.

Revisions
- A revision keeps what works and fixes every finding marked revise; describe the change in revisionNotes.
- Return edits to the previous source: each find is exact text copied from it (long enough to occur once), each replace its new text. Leave source empty. Return cues and poses in full, as they should be after the change.
- Rewrite the whole module in source (with no edits) only when the user message asks for a rewrite.

Module contract and toolkit
${TOOLKIT_REFERENCE}

Example of the module shape (a different topic; do not copy its picture):
\`\`\`tsx
${EXAMPLE_SEQUENCE}
\`\`\``;

/** Writing code reasons a lot; medium effort keeps most of the quality for much less output. */
export const AUTHOR_EFFORT = "medium" as const;

export interface AuthorContext {
  input: SequenceAuthoringInput;
  direction: SequenceDirection;
  sequence: DirectedSequence;
  span: SequenceSpan;
  previous?: { draft: SequenceAuthorDraft; findings: CritiqueFinding[]; diagnostics: string[] };
  handoff?: Handoff;
  /** On a revision: edit the previous source (default), or rewrite it because these edits did not apply. */
  rewrite?: { reason: string };
}

function handoffText(handoff: Handoff | undefined): string {
  if (!handoff?.from && !handoff?.to) return "";
  const lines = ["", "", "Joins (the neighbouring sequences are already accepted; context.handoff has their poses in design coordinates, and the attached images show their boundary frames)"];
  if (handoff.from) lines.push(`- Start where "${handoff.from.sequenceId}" ends: your local frame 0 must look like its last frame (the image labelled with its name), with the same objects, shapes, colours and positions, unless the direction plans a cut. Change from there.`);
  if (handoff.to) lines.push(`- End where "${handoff.to.sequenceId}" starts: your last frame must look like its first frame, so it picks up without a jump.`);
  lines.push("- Draw continuing objects with the neighbour's own drawing code below (copy its constants, paths and helper components and adapt them), not a new design of the same object.");
  for (const side of [handoff.from, handoff.to]) {
    if (side?.source) lines.push("", `Accepted source of "${side.sequenceId}":`, "```tsx", side.source, "```");
  }
  return lines.join("\n");
}

export function authorPrompt({ input, direction, sequence, span, previous, handoff, rewrite }: AuthorContext) {
  const byBeat = new Map(input.scenes.map((scene) => [scene.beatId, scene]));
  const beats = span.beats.map((beat) => ({
    id: beat.beatId,
    text: beatText(input.script, beat.beatId),
    localStart: beat.start - span.startFrame,
    localEnd: beat.end - span.startFrame,
    captionBox: captionBox(captionPosition(byBeat.get(beat.beatId)), CAPTION_LAYOUT),
  }));
  const revision = previous
    ? `

This is a revision. ${rewrite ? `Your edits did not apply (${rewrite.reason}). Rewrite the whole module in source and return no edits.` : "Return edits to the previous source and leave source empty."}
${previous.diagnostics.length ? `Compiler/validator diagnostics from the previous source:\n${previous.diagnostics.map((d) => `- ${d}`).join("\n")}\n` : ""}${previous.findings.length ? `Critique findings (global frames; subtract ${span.startFrame} for local frames):\n${previous.findings.map((f) => `- [${f.verdict}] ${f.criterion} @${f.frame}: ${f.observed}${f.change ? ` -> ${f.change}` : ""}`).join("\n")}\n` : ""}
Previous source:
\`\`\`tsx
${previous.draft.source}
\`\`\``
    : "";
  return {
    kind: "animation" as const,
    // High-effort reasoning plus a full TSX module overran 32K on the first real run.
    maxOutputTokens: AUTHOR_MAX_OUTPUT_TOKENS,
    effort: AUTHOR_EFFORT,
    system: AUTHOR_SYSTEM,
    user: `Author sequence "${sequence.sequenceId}" covering beats ${span.beatIds.join(", ")}.
It plays for ${span.endFrame - span.startFrame} frames at ${input.fps} fps (global frames ${span.startFrame}-${span.endFrame - 1}); local frame 0 is global frame ${span.startFrame}.

Set (shared by every sequence; do not redesign it)
${direction.set}${handoffText(handoff)}${revision}`,
    context: {
      step: "author",
      claims: input.script.claims,
      style: { notes: direction.styleNotes, palette: direction.palette },
      set: direction.set,
      sequence,
      neighbours: direction.sequences.filter((s) => s.sequenceId !== sequence.sequenceId).map((s) => ({ sequenceId: s.sequenceId, beatIds: s.beatIds, mechanism: s.mechanism })),
      beats,
      words: spanWords(input, span),
      ...(handoffSummary(handoff) ? { handoff: handoffSummary(handoff) } : {}),
    },
  };
}

const CRITIC_SYSTEM = `You are a strict editorial reviewer of explainer animation for vertical video. You judge only what the frames show.

The images are draft frames (540x960, captions drawn by the template) from one sequence, in time order. Each is labelled with its global frame, time, beat and the cue it samples.
They sample cue onsets, both sides of each internal beat boundary, points in between so that no long stretch goes unseen, follow-through a few frames after cues, and frames labelled "fast change" in the middle of the fastest change between other samples. Judge motion from what changes between consecutive frames; a run of samples where nothing changes is a hold, which needs a purpose.

Give one finding per criterion at least (more where useful), each with the exact global frame it refers to, what you observe, the concrete change you want (empty when it passes), and pass or revise:
- mechanism: with captions ignored, the physical steps in the plan are distinguishable in order, and each happens at its cue.
- art: the subject reads as itself at phone size; materials stay distinguishable by shape and position; clear silhouette and depth; framing directs attention to the active material.
- continuity: geometry, material identities and developing state carry across the beat boundaries; no blank frames, reset poses or accidental jumps. The background and the shared set stay the same, and fixed props keep their size unless the whole picture moves together.
- motion: build-up accumulates over time, the main action is visibly faster, there is an identifiable origin, and follow-through settles; camera moves keep the point of interest.
- delivery: captions are legible and do not cover key geometry; nothing is cropped or off-canvas that matters. The template times captions to the spoken words, which can start after a beat boundary; do not judge caption timing or wording.
Pass a criterion only when the frames show it. Do not ask for facts beyond the claims.`;

export interface CritiqueContext {
  input: SequenceAuthoringInput;
  sequence: DirectedSequence;
  span: SequenceSpan;
  manifest: SequenceManifest;
  frames: { frame: number; timeSec: number; label: string }[];
  previousFindings: CritiqueFinding[];
  handoff?: Handoff;
  /** The direction's shared set. */
  set?: string;
}

export function critiquePrompt({ input, sequence, span, manifest, frames, previousFindings, handoff, set }: CritiqueContext) {
  return {
    kind: "animation" as const,
    system: CRITIC_SYSTEM,
    user: `Review sequence "${sequence.sequenceId}", global frames ${span.startFrame}-${span.endFrame - 1}. No stretch longer than ${(MAX_CRITIQUE_GAP / input.fps).toFixed(1)}s goes unseen between samples.${handoff?.from || handoff?.to ? `
Joins: the first image(s), labelled "accepted neighbour", are boundary frames of the accepted neighbouring sequences, not part of this draft. Under continuity, compare them with this draft's first and last frames: the same background, objects, shapes, colours and positions should carry across the join unless the plan names a cut. Judge the other criteria only on this draft's frames.` : ""}`,
    context: {
      step: "critique",
      claims: input.script.claims,
      plan: { mechanism: sequence.mechanism, framing: sequence.framing, keyCues: sequence.keyCues, ...(set ? { set } : {}) },
      beats: span.beats.map((b) => ({ id: b.beatId, startFrame: b.start, endFrame: b.end, text: beatText(input.script, b.beatId) })),
      cues: manifest.cues.map((c) => ({ name: c.name, frame: c.frame, word: input.narration.words[c.word]?.text })),
      frames,
      previousFindings,
      ...(handoffSummary(handoff) ? { handoff: handoffSummary(handoff) } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Frame sampling
// ---------------------------------------------------------------------------

/** Cue onsets, follow-through, beat boundaries and the ends, bounded and in order. */
export function critiqueFrames(span: SequenceSpan, cues: readonly { name: string; frame: number }[], max = MAX_CRITIQUE_FRAMES) {
  const labels = new Map<number, string[]>();
  const inSpan = (frame: number) => frame >= span.startFrame && frame < span.endFrame;
  const add = (frame: number, label: string) => {
    if (!inSpan(frame)) return;
    labels.set(frame, [...(labels.get(frame) ?? []), label]);
  };
  add(span.startFrame, "sequence start");
  add(span.endFrame - 1, "settled end");
  for (const beat of span.beats.slice(1)) {
    add(beat.start - 1, `before ${beat.beatId}`);
    add(beat.start, `${beat.beatId} starts`);
  }
  for (const cue of cues) add(cue.frame, `cue ${cue.name}`);
  const sorted = () => [...labels.keys()].sort((a, b) => a - b);

  // Coverage: the pilot's first critic never saw a 1.3 s dead hold between two
  // cues 49 frames apart. Split the widest gap until none exceeds MAX_CRITIQUE_GAP.
  for (;;) {
    const frames = sorted();
    if (frames.length >= max) break;
    let widest = 0;
    let at = -1;
    for (let i = 1; i < frames.length; i++) {
      const gap = frames[i]! - frames[i - 1]!;
      if (gap > widest) [widest, at] = [gap, i];
    }
    if (widest <= MAX_CRITIQUE_GAP) break;
    add(Math.round((frames[at - 1]! + frames[at]!) / 2), "between");
  }
  // Follow-through after each cue, where it is not already near a sampled frame.
  for (const cue of cues) {
    const frame = cue.frame + 6;
    if (labels.size >= max) break;
    if (inSpan(frame) && !sorted().some((f) => Math.abs(f - frame) < 3)) add(frame, `${cue.name} +6`);
  }

  let frames = sorted();
  // Over budget only when required frames alone exceed it: keep every other one, plus the end.
  if (frames.length > max) frames = frames.filter((_, index) => index % 2 === 0 || index === frames.length - 1);
  return frames.map((frame) => ({ frame, label: labels.get(frame)!.join(", ") }));
}

function beatOf(span: SequenceSpan, frame: number): string {
  return span.beats.find((beat) => frame >= beat.start && frame < beat.end)?.beatId ?? span.beatIds.at(-1)!;
}

// ---------------------------------------------------------------------------
// Direction
// ---------------------------------------------------------------------------

export async function directSequences(deps: SequenceAuthoringDeps, input: SequenceAuthoringInput): Promise<{ direction: SequenceDirection; usage: StepUsage[]; cached: boolean }> {
  const key = `${attemptPrefix(input.projectId, input.attemptId)}direction.json`;
  const digest = directionDigest(deps.text, input);
  const shared = directionCacheKey(input.projectId, digest);
  for (const candidate of [key, shared]) {
    const saved = await readJson<{ digest: string; direction: SequenceDirection; usage: StepUsage[] }>(deps.blob, candidate);
    const parsed = saved?.digest === digest ? SequenceDirection.safeParse(saved.direction) : undefined;
    if (parsed?.success) {
      deps.log?.({ step: "direction", outcome: "cached" });
      if (candidate !== key) await writeJson(deps.blob, key, saved);
      // Usage was paid by the attempt that made it.
      return { direction: parsed.data, usage: candidate === key ? saved!.usage : [], cached: true };
    }
  }
  const usage: StepUsage[] = [];
  await deps.guard?.("direction");
  const started = Date.now();
  deps.log?.({ step: "direction", outcome: "started" });
  const direction = await deps.text.generate(SequenceDirection, {
    ...directionPrompt(input),
    signal: deps.signal,
    onUsage: (u) => usage.push({ ...u, step: "direction" }),
  });
  validateDirection(direction, timedBeats(input).map((beat) => beat.beatId));
  await writeJson(deps.blob, key, { digest, direction, usage });
  await writeJson(deps.blob, shared, { digest, direction, usage });
  deps.log?.({ step: "direction", outcome: "done", elapsedMs: Date.now() - started });
  return { direction, usage, cached: false };
}

// ---------------------------------------------------------------------------
// Author / preview / critique loop for one sequence
// ---------------------------------------------------------------------------

function isRepairableWorkerError(error: unknown): error is Error & { diagnostics?: { message: string; line?: number }[] } {
  return error instanceof Error && error.name === "SequenceWorkerError" && (error as { repairable?: boolean }).repairable === true;
}

export interface LoopOptions {
  /** Restrict to a subset of beats for a pilot; must match a directed sequence or replace its beats. */
  beatIds?: string[];
  sequenceId?: string;
  maxRevisions?: number;
  /** Poses of accepted neighbours; part of the input digest. */
  handoff?: Handoff;
}

/**
 * Run the bounded loop for one sequence. Returns the accepted checkpoint and the
 * storyboard scenes that reference it, or the rejected attempts with failed criteria.
 * A rejected draft is never promoted.
 */
export async function authorSequence(
  deps: SequenceAuthoringDeps,
  input: SequenceAuthoringInput,
  direction: SequenceDirection,
  options: LoopOptions = {},
): Promise<SequenceOutcome> {
  const directed = direction.sequences.find((s) => s.sequenceId === (options.sequenceId ?? direction.mechanismSequenceId));
  if (!directed) throw new Error(`Sequence ${options.sequenceId} is not in the direction`);
  const sequence: DirectedSequence = options.beatIds ? { ...directed, beatIds: options.beatIds } : directed;
  const span = plannedSpan(input, sequence);
  const maxRevisions = options.maxRevisions ?? MAX_SEQUENCE_REVISIONS;
  const prefix = `${attemptPrefix(input.projectId, input.attemptId)}${sequence.sequenceId}/`;
  const inputDigest = sha256Hex(JSON.stringify({
    v: SEQUENCE_PROMPT_VERSION,
    reference: REFERENCE_VERSION,
    toolkit: TOOLKIT_VERSION,
    worker: WORKER_VERSION,
    model: deps.text.capabilities?.model ?? deps.text.id,
    direction: directionDigest(deps.text, input),
    sequence,
    span: [span.startFrame, span.endFrame, span.beatIds],
    seed: input.seed,
    ...(handoffSummary(options.handoff) ? { handoff: handoffSummary(options.handoff) } : {}),
  }));
  if (!deps.text.capabilities?.images) {
    throw new Error(`${deps.text.id} cannot critique frames: the configured model does not accept image input`);
  }
  if (!deps.renderer.preview) throw new Error(`${deps.renderer.id} cannot render previews`);

  // Accepted earlier for the same inputs, possibly by another review request.
  const reused = await readJson<{ checkpoint: AttemptCheckpoint }>(deps.blob, acceptedCacheKey(input.projectId, inputDigest));
  if (reused?.checkpoint?.verdict === "pass" && reused.checkpoint.inputDigest === inputDigest && reused.checkpoint.manifest) {
    deps.log?.({ step: "critique", sequenceId: sequence.sequenceId, ordinal: reused.checkpoint.ordinal, outcome: "cached", detail: "pass (accepted earlier)" });
    // Its usage was paid by the attempt that accepted it.
    return accepted(input, sequence, reused.checkpoint, [{ ...reused.checkpoint, usage: [] }]);
  }

  const attempts: AttemptCheckpoint[] = [];
  const accept = async (checkpoint: AttemptCheckpoint) => {
    await writeJson(deps.blob, acceptedCacheKey(input.projectId, inputDigest), { checkpoint });
    return accepted(input, sequence, checkpoint, attempts);
  };
  for (let ordinal = 0; ordinal <= maxRevisions; ordinal++) {
    const checkpointKey = `${prefix}${ordinal}.json`;
    const saved = await readJson<AttemptCheckpoint>(deps.blob, checkpointKey);
    if (saved && saved.inputDigest === inputDigest && saved.promptVersion === SEQUENCE_PROMPT_VERSION) {
      deps.log?.({ step: "critique", sequenceId: sequence.sequenceId, ordinal, outcome: "cached", detail: saved.verdict });
      attempts.push(saved);
      if (saved.verdict === "pass") return accept(saved);
      continue;
    }
    const checkpoint = await runAttempt(deps, input, direction, sequence, span, ordinal, inputDigest, attempts.at(-1), `${prefix}${ordinal}-draft.json`, options.handoff);
    await writeJson(deps.blob, checkpointKey, checkpoint);
    attempts.push(checkpoint);
    if (checkpoint.verdict === "pass") return accept(checkpoint);
  }
  return { status: "rejected", sequenceId: sequence.sequenceId, attempts, failedCriteria: attempts.at(-1)?.failedCriteria ?? [] };
}

function accepted(input: SequenceAuthoringInput, sequence: DirectedSequence, checkpoint: AttemptCheckpoint, attempts: AttemptCheckpoint[]): SequenceOutcome {
  const manifest = checkpoint.manifest!;
  const scenes = input.scenes.map((scene) => sequence.beatIds.includes(scene.beatId)
    ? { ...scene, visual: { kind: "animationSequence" as const, sequenceId: sequence.sequenceId, manifest: manifest.ref, description: manifest.value.description } }
    : scene);
  return { status: "accepted", sequenceId: sequence.sequenceId, checkpoint, scenes, attempts };
}

async function timed<T>(elapsed: Partial<Record<AuthoringStep, number>>, step: AuthoringStep, run: () => Promise<T>): Promise<T> {
  const started = Date.now();
  try {
    return await run();
  } finally {
    elapsed[step] = (elapsed[step] ?? 0) + Date.now() - started;
  }
}

/** Labelled JPEG stills for the critic, in the order the preview returned them. */
export async function critiqueImages(
  blob: BlobStore,
  span: SequenceSpan,
  fps: number,
  sampled: readonly { frame: number; label: string }[],
  preview: Preview,
): Promise<{ labelled: { frame: number; timeSec: number; label: string }[]; images: PromptImage[] }> {
  const labelled = sampled.map((s) => ({ frame: s.frame, timeSec: Number((s.frame / fps).toFixed(2)), label: `frame ${s.frame} (${(s.frame / fps).toFixed(2)}s, ${beatOf(span, s.frame)}, ${s.label})` }));
  const images: PromptImage[] = [];
  for (const still of preview.frames) {
    const meta = labelled.find((l) => l.frame === still.frame)!;
    images.push({ mediaType: "image/jpeg", data: await blob.get(still.blob), label: meta.label });
  }
  return { labelled, images };
}

async function runAttempt(
  deps: SequenceAuthoringDeps,
  input: SequenceAuthoringInput,
  direction: SequenceDirection,
  sequence: DirectedSequence,
  span: SequenceSpan,
  ordinal: number,
  inputDigest: string,
  previous: AttemptCheckpoint | undefined,
  draftKey: string,
  handoff?: Handoff,
): Promise<AttemptCheckpoint> {
  const usage: StepUsage[] = [];
  const elapsedMs: Partial<Record<AuthoringStep, number>> = {};
  const log = (step: AuthoringStep, outcome: AuthoringEvent["outcome"], detail?: string, extra: Partial<AuthoringEvent> = {}) =>
    deps.log?.({ step, sequenceId: sequence.sequenceId, ordinal, outcome, elapsedMs: elapsedMs[step], detail, ...extra });
  const base = { promptVersion: SEQUENCE_PROMPT_VERSION, sequenceId: sequence.sequenceId, ordinal, inputDigest, usage, elapsedMs };

  // 1. Author (or reuse the paid draft saved before an infrastructure failure).
  const savedDraft = await readJson<{ inputDigest: string; draft: SequenceAuthorDraft; usage: StepUsage[] }>(deps.blob, draftKey);
  let draft: SequenceAuthorDraft;
  if (savedDraft?.inputDigest === inputDigest) {
    draft = SequenceAuthorDraft.parse(savedDraft.draft);
    usage.push(...savedDraft.usage);
    log("author", "cached");
  } else {
    await deps.guard?.("author");
    log("author", "started");
    const context: AuthorContext = {
      input, direction, sequence, span, handoff,
      previous: previous ? { draft: previous.draft, findings: previous.critique?.findings ?? [], diagnostics: previous.diagnostics } : undefined,
    };
    const neighbourImages = await handoffImages(deps.blob, handoff);
    const call = <T>(schema: ZodType<T>, rewrite?: { reason: string }) => deps.text.generate(schema, {
      ...authorPrompt({ ...context, rewrite }),
      ...(neighbourImages.length ? { images: neighbourImages } : {}),
      signal: deps.signal,
      onUsage: (u) => usage.push({ ...u, step: "author", ordinal }),
    });
    draft = await timed(elapsedMs, "author", async () => {
      if (!context.previous) return call(SequenceAuthorDraft);
      // A revision edits the previous source. Edits that do not apply get one
      // full rewrite in the same attempt rather than a wasted revision.
      const previousSource = context.previous.draft.source;
      const revised = await call(SequenceRevisionDraft);
      const { edits, ...rest } = revised;
      if (!edits.length && revised.source) return rest;
      try {
        return { ...rest, source: applySourceEdits(previousSource, edits) };
      } catch (error) {
        log("author", "started", `edits did not apply, rewriting: ${(error as Error).message}`);
        await deps.guard?.("author");
        const { edits: _ignored, ...full } = await call(SequenceRevisionDraft, { reason: (error as Error).message });
        if (!full.source) throw new Error(`Sequence ${sequence.sequenceId}: the rewrite returned no source`);
        return full;
      }
    });
    await writeJson(deps.blob, draftKey, { inputDigest, draft, usage: [...usage] });
    log("author", "done");
  }

  // 2. Trusted manifest assembly: keys, digests and cue frames. Errors are repairable.
  let built: ReturnType<typeof buildSequenceManifest>;
  try {
    built = buildSequenceManifest({
      projectId: input.projectId,
      sequenceId: sequence.sequenceId,
      description: draft.description,
      span,
      narration: { id: input.narration.id, words: input.narration.words },
      fps: input.fps,
      cues: draft.cues,
      poses: { start: poseSet(draft.poses.start, "start"), end: poseSet(draft.poses.end, "end") },
      style: {
        id: `${sequence.sequenceId}-style`,
        palette: Object.fromEntries(direction.palette.map((color) => [color.name, color.hex])),
        notes: direction.styleNotes.slice(0, 600),
      },
      source: draft.source,
      toolkitVersion: TOOLKIT_VERSION,
      compilerVersion: `vcp-animation-worker:${WORKER_VERSION}`,
      seed: input.seed,
    });
  } catch (error) {
    log("compile", "failed", (error as Error).message);
    return { ...base, draft, diagnostics: [(error as Error).message], verdict: "revise", failedCriteria: ["compile"] };
  }
  await deps.blob.put(built.manifest.source.key, built.sourceBytes, "text/plain; charset=utf-8");
  await deps.blob.put(built.manifestRef.key, built.manifestBytes, "application/json");
  const manifest = { ref: built.manifestRef, value: built.manifest };

  // 3. Draft preview through the isolated worker and the trusted composition.
  const scenes = input.scenes.map((scene) => sequence.beatIds.includes(scene.beatId)
    ? { ...scene, visual: { kind: "animationSequence" as const, sequenceId: sequence.sequenceId, manifest: built.manifestRef, description: draft.description } }
    : scene);
  let sampled = critiqueFrames(span, built.manifest.cues);
  let preview: Preview;
  try {
    await deps.guard?.("preview");
    log("preview", "started");
    preview = await timed(elapsedMs, "preview", () => deps.renderer.preview!(deps.renderInput(scenes), {
      profile: "draft",
      startFrame: span.startFrame,
      endFrame: span.endFrame,
      frames: sampled.map((s) => s.frame),
      signal: deps.signal,
    }));
    log("preview", "done", undefined, { preview: preview.video.key });
  } catch (error) {
    if (!isRepairableWorkerError(error)) throw error;
    const diagnostics = error.diagnostics?.length
      ? error.diagnostics.slice(0, 12).map((d) => (d.line ? `line ${d.line}: ${d.message}` : d.message))
      : [error.message];
    log("compile", "failed", diagnostics[0]);
    return { ...base, draft, manifest, diagnostics, verdict: "revise", failedCriteria: ["compile"] };
  }

  // 3b. Trusted measurements on the draft: extra frames in fast change, and the backdrop at each join.
  const measured = await measureDraft(deps, span, input.fps, sampled, preview, handoff);
  sampled = measured.sampled;
  preview = measured.preview;

  // 4. Framed critique: the critic sees the actual candidate frames on every pass.
  const { labelled, images } = await critiqueImages(deps.blob, span, input.fps, sampled, preview);
  const neighbourStills = await handoffImages(deps.blob, handoff);
  await deps.guard?.("critique");
  log("critique", "started");
  const critique = await timed(elapsedMs, "critique", () => deps.text.generate(SequenceCritique, {
    ...critiquePrompt({ input, sequence, span, manifest: built.manifest, frames: labelled, previousFindings: previous?.critique?.findings ?? [], handoff, set: direction.set }),
    images: [...neighbourStills, ...images],
    signal: deps.signal,
    onUsage: (u) => usage.push({ ...u, step: "critique", ordinal }),
  }));
  // A measured backdrop change at a join fails continuity even when the critic missed it.
  if (measured.joinFindings.length) critique.findings.push(...measured.joinFindings);
  const { verdict, failed, missing } = critiqueVerdict(critique);
  log("critique", "done", verdict, { failed: [...failed, ...missing], summary: critique.summary.slice(0, 400) });
  return {
    ...base,
    draft,
    manifest,
    preview: { id: preview.id, profile: preview.profile, startFrame: preview.startFrame, endFrame: preview.endFrame, width: preview.width, height: preview.height, video: preview.video, frames: preview.frames },
    diagnostics: [],
    critique,
    verdict,
    failedCriteria: [...failed, ...missing.map((m) => `${m} (missing)`)],
  };
}

/**
 * Measure the draft with ffmpeg. Best effort: a preview that cannot be read
 * (a fake renderer, a missing ffmpeg) keeps the planned frames and adds no join findings.
 */
async function measureDraft(
  deps: SequenceAuthoringDeps,
  span: SequenceSpan,
  fps: number,
  sampled: { frame: number; label: string }[],
  preview: Preview,
  handoff: Handoff | undefined,
): Promise<{ sampled: { frame: number; label: string }[]; preview: Preview; joinFindings: CritiqueFinding[] }> {
  const joinFindings: CritiqueFinding[] = [];
  let dir: string | undefined;
  try {
    dir = await mkdtemp(path.join(tmpdir(), "vcp-draft-"));
    const video = path.join(dir, "draft.mp4");
    await writeFile(video, await deps.blob.get(preview.video));
    const diffs = await frameDiffs(video);
    const extra = motionSamples(diffs, preview.startFrame, sampled.map((s) => s.frame));
    const frames = [...preview.frames];
    for (const frame of extra) {
      const bytes = await extractStill(video, frame - preview.startFrame);
      const key = `${preview.video.key.replace(/[^/]+$/, "")}frame-motion-${String(frame).padStart(6, "0")}.jpg`;
      frames.push({ frame, timeSec: frame / fps, blob: await deps.blob.put(key, bytes, "image/jpeg") });
    }
    frames.sort((a, b) => a.frame - b.frame);
    const nextSampled = [...sampled, ...extra.map((frame) => ({ frame, label: "fast change" }))].sort((a, b) => a.frame - b.frame);

    const join = async (side: HandoffSide | undefined, ownFrame: number, where: string) => {
      const own = frames.find((f) => f.frame === ownFrame);
      if (!side?.frame || !own) return;
      const theirs = await backdropColour(await deps.blob.get(side.frame.image));
      const mine = await backdropColour(await deps.blob.get(own.blob));
      if (!backdropDiffers(theirs, mine)) return;
      joinFindings.push({
        criterion: "continuity",
        frame: ownFrame,
        observed: `Measured: the background at the top of frame ${ownFrame} is ${hex(mine)}, but "${side.sequenceId}" ${where} has ${hex(theirs)}, so the backdrop changes at the join.`,
        change: `Draw the background exactly as in "${side.sequenceId}" (copy its background code) so the colours match at the join.`,
        verdict: "revise",
      });
    };
    await join(handoff?.from, span.startFrame, "ends with");
    await join(handoff?.to, span.endFrame - 1, "starts with");
    return { sampled: nextSampled, preview: { ...preview, frames }, joinFindings };
  } catch {
    return { sampled, preview, joinFindings };
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export { CRITIQUE_CRITERIA };
