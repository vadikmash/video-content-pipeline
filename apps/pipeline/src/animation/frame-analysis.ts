/**
 * Measurements on draft previews with ffmpeg, made by trusted code rather than
 * the critic:
 * - where the picture changes fastest, so the critic also sees frames in the
 *   middle of a fast move (in the third full cut it failed the hook for a zoom
 *   between two samples 12 frames apart that it had never seen);
 * - the backdrop colour at a join, because the critic passed a join whose
 *   background changed from warm dark to navy.
 */
import { spawn } from "node:child_process";

/** Size of the grey thumbnails used to measure change; small enough to be cheap, large enough to see a moving object. */
const THUMB = { width: 54, height: 96 };
/** Extra critique frames placed in the middle of fast change. */
export const MAX_MOTION_FRAMES = 6;
/**
 * Least unseen change, as a sum of per-frame mean absolute grey differences
 * (0-255), worth an extra frame. The pilot's pop peaked at about 32 in one
 * frame; a slow drift adds about 1 per frame.
 */
export const MIN_UNSEEN_CHANGE = 12;
/** An extra frame stays at least this many frames from every other sample, so a fast move gets a few frames, not all of them. */
export const MIN_SAMPLE_SPACING = 4;
/** Largest per-channel difference (0-255) between backdrop colours that still reads as the same background. */
export const BACKDROP_TOLERANCE = 10;

function run(args: string[], stdin?: Uint8Array): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.env.FFMPEG_PATH || "ffmpeg", ["-hide_banner", "-loglevel", "error", ...args], { stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let err = "";
    proc.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    proc.stderr.on("data", (chunk: Buffer) => { err += chunk.toString(); });
    proc.on("error", reject);
    proc.on("close", (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`ffmpeg exited ${code}: ${err.slice(-300)}`))));
    proc.stdin.on("error", () => {});
    proc.stdin.end(stdin ? Buffer.from(stdin) : undefined);
  });
}

/** Mean absolute grey difference between each frame and the one before it (index 0 is 0). */
export async function frameDiffs(videoPath: string): Promise<number[]> {
  const raw = await run(["-i", videoPath, "-vf", `scale=${THUMB.width}:${THUMB.height},format=gray`, "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"]);
  const size = THUMB.width * THUMB.height;
  const count = Math.floor(raw.length / size);
  const diffs = [0];
  for (let f = 1; f < count; f++) {
    let sum = 0;
    for (let p = 0; p < size; p++) sum += Math.abs(raw[f * size + p]! - raw[(f - 1) * size + p]!);
    diffs.push(sum / size);
  }
  return diffs;
}

/**
 * Frames to add where the picture changes most between two sampled frames.
 * Change is counted above the sequence's own drift (its median per-frame
 * change), so a slow steady move adds nothing. Repeatedly takes the gap with
 * the most unseen change and adds the frame where half of it has happened
 * (kept MIN_SAMPLE_SPACING from both ends), until the budget is spent or no
 * gap holds at least `minChange`. `diffs[i]` is the change into global frame
 * `startFrame + i`.
 */
export function motionSamples(diffs: readonly number[], startFrame: number, sampled: readonly number[], budget = MAX_MOTION_FRAMES, minChange = MIN_UNSEEN_CHANGE): number[] {
  const endFrame = startFrame + diffs.length;
  const frames = new Set(sampled.filter((f) => f >= startFrame && f < endFrame));
  const added: number[] = [];
  const sortedDiffs = diffs.slice(1).sort((x, y) => x - y);
  const drift = sortedDiffs[Math.floor(sortedDiffs.length / 2)] ?? 0;
  const excess = (f: number) => Math.max(0, (diffs[f - startFrame] ?? 0) - drift);
  // Unseen change between samples a < b: the excess into frames a+2..b-1. A jump
  // straight after a or straight into b leaves every frame in between equal to
  // one of the two samples, so another sample would show nothing new.
  const change = (a: number, b: number) => {
    let sum = 0;
    for (let f = a + 2; f < b; f++) sum += excess(f);
    return sum;
  };
  while (added.length < budget) {
    const sorted = [...frames].sort((x, y) => x - y);
    let best: { a: number; b: number; total: number } | undefined;
    for (let i = 1; i < sorted.length; i++) {
      const a = sorted[i - 1]!;
      const b = sorted[i]!;
      if (b - a < 2 * MIN_SAMPLE_SPACING) continue;
      const total = change(a, b);
      if (total >= minChange && (!best || total > best.total)) best = { a, b, total };
    }
    if (!best) break;
    let acc = 0;
    let mid = best.a + 2;
    for (let f = best.a + 2; f < best.b; f++) {
      acc += excess(f);
      mid = f;
      if (acc >= best.total / 2) break;
    }
    mid = Math.min(best.b - MIN_SAMPLE_SPACING, Math.max(best.a + MIN_SAMPLE_SPACING, mid));
    frames.add(mid);
    added.push(mid);
  }
  return added.sort((x, y) => x - y);
}

/** One frame of a video, by index, as a JPEG. */
export async function extractStill(videoPath: string, index: number): Promise<Uint8Array> {
  return run(["-i", videoPath, "-vf", `select=eq(n\\,${index})`, "-frames:v", "1", "-q:v", "3", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1"]);
}

/** Average colour of the top 5% of a still, where captions and the subject rarely are. */
export async function backdropColour(jpeg: Uint8Array): Promise<[number, number, number]> {
  const rgb = await run(["-f", "image2pipe", "-i", "pipe:0", "-vf", "crop=iw:ih*0.05:0:0,scale=1:1:flags=area", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], jpeg);
  return [rgb[0] ?? 0, rgb[1] ?? 0, rgb[2] ?? 0];
}

export function backdropDiffers(a: readonly number[], b: readonly number[], tolerance = BACKDROP_TOLERANCE): boolean {
  return a.some((value, i) => Math.abs(value - (b[i] ?? 0)) > tolerance);
}

export function hex([r, g, b]: readonly number[]): string {
  return `#${[r, g, b].map((v) => Math.round(v ?? 0).toString(16).padStart(2, "0")).join("")}`;
}
