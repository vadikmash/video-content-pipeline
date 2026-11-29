import {
  AnimationDraft,
  validateAnimationStructure,
  type Narration,
  type VectorAnimation,
} from "@vcp/core";
import type { BeatTiming } from "./storyboard";

/**
 * Resolution of v1 per-beat vector drafts. New Fully animated work is authored
 * as sequences (`./sequences.ts`); saved v1 boards still render.
 */
export function resolveAnimation(
  draft: AnimationDraft,
  scene: BeatTiming,
  narration: Narration,
): VectorAnimation {
  validateAnimationStructure(draft);
  const tracks = draft.tracks.map((track) => {
    let previous = -1;
    const keyframes = track.keyframes.map((anchor) => {
      const word = narration.words[anchor.word];
      if (!word || word.start < scene.start || word.end > scene.end)
        throw new Error(`Motion anchor is outside beat ${scene.beatId}`);
      const time = word[anchor.edge];
      if (time <= previous)
        throw new Error(`Motion anchors must increase in beat ${scene.beatId}`);
      previous = time;
      return { time, value: anchor.value };
    });
    return { nodeId: track.nodeId, property: track.property, keyframes };
  });
  if (
    !tracks.some(
      (track) =>
        track.property !== "opacity" &&
        track.keyframes.some(
          (frame) => frame.value !== track.keyframes[0]!.value,
        ),
    )
  ) {
    throw new Error(
      `Beat ${scene.beatId} needs motion that illustrates the narration`,
    );
  }
  return {
    version: 1,
    description: draft.description,
    nodes: draft.nodes,
    tracks,
  };
}
