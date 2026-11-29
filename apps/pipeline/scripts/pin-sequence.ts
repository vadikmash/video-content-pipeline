/**
 * Pin an accepted sequence (for example the reviewed pilot) into a project so
 * its Fully animated full cut reuses it instead of authoring those beats again.
 *   set -a; . ./.env; set +a
 *   tsx scripts/pin-sequence.ts <projectId> <acceptedManifest.json>
 * Reads the manifest and its source from the given path (any project's blob
 * tree), rebuilds it for the target project with the same source, cues, poses,
 * style and seed, verifies it against the project's current narration and
 * beats, and writes projects/<projectId>/animations/pinned.json. No paid calls.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  SequenceManifest,
  buildSequenceManifest,
  compositionDurationFrames,
  compositionDurationSec,
  verifySequenceManifest,
  type Scene,
} from "@vcp/core";
import { closeDb, getNarration, getProject, getScript, latestNarration } from "@vcp/db";
import { createLocalBlobStore } from "@vcp/provider-blob-local";
import { loadPins, pinnedKey } from "../src/animation/full-cut";
import { plannedSpan } from "../src/animation/sequence-author";
import { beatTimings } from "../src/stages/storyboard";

const [projectId, manifestPath] = process.argv.slice(2);
if (!projectId || !manifestPath) throw new Error("usage: pin-sequence.ts <projectId> <acceptedManifest.json>");
const blobDir = process.env.BLOB_DIR;
if (!blobDir) throw new Error("BLOB_DIR is not set");

const accepted = SequenceManifest.parse(JSON.parse(await readFile(manifestPath, "utf8")));
// The manifest lives at <root>/<key>; its source key is relative to the same root.
const root = manifestPath.slice(0, manifestPath.indexOf("/projects/"));
const source = await readFile(path.join(root, accepted.source.key), "utf8");

const project = await getProject(projectId);
if (!project) throw new Error(`project ${projectId} not found`);
const narration = (await latestNarration(projectId)) ?? undefined;
if (!narration || narration.id !== accepted.narration.id) {
  throw new Error(`The accepted sequence was authored for narration ${accepted.narration.id}; the project's latest is ${narration?.id}`);
}
const script = await getScript((await getNarration(narration.id))!.scriptId);
if (!script) throw new Error("script missing");
const scenes: Scene[] = beatTimings(script, narration.words)
  .filter((beat) => beat.end > beat.start)
  .map(({ beatId, start, end }) => ({ beatId, start, end, visual: { kind: "type" } }));
const fps = accepted.fps;
const input = {
  projectId,
  scenes,
  fps,
  durationFrames: compositionDurationFrames(compositionDurationSec(narration.durationSec, scenes.map((s) => s.end)), fps),
};
const span = plannedSpan(input as Parameters<typeof plannedSpan>[0], { sequenceId: accepted.sequenceId, beatIds: accepted.beatIds });

const built = buildSequenceManifest({
  projectId,
  sequenceId: accepted.sequenceId,
  description: accepted.description,
  span,
  narration: { id: narration.id, words: narration.words },
  fps,
  cues: accepted.cues.map(({ name, word, edge, offsetFrames }) => ({ name, word, edge, offsetFrames })),
  poses: accepted.poses,
  style: accepted.style,
  source,
  toolkitVersion: accepted.toolkitVersion,
  compilerVersion: accepted.compilerVersion,
  seed: accepted.seed,
});
verifySequenceManifest(built.manifest, { projectId, span, narration: { id: narration.id, words: narration.words }, fps });
if (built.manifest.source.digest !== accepted.source.digest) throw new Error("source digest changed while copying");
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
if (!same(built.manifest.cues, accepted.cues) || built.manifest.startFrame !== accepted.startFrame || built.manifest.endFrame !== accepted.endFrame) {
  throw new Error(`Frames differ from the accepted sequence: ${built.manifest.startFrame}-${built.manifest.endFrame} vs ${accepted.startFrame}-${accepted.endFrame}`);
}

const blob = createLocalBlobStore({ dir: path.resolve(blobDir) });
await blob.put(built.manifest.source.key, built.sourceBytes, "text/plain; charset=utf-8");
const ref = await blob.put(built.manifestRef.key, built.manifestBytes, "application/json");
const pins = (await loadPins({ blob }, projectId)).filter((pin) => pin.sequenceId !== accepted.sequenceId);
pins.push({ sequenceId: accepted.sequenceId, beatIds: accepted.beatIds, manifest: { ...ref, digest: built.manifestRef.digest } });
await blob.put(pinnedKey(projectId), new TextEncoder().encode(`${JSON.stringify({ sequences: pins }, null, 2)}\n`), "application/json");
console.log(JSON.stringify({ pinned: accepted.sequenceId, beatIds: accepted.beatIds, frames: [built.manifest.startFrame, built.manifest.endFrame], manifest: built.manifestRef.key, sourceDigest: built.manifest.source.digest }));
await closeDb();
