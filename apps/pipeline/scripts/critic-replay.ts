/**
 * Replay saved critiques on other models, to see whether a cheaper critic
 * reaches the same verdicts as the one that ran.
 *   set -a; . ./.env; set +a   (DATABASE_URL and BLOB_DIR of the project)
 *   tsx scripts/critic-replay.ts <projectId> <attemptId> <model>[,<model>...] [effort]
 * Each saved attempt with a preview is critiqued again from the same stills,
 * with the current critic prompt. Neighbour boundary stills are not replayed,
 * so joins are judged from the draft alone. Paid calls: one per attempt per
 * model. Writes critic-replay-<attemptId>.json in the attempt folder.
 */
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  SequenceCritique,
  SequenceDirection,
  compositionDurationFrames,
  compositionDurationSec,
  critiqueVerdict,
  type DirectedSequence,
  type PromptEffort,
  type Scene,
  type SequenceManifest,
} from "@vcp/core";
import { closeDb, getNarration, getProject, getScript, latestNarration } from "@vcp/db";
import { createLocalBlobStore } from "@vcp/provider-blob-local";
import { create as createAnthropic } from "@vcp/provider-llm-anthropic";
import { loadPins } from "../src/animation/full-cut";
import { critiqueFrames, critiqueImages, critiquePrompt, plannedSpan, type AttemptCheckpoint } from "../src/animation/sequence-author";
import { beatTimings } from "../src/stages/storyboard";

const [projectId, attemptId, models, effortArg] = process.argv.slice(2);
if (!projectId || !attemptId || !models) throw new Error("usage: critic-replay.ts <projectId> <attemptId> <model>[,<model>...] [effort]");
const effort = (effortArg ?? "high") as PromptEffort;
const blobDir = process.env.BLOB_DIR;
if (!blobDir) throw new Error("BLOB_DIR is not set");
const blob = createLocalBlobStore({ dir: path.resolve(blobDir) });

const project = await getProject(projectId);
if (!project) throw new Error(`project ${projectId} not found`);
const narration = await latestNarration(projectId);
if (!narration) throw new Error("no narration");
const script = await getScript((await getNarration(narration.id))!.scriptId);
if (!script) throw new Error("script missing");
await closeDb();
const fps = 30;
const scenes: Scene[] = beatTimings(script, narration.words)
  .filter((beat) => beat.end > beat.start)
  .map(({ beatId, start, end }) => ({ beatId, start, end, visual: { kind: "type" } }));
const input = {
  projectId,
  attemptId,
  title: "",
  script: { hook: script.hook, beats: script.beats.map((b) => ({ id: b.id, text: b.text })), outro: script.outro, claims: script.claims },
  narration: { id: narration.id, words: narration.words, durationSec: narration.durationSec },
  scenes,
  fps,
  durationFrames: compositionDurationFrames(compositionDurationSec(narration.durationSec, scenes.map((s) => s.end)), fps),
  seed: 0,
};

const dir = path.join(blob.dir, `projects/${projectId}/animations/attempts/${attemptId}`);
// Directions from before prompt version 4 have no shared set.
const direction = SequenceDirection.partial({ set: true }).parse(JSON.parse(await readFile(path.join(dir, "direction.json"), "utf8")).direction);
const pins = await loadPins({ blob }, projectId);

/** The directed sequence, scoped as the full cut scopes a part split off around a pin. */
async function sequenceFor(id: string, beatIds: string[]): Promise<DirectedSequence> {
  const own = direction.sequences.find((s) => s.sequenceId === id);
  if (own && own.beatIds.join() === beatIds.join()) return own;
  const parent = direction.sequences.find((s) => beatIds.every((b) => s.beatIds.includes(b)))!;
  const notes: string[] = [];
  for (const pin of pins) {
    const value = JSON.parse(new TextDecoder().decode(await blob.get({ key: pin.manifest.key, contentType: "application/json" }))) as SequenceManifest;
    const pinIndex = input.scenes.findIndex((s) => s.beatId === value.beatIds[0]);
    const first = input.scenes.findIndex((s) => s.beatId === beatIds[0]);
    if (pinIndex + value.beatIds.length === first) notes.push(`It follows the accepted sequence for ${value.beatIds.join(", ")}, which already shows: ${value.description}. Continue from its end state; do not repeat its events.`);
    if (first + beatIds.length === pinIndex) notes.push(`It leads into the accepted sequence for ${value.beatIds.join(", ")}, which will show: ${value.description}. Set it up; do not show its events early.`);
  }
  return { ...parent, sequenceId: id, beatIds, mechanism: `${parent.mechanism} This part covers only beats ${beatIds.join(", ")}. ${notes.join(" ")}` };
}

const checkpoints: AttemptCheckpoint[] = [];
for (const entry of await readdir(dir, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  for (const file of (await readdir(path.join(dir, entry.name))).filter((f) => /^\d+\.json$/.test(f)).sort()) {
    const checkpoint = JSON.parse(await readFile(path.join(dir, entry.name, file), "utf8")) as AttemptCheckpoint;
    if (checkpoint.preview && checkpoint.critique && checkpoint.manifest) checkpoints.push(checkpoint);
  }
}

const results: unknown[] = [];
for (const modelId of models.split(",")) {
  const model = createAnthropic({ env: process.env, options: { model: modelId, effort }, blob });
  await Promise.all(checkpoints.map(async (checkpoint) => {
    const manifest = checkpoint.manifest!.value;
    const sequence = await sequenceFor(checkpoint.sequenceId, manifest.beatIds);
    const span = plannedSpan(input, sequence);
    const planned = new Map(critiqueFrames(span, manifest.cues).map((f) => [f.frame, f.label]));
    const sampled = checkpoint.preview!.frames.map((f) => ({ frame: f.frame, label: planned.get(f.frame) ?? "between" }));
    const { labelled, images } = await critiqueImages(blob, span, fps, sampled, checkpoint.preview as Parameters<typeof critiqueImages>[4]);
    const usage: unknown[] = [];
    const started = Date.now();
    try {
      const critique = await model.generate(SequenceCritique, {
        ...critiquePrompt({ input, sequence, span, manifest, frames: labelled, previousFindings: [], set: direction.set }),
        images,
        effort,
        onUsage: (u) => usage.push(u),
      });
      const failed = (c: SequenceCritique) => [...new Set(c.findings.filter((f) => f.verdict === "revise").map((f) => f.criterion))].sort();
      const row = {
        model: modelId,
        sequenceId: checkpoint.sequenceId,
        ordinal: checkpoint.ordinal,
        original: { verdict: checkpoint.verdict, failed: failed(checkpoint.critique!) },
        replay: { verdict: critiqueVerdict(critique), failed: failed(critique) },
        seconds: Math.round((Date.now() - started) / 1000),
        usage,
        critique,
      };
      results.push(row);
      console.log(JSON.stringify({ ...row, critique: critique.summary }));
    } catch (error) {
      results.push({ model: modelId, sequenceId: checkpoint.sequenceId, ordinal: checkpoint.ordinal, error: (error as Error).message, usage });
      console.log(JSON.stringify({ model: modelId, sequenceId: checkpoint.sequenceId, ordinal: checkpoint.ordinal, error: (error as Error).message }));
    }
  }));
}
await writeFile(path.join(dir, `critic-replay-${models.replace(/,/g, "+")}-${effort}.json`), `${JSON.stringify(results, null, 2)}\n`);
