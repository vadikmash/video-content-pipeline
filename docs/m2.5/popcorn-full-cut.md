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

| 4 | `111c21bd` | Prompt version 5. `kernel-anatomy` was rejected on art only: the solid kernel still read as a balloon after three tries. The rejection stopped b6 mid-revision, and the hook and b7–outro never started. Every revision applied its edits. | ≈$2.25 |

Attempt 4 per call: first-try author output was 9.2k and 15.2k tokens, against 14.9k and 19.8k in attempt 3. Revision author output was 3.0k–8.3k, against 13.2k–23.7k. A revision with its critique now costs about $0.25–0.35, against about $0.60. The outcome event counted 7 calls; the stopped b6 calls (5 finished, 1 aborted) are missing from it.

The fixes for attempts 1 and 2 are commits a7ee43b, 47d1062 and acc755d (scoped split-offs, described and clamped pose ranges, neighbour source and boundary stills).

## Pipeline causes found in attempt 3, and their fixes

| Cause | Evidence | Fix |
| --- | --- | --- |
| Accepted sequences were thrown away on every new request. Checkpoints were keyed by request, and so were the direction and the seed. | Attempt 3 re-authored b1–b2, which attempt 2 had already accepted. | The direction and accepted sequences are cached per project, keyed by input digest (`animations/directions/`, `animations/accepted/`). The seed comes from the narration. A new request with unchanged inputs reuses them at no cost. |
| Sequences kept spending after the cut was already rejected. | After b6 was rejected, the hook ran two more paid revisions. | A rejection aborts the sequences in flight and stops new ones. Their accepted siblings stay cached. |
| Each sequence drew its own backdrop, and the critic did not compare backgrounds. | The background changed from warm dark to navy at frame 384 (b1–b2 into the pilot), yet the critic called the join an exact match. b6's heat bar changed size on its own. | The direction defines a shared `set`: background colours, ground, light and baseline camera. Authors draw it outside the camera and keep fixed props steady, and the critic checks it. Trusted code measures the backdrop colour at each join and fails continuity on a mismatch. Replayed on attempt 3, it flags `#1b1722` vs `#1a2131` at 383/384 and passes b6's real match at 715/716. |
| The critic judged fast moves from frames it never saw. | The hook failed on a zoom between samples 116 and 128, with "no frame near 122 sampled". | After the preview, trusted code measures frame-to-frame change and adds up to 6 frames, labelled "fast change", in the middle of the largest unseen change. Replayed on the hook, it adds frame 121. Planned frames drop from 28 to 24, to stay within the image budget. |

Prompt version 4 marks these changes.

## Cost

Attempt 3 cost $5.31 over 19 calls (Opus 5.5 at $4 input and $20 output per million tokens):

| Part | Cost | Share |
| --- | --- | --- |
| Author output | $3.10 | 58% |
| Author input | $0.88 | 17% |
| Critic input (frames) | $0.66 | 12% |
| Critic output | $0.60 | 11% |
| Direction | $0.07 | 1% |

- Revisions were two-thirds of it: first tries cost about $1.76, second and third tries about $3.48.
- An author call returned 9k–24k output tokens for a module of about 5k tokens. Most of the output was reasoning at `high` effort.
- A revision rewrote the whole module, so it cost as much as a first try.
- Nothing was cached: every call paid the full toolkit reference and rules again.

Prompt version 5 changes:

- The fixed instructions (toolkit reference, example module, rules, critic criteria) are in the system prompt, which `llm-anthropic` marks as a cache breakpoint. Calls within five minutes of each other read them at the cached price. The fixed part is small (about 2.5k tokens for the author, 1.1k for the critic), so this saves cents per video. Most input is per-sequence: the neighbour's source, the previous source, context and frames.
- Authors run at `medium` effort (`AUTHOR_EFFORT`), through a per-prompt `effort` that overrides the binding. The critic keeps the binding's effort.
- A revision returns exact search-and-replace edits to the previous source, plus full cues and poses. If an edit does not match exactly once, the same attempt asks once for a full rewrite.

### Cheaper critic: replay of attempt 3

`scripts/critic-replay.ts` ran the 9 critiques of attempt 3 again, from the same stills, on Sonnet 5.5 and Haiku 5.5 at `high` effort. The replay used the version 5 critic prompt and no neighbour stills.

| Draft | Opus failed (original) | Sonnet 5.5 failed | Haiku 5.5 failed |
| --- | --- | --- | --- |
| kernel-anatomy 0 | art, continuity, motion | art, continuity, mechanism, motion | art, continuity, mechanism, motion |
| kernel-anatomy 1 | art | art, mechanism, motion | art, continuity, mechanism, motion |
| kernel-anatomy 2 | **passed** | art, continuity, mechanism, motion | art, continuity, mechanism, motion |
| pan-hook 0 | all five | all five | all five |
| pan-hook 1 | continuity, motion | all five | art, continuity, mechanism, motion |
| pan-hook 2 | continuity, motion | art, continuity, mechanism, motion | all five |
| b6 0 | all five | art, continuity, mechanism, motion | all five |
| b6 1 | art, delivery, mechanism, motion | art, continuity, mechanism, motion | continuity, mechanism, motion |
| b6 2 | continuity, mechanism, motion | art, continuity, mechanism, motion | art, continuity, mechanism, motion |

The cheaper critics failed more criteria on nearly every draft. Both rejected the one draft Opus accepted. A critic that rejects everything would buy more revisions than it saves, so the critic stays on Opus. The calls cost about $0.40 on Sonnet and $0.04 on Haiku.

The replay prompt differs from the original: it has no neighbour stills, and attempt 3's direction has no `set`. An Opus run of the same replay (about $1) would separate the effect of the model from the effect of the prompt.

The critic system prompt is 1,114 tokens. Parallel calls each wrote it to the cache, and one later call read it back, so the breakpoint works.

## Stitched draft of attempt 3

`.data/m2.5/attempt3-stitched-draft.mp4` (not committed): the hook's last try, accepted b1–b2, the pinned pilot, b6's last try, and the v1 render from 851. It is 540×960 and 1173 frames.

## Next

Rerun once on this project with the fixes and prompt version 5, and compare its author output tokens with attempt 3's. The pilot pin carries over, and the direction and accepted sequences are cached from here on. If the critic keeps failing near misses, calibrate it (for example, cue timing tolerance) rather than hand-accepting a sequence.
