/**
 * Model-facing schemas for authored sequences: the direction pass over the
 * whole script, one sequence's authored result, and a framed visual critique.
 * Records are expressed as arrays so strict structured-output schemas stay closed;
 * trusted code converts them to the manifest's shapes.
 */
import { z } from "zod";
import { CueBinding, MAX_CUE_OFFSET_FRAMES, MAX_SEQUENCE_SOURCE_BYTES, ObjectPose, type PoseSet } from "./animation";

const SequenceId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).describe("Lowercase letters, digits and hyphens, at most 64 characters.");
const ObjectId = z.string().regex(/^[a-z][a-zA-Z0-9-]{0,47}$/).describe("Starts with a lowercase letter; letters, digits and hyphens, at most 48 characters.");
const ColorName = z.string().regex(/^[a-z][a-zA-Z0-9]{0,31}$/).describe("camelCase, at most 32 characters.");

export const DirectedSequence = z.object({
  sequenceId: SequenceId,
  /** Contiguous timed beats, in script order. */
  beatIds: z.array(z.string().min(1)).min(1).max(12),
  mechanism: z.string().min(1).max(500).describe("At most 500 characters."),
  objects: z.array(z.object({ id: ObjectId, role: z.string().min(1).max(200).describe("At most 200 characters.") })).max(12),
  framing: z.string().min(1).max(400).describe("At most 400 characters."),
  /** How this sequence starts relative to the previous one: continuous, or a planned cut with its purpose. */
  transitionIn: z.string().min(1).max(300).describe("At most 300 characters."),
  keyCues: z.array(z.string().min(1).max(80).describe("At most 80 characters.")).max(12),
});
export type DirectedSequence = z.infer<typeof DirectedSequence>;

export const SequenceDirection = z.object({
  styleNotes: z.string().min(1).max(600).describe("At most 600 characters."),
  palette: z.array(z.object({ name: ColorName, hex: z.string().regex(/^#[0-9a-fA-F]{6}$/).describe("#rrggbb") })).min(2).max(16).describe("2 to 16 colors."),
  /**
   * The set every sequence shares unless a cut is planned. Without it each
   * sequence drew its own backdrop, and the background changed at a join.
   */
  set: z.string().min(1).max(500).describe("At most 500 characters. The background (exact hex colours and gradient direction), the ground or surface and fixed props, the light direction, and the baseline camera framing that every sequence keeps."),
  sequences: z.array(DirectedSequence).min(1).max(12),
  /** The sequence that defines the mechanism; authored first. */
  mechanismSequenceId: SequenceId,
});
export type SequenceDirection = z.infer<typeof SequenceDirection>;

/** Every timed beat belongs to exactly one sequence, sequences are contiguous and in order. */
export function validateDirection(direction: SequenceDirection, timedBeatIds: readonly string[]): void {
  const flat = direction.sequences.flatMap((sequence) => sequence.beatIds);
  if (flat.length !== timedBeatIds.length || flat.some((beat, index) => beat !== timedBeatIds[index])) {
    throw new Error(`Direction must cover beats ${timedBeatIds.join(", ")} once each, in order; got ${flat.join(", ")}`);
  }
  const ids = new Set<string>();
  for (const sequence of direction.sequences) {
    if (ids.has(sequence.sequenceId)) throw new Error(`Sequence ${sequence.sequenceId} appears twice`);
    ids.add(sequence.sequenceId);
  }
  if (!ids.has(direction.mechanismSequenceId)) throw new Error(`Mechanism sequence ${direction.mechanismSequenceId} is not in the direction`);
}

// Ranges match ObjectPose; strict schemas drop min/max, so they are stated here.
export const PoseEntry = z.object({
  id: ObjectId,
  x: z.number().describe("Design x of the object's centre, from -1920 to 3000."),
  y: z.number().describe("Design y of the object's centre, from -1920 to 3840."),
  width: z.number().describe("Above 0, at most 4000; objects wider than that use 4000."),
  height: z.number().describe("Above 0, at most 4000; objects taller than that use 4000."),
  scale: z.number().describe("Above 0, at most 10."),
  rotate: z.number().describe("Degrees, from -360 to 360."),
});
export type PoseEntry = z.infer<typeof PoseEntry>;

// Strict structured-output schemas drop length and range keywords, so each
// limit is also stated in a description the model sees.
export const SequenceAuthorDraft = z.object({
  description: z.string().min(1).max(300).describe("One sentence for editors, at most 300 characters."),
  cues: z.array(z.object({
    name: CueBinding.shape.name.describe("camelCase identifier starting with a lowercase letter, at most 32 characters."),
    word: z.number().int().nonnegative().describe("Global narration word index."),
    edge: z.enum(["start", "end"]),
    offsetFrames: z.number().int().min(-MAX_CUE_OFFSET_FRAMES).max(MAX_CUE_OFFSET_FRAMES)
      .describe(`Integer from -${MAX_CUE_OFFSET_FRAMES} to ${MAX_CUE_OFFSET_FRAMES}.`),
  })).min(1).max(32).describe("1 to 32 cues."),
  poses: z.object({
    start: z.array(PoseEntry).min(1).max(24).describe("1 to 24 objects visible at the first frame."),
    end: z.array(PoseEntry).min(1).max(24).describe("1 to 24 objects visible at the last frame."),
  }),
  /** Complete TSX module: imports only from "react" and "@vcp/motion", one default export. */
  source: z.string().min(1).max(MAX_SEQUENCE_SOURCE_BYTES).describe(`Complete TSX module, at most ${MAX_SEQUENCE_SOURCE_BYTES} characters.`),
  /** What changed from the previous attempt and why; empty on the first attempt. */
  revisionNotes: z.string().max(1200).describe("At most 1200 characters; empty on the first attempt."),
});
export type SequenceAuthorDraft = z.infer<typeof SequenceAuthorDraft>;

/** One exact search-and-replace on the previous source. */
export const SourceEdit = z.object({
  find: z.string().min(1).max(4000).describe("Exact text copied from the previous source, at most 4000 characters, long enough to occur exactly once."),
  replace: z.string().max(8000).describe("Replacement text, at most 8000 characters; empty deletes the found text."),
});
export type SourceEdit = z.infer<typeof SourceEdit>;

/**
 * A revision returns edits to the previous source instead of the whole module,
 * so a fix pays for the changed lines, not a rewrite. `source` stays empty
 * unless the author rewrites the module; the pipeline applies the edits.
 */
export const SequenceRevisionDraft = SequenceAuthorDraft.extend({
  source: z.string().max(MAX_SEQUENCE_SOURCE_BYTES).describe(`Empty when edits are given; otherwise the complete rewritten TSX module, at most ${MAX_SEQUENCE_SOURCE_BYTES} characters.`),
  edits: z.array(SourceEdit).max(40).describe("0 to 40 edits applied in order to the previous source; each find must occur exactly once in the source as edited so far."),
});
export type SequenceRevisionDraft = z.infer<typeof SequenceRevisionDraft>;

/** Apply edits in order. Throws naming the first edit whose text is missing or ambiguous. */
export function applySourceEdits(source: string, edits: readonly SourceEdit[]): string {
  let out = source;
  edits.forEach((edit, index) => {
    const at = out.indexOf(edit.find);
    if (at < 0) throw new Error(`edit ${index + 1}: find text not in the source: ${JSON.stringify(edit.find.slice(0, 80))}`);
    if (out.indexOf(edit.find, at + 1) >= 0) throw new Error(`edit ${index + 1}: find text occurs more than once: ${JSON.stringify(edit.find.slice(0, 80))}`);
    out = out.slice(0, at) + edit.replace + out.slice(at + edit.find.length);
  });
  return out;
}

/**
 * An all-zero size means "not on screen at this edge" (the first real draft
 * wrote absent objects that way); such entries are left out. Any other invalid
 * pose names its object so the author can fix it.
 */
export function poseSet(entries: readonly PoseEntry[], edge = "pose"): PoseSet {
  const out: PoseSet = {};
  for (const { id, ...pose } of entries) {
    if (out[id]) throw new Error(`${edge} pose for ${id} appears twice`);
    if (pose.width === 0 && pose.height === 0 && pose.scale === 0) continue;
    // Poses only guide joins between sequences. An oversized backdrop (the first
    // real hook gave a pan 4000+ wide) is clamped instead of failing a paid attempt.
    const clamp = (v: number, lo: number, hi: number) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : v);
    const parsed = ObjectPose.safeParse({
      x: clamp(pose.x, -1920, 3000),
      y: clamp(pose.y, -1920, 3840),
      width: pose.width > 0 ? Math.min(pose.width, 4000) : pose.width,
      height: pose.height > 0 ? Math.min(pose.height, 4000) : pose.height,
      scale: pose.scale > 0 ? Math.min(pose.scale, 10) : pose.scale,
      rotate: clamp(pose.rotate, -360, 360),
    });
    if (!parsed.success) {
      throw new Error(`${edge} pose for ${id}: ${parsed.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`).join("; ")}`);
    }
    out[id] = parsed.data;
  }
  return out;
}

export const CRITIQUE_CRITERIA = ["mechanism", "art", "continuity", "motion", "delivery"] as const;
export type CritiqueCriterion = (typeof CRITIQUE_CRITERIA)[number];

export const CritiqueFinding = z.object({
  criterion: z.enum(CRITIQUE_CRITERIA),
  /** Global composition frame the observation refers to. */
  frame: z.number().int().nonnegative(),
  observed: z.string().min(1).max(500).describe("At most 500 characters."),
  change: z.string().max(500).describe("At most 500 characters."),
  verdict: z.enum(["pass", "revise"]),
});
export type CritiqueFinding = z.infer<typeof CritiqueFinding>;

export const SequenceCritique = z.object({
  findings: z.array(CritiqueFinding).min(CRITIQUE_CRITERIA.length).max(24).describe("At least one finding per criterion, at most 24 in all."),
  summary: z.string().min(1).max(800).describe("At most 800 characters."),
});
export type SequenceCritique = z.infer<typeof SequenceCritique>;

/** A sequence passes only when every criterion has a finding and none asks for revision. */
export function critiqueVerdict(critique: SequenceCritique): { verdict: "pass" | "revise"; failed: CritiqueCriterion[]; missing: CritiqueCriterion[] } {
  const missing = CRITIQUE_CRITERIA.filter((criterion) => !critique.findings.some((finding) => finding.criterion === criterion));
  const failed = CRITIQUE_CRITERIA.filter((criterion) => critique.findings.some((finding) => finding.criterion === criterion && finding.verdict === "revise"));
  return { verdict: failed.length || missing.length ? "revise" : "pass", failed, missing };
}
