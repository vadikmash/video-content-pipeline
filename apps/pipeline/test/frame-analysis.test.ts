import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { backdropColour, backdropDiffers, extractStill, frameDiffs, motionSamples } from "../src/animation/frame-analysis";

describe("motion samples", () => {
  it("adds a frame where half of the unseen change has happened", () => {
    // Frames 100-129: a hold, then a fast move over 116-120 that no planned sample sees.
    const diffs = Array.from({ length: 30 }, (_, i) => (i >= 116 - 100 && i <= 120 - 100 ? 10 : 0.2));
    expect(motionSamples(diffs, 100, [100, 112, 128])).toEqual([118]);
  });

  it("adds nothing for a slow drift or between close samples", () => {
    expect(motionSamples(Array(30).fill(0.5), 0, [0, 29])).toEqual([]);
    expect(motionSamples([0, 0, 0, 40, 40, 0, 0, 0], 0, [0, 7])).toEqual([]);
  });

  it("splits the busiest gap first and stops at the budget", () => {
    const diffs = Array.from({ length: 60 }, (_, i) => (i % 10 === 5 ? 20 : 0));
    const added = motionSamples(diffs, 0, [0, 59], 3);
    expect(added).toHaveLength(3);
    expect(added[0]).toBeLessThan(added[2]!);
  });
});

const hasFfmpeg = spawnSync(process.env.FFMPEG_PATH || "ffmpeg", ["-version"]).status === 0;

describe.skipIf(!hasFfmpeg)("ffmpeg measurements", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "vcp-frames-"));
  const video = path.join(dir, "cut.mp4");
  // 15 dark-navy frames, then 15 warm-brown frames: one hard cut at index 15.
  spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=0x1b2333:s=108x192:r=30:d=0.5", "-f", "lavfi", "-i", "color=c=0x6a3b1b:s=108x192:r=30:d=0.5",
    "-filter_complex", "[0][1]concat=n=2:v=1:a=0", "-pix_fmt", "yuv420p", video]);

  it("finds the cut and samples it", async () => {
    const diffs = await frameDiffs(video);
    expect(diffs).toHaveLength(30);
    expect(diffs.indexOf(Math.max(...diffs))).toBe(15);
    expect(motionSamples(diffs, 700, [700, 729])).toEqual([715]);
  });

  it("measures the backdrop colour of a still and tells the two apart", async () => {
    const navy = await backdropColour(await extractStill(video, 2));
    const warm = await backdropColour(await extractStill(video, 20));
    expect(backdropDiffers(navy, await backdropColour(await extractStill(video, 5)))).toBe(false);
    expect(backdropDiffers(navy, warm)).toBe(true);
  });
});
