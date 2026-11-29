# Popcorn pilot, trial a2 (M2.5 slice 3)

This is the second real Claude-authored `b3`–`b5` pilot, with prompt version 2 and the six fixes from [trial a1](popcorn-pilot-a1.md). **Disposition: accepted by the loop at attempt 2. Checked in motion, and accepted as the slice-3 candidate, with two residual notes below.** No schema repairs were needed, and the trial cost about $3.00, against $7.16 for a1.

## Setup

These are the same inputs as a1. Only the attempt id and the prompt version changed.

| Item | Value |
| --- | --- |
| Model | `claude-opus-5-5`, effort `high` |
| Inputs | `fixtures/animation/popcorn-pilot.json` timing and script, the saved popcorn narration, seed 1729 |
| Span | frames [384, 716), beats b3–b5. The pilot uses the directed sequence `kernel-pressure-pop`. |
| Budget | The initial attempt plus 2 revisions. Draft previews are 540×960 with voice and captions. The critic gets up to 28 frames, with no gap longer than 24 frames. |
| Command | `tsx apps/pipeline/scripts/sequence-pilot.ts .data/m2.5/pilot <narration.wav> a2` |
| Prompt version | 2 |

## Attempts

| Attempt | Author | Preview | Critique | Verdict | Failed criteria |
| --- | --- | --- | --- | --- | --- |
| 0 | 7.4 min, 46.9K out | 47 s | 59 s | revise | mechanism, art, continuity, motion |
| 1 | 5.9 min, 40.1K out | 48 s | 52 s | revise | art, continuity |
| 2 | 2.7 min, 20.4K out | 49 s | 32 s | **pass** | — |

The whole run took 21.1 min of wall time. No call failed schema validation, so there were no `invalidOutput` lines.

**What changed between attempts.**

- **Attempt 0.** The critic found these problems:
  - "Heats" produced no change on the kernel, so 384–433 was a hold with no purpose.
  - The pressure arrows froze from 547 to 591.
  - At the rupture the starch snapped from tan back to cream, and the vapor vanished.
  - The hull shards stretched into a ring.
  - The popped result was a pile of spheres with face-like arcs that read as dumplings.
  - There were two competing heat sources.
  - 631–654 was a dead hold. This is the a1 stall, found this time on the first pass.
- **Attempt 1.** There is now one heat source with the kernel seated on it. A heat front climbs through the kernel from the "heats" cue. The arrows lengthen and throb and the hull bulges as pressure builds. The tint holds through the rupture, the vapor vents in waves and foam buds push out of the cracks. The popcorn is asymmetric lobed foam. The critic flagged two remaining problems: the hull shards still scaled up at 679, and a lone vapor dot appeared at 662.
- **Attempt 2.** The stray dot came from 40 pop-steam particles stacked at the origin on their first frame. They now fade in. The cap lifts as a rigid piece and is drawn in front of the foam. The side flaps peel back less, and the pull-back zoom is eased, so the shards keep their size and thickness. The critic passed every criterion.

### Matched frames

The rows are the baseline v1 cut, a1's last attempt, then a2 attempts 0, 1 and 2. The columns are the same frames as the a1 sheets.

![Matched frames 1](pilot-a2-sheet-1.jpg)
![Matched frames 2](pilot-a2-sheet-2.jpg)

### Motion strip

![Rupture and expansion every 5 frames](pilot-a2-burst.jpg)

Playable comparison (not committed): `.data/m2.5/pilot/pilot-a2-compare.mp4` shows the baseline, a1 attempt 2 and a2 attempt 2 side by side with the original audio (1620×960, 332 frames, 11.07 s). The accepted draft alone is `.data/m2.5/pilot/pilot-a2-attempt2-draft.mp4`.

## Checked in motion

I checked the accepted draft frame by frame from the extracted frames, and measured the mean absolute frame-to-frame difference over the kernel region. That check confirms the pass:

- **Heating acts on the kernel.** A warm gradient rises from the base from about 411 and fills the cavity by 433.
- **Water turns into vapor.** The droplets swell at 439–442 and become vapor dots from 448 to 476.
- **Pressure builds into the crack.** The arrows lengthen and the hull widens from 534 to 606.
- **Rupture.** Four cracks open at 607, and the vapor vents through them from 615 to 650.
- **The pop is the fastest action.** The frame difference rises from about 1.2 to 32 between 660 and 666. It settles by about 690, then holds.
- **Continuity.** The frames at 476/477 and 573/574 are effectively identical. The shards stay rigid pieces.
- **Framing.** The kernel is seated and centred.

The two residual notes are below. Neither is a mechanism or continuity failure, and the critic, given the same frames, judged both acceptable:

- **Near-hold from 635 to 660 (about 0.8 s).** After the interior vapor has vented, the only motion is the small foam buds at the two upper cracks and the vent puffs. The frame difference falls to about 1.2–1.9, the lowest in the span, just before the pop. This is shorter and less static than a1's 1.3 s stall, but a slow build of the buds would carry the rupture into the pop better.
- **Empty lower third.** Below the caption, about a third of the frame is plain background in every beat. The finished popcorn now fills the upper two thirds; in a1 it sat high, with the lower half empty. A small downward shift or a larger kernel would use the frame better.

The orange heat tint also makes the starch the same family of colour as the hull from about 476. The hull's darker outline keeps the two readable, and the puff returns to cream.

## Against the baseline defects

| Baseline defect | a2 attempt 2 |
| --- | --- |
| State resets at both joins | Fixed. The interior, vapor and arrows carry across 476/477 and 573/574. |
| Rupture lags the cue | Fixed. The cracks open on the cue at 607. Strain cracks creep in during the 20 frames before it. |
| Expansion has no origin or follow-through | Fixed. Foam buds appear at the cracks from about 645, the puff bursts out at 662–670, and it settles by 690. There is a short near-hold before the pop (see above). |
| Pressure is symbolic | Better. The arrows grow and throb, the hull bulges and there is a tremor. |
| Static, small framing | Better. The kernel fills about 60% of the width and is seated on the heat source. The lower third is still empty. |
| Unreadable labels | Fixed. There are no labels. |
| Material identities drift | Fixed. The droplets become vapor in place, and the hull, starch and foam keep their shapes. |

## What the fixes bought

The a1 fixes all showed up in this run:

- **No schema repairs.** a1 needed two full repair calls. This time no call failed validation. The `revisionNotes` were well inside their 1,200-character limit.
- **The output cap.** Author calls used 20–47K output tokens, all under the 64K cap.
- **The critic sampler.** Attempt 0's critique flagged the 631–654 post-rupture hold and the 547–591 frozen arrows on the first pass. Both sat in the kind of gap that a1's critic skipped.
- **The caption rule.** No critique judged caption timing.

## Cost and time

| Step | Calls | Input tokens | Output tokens | Cost at $4/$20 per MTok |
| --- | --- | --- | --- | --- |
| Direction | 1 | 2,754 | 2,831 | $0.07 |
| Author, attempts 0–2 | 3 | 49,285 | 107,399 | $2.35 |
| Critique, attempts 0–2 | 3 | 76,352 | 13,891 | $0.58 |
| **Total** | 7 | 128,391 | 124,121 | **≈$3.00** |

Each revision was smaller than the one before it: 47K, then 40K, then 20K output tokens, and 7.4, then 5.9, then 2.7 minutes. The author acted on specific findings rather than rewriting the module.

## Next

Slice 4, the full cut, can start from this pilot when asked. The two residual notes are candidates for the slice-4 critique checklist: a minimum motion level before the payoff, and how much of the frame the subject uses.
