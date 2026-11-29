import type { ZodType } from "zod";
import {
  defineManifest,
  type Beat,
  type BriefDraft,
  type Prompt,
  type ProviderContext,
  type ScriptDraft,
  type StoryboardDraft,
  type TextModel,
  type VisualIntent,
} from "@vcp/core";

export const manifest = defineManifest({
  id: "fake-llm",
  port: "TextModel",
  env: [],
  limits: {},
  attributionRequired: false,
  costModel: { unit: "token", approxUsd: 0 },
  fake: true,
  description: "Canned structured outputs keyed by prompt.kind; validated against the requested schema.",
});

// ---------------------------------------------------------------------------
// Fixture builders. They read `prompt.context` loosely so the pipeline can pass
// whatever it has; missing fields fall back to generic text.
// ---------------------------------------------------------------------------

type Ctx = Record<string, unknown>;

function str(ctx: Ctx, pathStr: string, fallback: string): string {
  let cur: unknown = ctx;
  for (const part of pathStr.split(".")) {
    if (!cur || typeof cur !== "object") return fallback;
    cur = (cur as Record<string, unknown>)[part];
  }
  return typeof cur === "string" && cur.length ? cur : fallback;
}

function urls(ctx: Ctx): string[] {
  const out = new Set<string>();
  const idea = ctx.idea as { sourceUrl?: string; evidence?: { url: string }[] } | undefined;
  if (idea?.sourceUrl) out.add(idea.sourceUrl);
  for (const e of idea?.evidence ?? []) out.add(e.url);
  const research = ctx.research as { url: string }[] | undefined;
  for (const r of research ?? []) out.add(r.url);
  if (!out.size) out.add("https://example.org/source");
  return [...out];
}

export function briefFixture(ctx: Ctx): BriefDraft {
  const title = str(ctx, "idea.title", "An unexpected fact");
  const oneLiner = str(ctx, "idea.oneLiner", "Something most people have never heard.");
  const sources = urls(ctx);
  const research = (ctx.research as { url: string; title: string; snippet: string }[] | undefined) ?? [];
  return {
    summary: `${title}. ${oneLiner}`,
    angle: `Open on the surprise, then explain why it happened, then land on what it tells us today.`,
    evidence: [
      ...(((ctx.idea as { evidence?: { url: string; quote: string }[] } | undefined)?.evidence) ?? []),
      ...research.map((r) => ({ url: r.url, quote: r.snippet, title: r.title })),
    ].slice(0, 6),
    sources,
  };
}

export function scriptFixture(ctx: Ctx): ScriptDraft {
  const title = str(ctx, "idea.title", "An unexpected fact");
  const oneLiner = str(ctx, "idea.oneLiner", "Something most people have never heard.");
  const why = str(ctx, "idea.whySurprising", "It runs against what we expect.");
  const sources = urls(ctx);
  const src = (i: number) => sources[i % sources.length]!;
  const visuals: VisualIntent[] = [
    { kind: "type" },
    { kind: "stock", query: title.toLowerCase(), orientation: "portrait" },
    { kind: "still", prompt: `stylised illustration of ${title.toLowerCase()}`, style: "flat-illustration" },
    { kind: "type" },
  ];
  const texts = [
    `${title}. That is not a joke.`,
    oneLiner,
    `Why does this matter? ${why}`,
    `Next time someone tells you the obvious answer is the right one, remember this.`,
  ];
  const beats: Beat[] = texts.map((text, i) => ({ id: `beat-${i + 1}`, text, visual: visuals[i]! }));
  const allText = [texts[0], ...texts.slice(1), "Sources in the description."].join(" ");
  const words = allText.split(/\s+/).length;
  return {
    hook: `Here is a fact that sounds made up: ${title.toLowerCase()}.`,
    beats,
    outro: "Sources in the description. Follow for one surprising fact a day.",
    estimatedSeconds: Math.round((words / 2.6) * 10) / 10,
    claims: [
      { text: oneLiner, sourceUrl: src(0), confidence: 0.9 },
      { text: why, sourceUrl: src(1), confidence: 0.7 },
    ],
  };
}

export function storyboardFixture(ctx: Ctx): StoryboardDraft {
  const timings = (ctx.beatTimings as { beatId: string; start: number; end: number; visual: VisualIntent }[] | undefined) ?? [];
  if (!timings.length) {
    return { scenes: [{ beatId: "beat-1", start: 0, end: 5, visual: { kind: "type" } }] };
  }
  return { scenes: timings.map((t) => ({ beatId: t.beatId, start: t.start, end: t.end, visual: t.visual })) };
}

export function scoreFixture(ctx: Ctx) {
  const title = str(ctx, "idea.title", "");
  // Deterministic pseudo-score from the title so repeated runs agree.
  let h = 0;
  for (const c of title) h = (h * 31 + c.charCodeAt(0)) % 1000;
  const base = 0.5 + h / 2000;
  return {
    surprise: round(base),
    sourceability: round(Math.min(1, base + 0.1)),
    showability: round(Math.max(0, base - 0.1)),
    total: round(base),
    rationale: "fake-llm deterministic score",
  };
}

const round = (n: number) => Math.round(n * 100) / 100;

// ---------------------------------------------------------------------------
// Authored sequences: direction, author and critique, keyed by context.step.
// ---------------------------------------------------------------------------

/** A small trusted module: a drop falls on the first cue and splashes on the second. */
export const FAKE_SEQUENCE_SOURCE = `
import { Canvas, cueFrame, ease, settle, tween, type SequenceProps } from "@vcp/motion";

export default function FakeSequence({ frame, fps, cues, style }: SequenceProps) {
  const start = cueFrame(cues, "begin");
  const land = cueFrame(cues, "land");
  const y = tween(frame, [{ frame: start, value: 520 }, { frame: land, value: 900, ease: ease.in() }]);
  const splash = frame < land ? 0 : settle(frame, { start: land, from: 0, to: 1, fps });
  const fill = style.palette.subject ?? "#fbbf24";
  return (
    <Canvas background={style.palette.background ?? "#0f172a"}>
      <rect id="ground" x={160} y={1000} width={760} height={16} rx={8} fill="#475569" />
      <ellipse id="drop" cx={540} cy={y} rx={70 + 60 * splash} ry={90 - 50 * splash} fill={fill} />
    </Canvas>
  );
}
`;

type StepBeat = { beatId: string };

function directionFixture(ctx: Ctx) {
  const beats = ((ctx.beats as StepBeat[] | undefined) ?? []).map((b) => b.beatId);
  // One opening sequence, then the rest as the mechanism, so ordering and joins are exercised.
  const groups = beats.length > 1 ? [beats.slice(0, 1), beats.slice(1)] : [beats];
  const sequences = groups.map((beatIds, index) => ({
    sequenceId: index === 0 && groups.length > 1 ? "opening" : "mechanism",
    beatIds,
    mechanism: "A drop falls and splashes on the ground.",
    objects: [{ id: "drop", role: "the subject" }, { id: "ground", role: "surface" }],
    framing: "Centred, steady.",
    transitionIn: index === 0 ? "Opens the video." : "Continuous.",
    keyCues: [],
  }));
  return {
    styleNotes: "Flat shapes, light from the top left, three depth layers.",
    set: "Background: vertical gradient #101418 to #1c2430. A flat ground line at y 1500. Light from the top left. Camera fixed at full frame.",
    palette: [{ name: "background", hex: "#0f172a" }, { name: "subject", hex: "#fbbf24" }],
    sequences,
    mechanismSequenceId: sequences.at(-1)!.sequenceId,
  };
}

function authorFixture(ctx: Ctx) {
  const words = (ctx.words as { i: number }[] | undefined) ?? [];
  const first = words[0]?.i ?? 0;
  const last = words.at(-1)?.i ?? first;
  const pose = { x: 540, y: 700, width: 140, height: 180, scale: 1, rotate: 0 };
  return {
    description: "A drop falls and splashes on the ground.",
    cues: [
      { name: "begin", word: first, edge: "start", offsetFrames: 0 },
      { name: "land", word: last, edge: "start", offsetFrames: 0 },
    ],
    poses: { start: [{ id: "drop", ...pose }], end: [{ id: "drop", ...pose, y: 900 }] },
    source: FAKE_SEQUENCE_SOURCE,
    revisionNotes: "",
    // Revisions may return edits; the fake rewrites the module instead.
    edits: [],
  };
}

const CRITERIA = ["mechanism", "art", "continuity", "motion", "delivery"] as const;

function critiqueFixture(ctx: Ctx) {
  const frames = (ctx.frames as { frame: number }[] | undefined) ?? [];
  const frame = frames[0]?.frame ?? 0;
  return {
    findings: CRITERIA.map((criterion) => ({ criterion, frame, observed: "fake-llm: looks right.", change: "", verdict: "pass" })),
    summary: "fake-llm: every criterion passes.",
  };
}

export function fixtureFor(prompt: Prompt): unknown {
  const ctx = prompt.context ?? {};
  switch (prompt.kind) {
    case "animation":
      if (ctx.step === "direction") return directionFixture(ctx);
      if (ctx.step === "author") return authorFixture(ctx);
      if (ctx.step === "critique") return critiqueFixture(ctx);
      return { scenes: (ctx.beats as { beatId: string; words: { index: number }[] }[]).map(beat => ({
        beatId: beat.beatId,
        animation: {
          description: "An illustrated object moves with the narration",
          nodes: [
            { id: "body", parentId: null, x: 540, y: 760, fill: "#fbbf24", stroke: "#fff3d6", strokeWidth: 5, shape: { kind: "ellipse", rx: 220, ry: 300 } },
            { id: "water", parentId: null, x: 540, y: 760, fill: "#63c6ff", stroke: "none", strokeWidth: 0, shape: { kind: "ellipse", rx: 55, ry: 75 } },
          ],
          tracks: [{ nodeId: "water", property: "y", keyframes: [
            { word: beat.words[0]!.index, edge: "start", value: 60 },
            { word: beat.words[beat.words.length - 1]!.index, edge: "end", value: -100 },
          ] }],
        },
      })) };
    case "brief":
      return briefFixture(ctx);
    case "script":
      return scriptFixture(ctx);
    case "storyboard":
      return storyboardFixture(ctx);
    case "score":
      return scoreFixture(ctx);
    default:
      return { text: `fake-llm response to: ${prompt.user.slice(0, 80)}` };
  }
}

export function create(_ctx: ProviderContext): TextModel {
  return {
    id: manifest.id,
    // Accepts (and ignores) frame images, so the sequence critique loop runs on fakes.
    capabilities: { images: true, model: "fake-llm" },
    async generate<T>(schema: ZodType<T>, prompt: Prompt): Promise<T> {
      return schema.parse(fixtureFor(prompt));
    },
  };
}
