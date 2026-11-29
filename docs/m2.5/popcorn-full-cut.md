# Popcorn full cut (M2.5 slice 4)

Slice 4 runs the whole Fully animated cut through the product entry points, reusing the pinned b3–b5 pilot from [trial a2](popcorn-pilot-a2.md). **Status: no full cut accepted yet.** Three paid attempts each ended with one sequence rejected. Each rejection traced back to a cause in the pipeline, not in this one video, and the fixes below target those causes.

## What works

- **Both entry points.** A new Fully animated project and Regenerate animation on a reviewed project run the same loop (`planAuthoredScenes`). A dry run with the fake model went through the real worker to video review: 1080×1920, 30 fps, 33.5 s, with audio.
- **Cancellation.** Releasing the gate stopped a run within about 14 s. In-flight model calls were aborted, and nothing retried.
- **Duplicate delivery.** A second event for the same request queued behind the first, then finished without model calls.
- **Failure path.** A rejected cut releases the gate with a message naming the sequence and its failed criteria. The previous video stays in review.
- **Joins.** A sequence that joins an accepted neighbour gets the neighbour's source and its boundary still. By attempt 3, every join the critic judged passed on shape and position.

## Attempts

| Attempt | Request | Outcome | Cost |
| --- | --- | --- | --- |
| 1 | `97e693ef` | Cancelled after the first critiques. Split-off sequences inherited the whole b1–b6 plan, so the critic asked b6 to show the pop again. | ≈$1.30 |
| 2 | `ba4094bd` | b1–b2 accepted. b6 was rejected: it redrew the pilot's puff and hull in its own way, so the join read as a swap. The hook failed to compile twice on an undescribed pose limit. | ≈$5.34 |
| 3 | `9721df57` | `kernel-anatomy` (b1–b2) accepted. b6 was rejected on small timing issues: shards started 6 frames after their cue, a 0.37 s hold, and a heat bar that changed size by itself. The hook was not accepted. b7–outro never started. | ≈$5.31 |

The fixes for attempts 1 and 2 are commits a7ee43b, 47d1062 and acc755d (scoped split-offs, described and clamped pose ranges, neighbour source and boundary stills).

## Pipeline causes found in attempt 3, and their fixes

| Cause | Evidence | Fix |
| --- | --- | --- |
| Accepted sequences were thrown away on every new request. Checkpoints were keyed by request, and so were the direction and the seed. | Attempt 3 re-authored b1–b2, which attempt 2 had already accepted. | The direction and accepted sequences are cached per project, keyed by input digest (`animations/directions/`, `animations/accepted/`). The seed comes from the narration. A new request with unchanged inputs reuses them at no cost. |
| Sequences kept spending after the cut was already rejected. | After b6 was rejected, the hook ran two more paid revisions. | A rejection aborts the sequences in flight and stops new ones. Their accepted siblings stay cached. |
| Each sequence drew its own backdrop, and the critic did not compare backgrounds. | The background changed from warm dark to navy at frame 384 (b1–b2 into the pilot), yet the critic called the join an exact match. b6's heat bar changed size on its own. | The direction defines a shared `set`: background colours, ground, light and baseline camera. Authors draw it outside the camera and keep fixed props steady, and the critic checks it. Trusted code measures the backdrop colour at each join and fails continuity on a mismatch. Replayed on attempt 3, it flags `#1b1722` vs `#1a2131` at 383/384 and passes b6's real match at 715/716. |
| The critic judged fast moves from frames it never saw. | The hook failed on a zoom between samples 116 and 128, with "no frame near 122 sampled". | After the preview, trusted code measures frame-to-frame change and adds up to 6 frames, labelled "fast change", in the middle of the largest unseen change. Replayed on the hook, it adds frame 121. Planned frames drop from 28 to 24, to stay within the image budget. |

Prompt version 4 marks these changes.

## Stitched draft of attempt 3

`.data/m2.5/attempt3-stitched-draft.mp4` (not committed): the hook's last try, accepted b1–b2, the pinned pilot, b6's last try, and the v1 render from 851. It is 540×960 and 1173 frames.

## Next

Rerun once on this project with the fixes. The pilot pin carries over, and the direction and accepted sequences are cached from here on. If the critic keeps failing near misses, calibrate it (for example, cue timing tolerance) rather than hand-accepting a sequence.
