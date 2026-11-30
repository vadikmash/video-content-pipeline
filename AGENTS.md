# Agent notes

Setup, layout and the run steps are in [README.md](README.md); the design is in [docs/tech-plan.md](docs/tech-plan.md). This file holds what you would otherwise learn the hard way.

## Checks

- `pnpm typecheck`, `pnpm test`, `pnpm test:e2e` (real Remotion render, about a minute). There is no lint or pre-commit hook.
- Real providers: `REAL_PROVIDERS=1` contract tests in `packages/providers/all` call OpenAI, Anthropic, and ElevenLabs. They need `.env` exported (`set -a; . ./.env; set +a`). Providers without an API key are skipped. YouTube is behind its own flag, `YOUTUBE_CONTRACT=1` plus `YOUTUBE_CONTRACT_FILE=<short mp4>`. It uploads a real (private, then unlisted, then private again) video and spends daily quota, so run it only when asked.
- A change with runtime behaviour gets checked in the running dashboard, not just in tests: drive the gates, look at the render (`ffprobe`, extracted frames), and confirm side effects at the source (for example, the YouTube Data API for privacy).

## Running a second copy (worktrees)

The main checkout usually has `pnpm dev` up on :3000, :3001 and :8288. A worktree should use its own ports and database instead of stopping those:

- Copy `.env`, then set `DATABASE_URL=.../vcp_m1` (create the database with `docker exec vcp-postgres psql -U vcp -d vcp -c "create database vcp_m1"`), `PIPELINE_PORT=3101`, `INNGEST_BASE_URL=http://localhost:8298`, and `DASHBOARD_URL=http://localhost:3100`.
- Start the three processes with the env exported: `tsx src/server.ts` (apps/pipeline), `inngest-cli dev -p 8298 -u http://localhost:3101/api/inngest --no-discovery`, and `next dev -p 3100` (apps/dashboard). `next dev` does not read the root `.env` by itself.
- The pipeline server does not hot-reload. Restart it after changing pipeline or provider code.
- `inngest-cli` is installed in `apps/pipeline`; run it with `npx` from there. On its first start in a checkout, `next dev` can exit after printing a Next.js upgrade notice. Start it again.

## Gotchas

- Cost ledger: paid adapters report each billed call through `ProviderContext.usage` (TextModels via `meterPrompt`), and `runStage` writes it to `provider_costs` under the stage. Prices live in `packages/core/src/pricing.ts`; bump `PRICE_VERSION` when a rate changes. A new paid provider needs both a `usage` report and a `PRICES` entry, or its calls show as unpriced on the project page. ElevenLabs' $/credit is `ELEVENLABS_USD_PER_CREDIT`.

- `pnpm providers:bind` overwrites the global port bindings in the database it points at. Run it after changing `LLM_PROVIDER` or keys.
- Provider HTTP failures throw `ProviderError` (`packages/core/src/errors.ts`). A 4xx other than 408 or 429 is permanent, and the Inngest wrapper fails the stage on attempt 1. Keep new providers on `ProviderError` so a bad key or a missing scope doesn't burn retries.
- YouTube: publish and schedule call `videos.update`, which needs the full `youtube` OAuth scope. `youtube.upload` alone uploads fine and then fails at the Publish gate with a 403. `videos.update` also replaces the whole `status` object, so `setPrivacy` reads the current status and merges into it; otherwise `embeddable` and `publicStatsViewable` get reset. The OAuth app must be **In production**, because Testing-mode refresh tokens expire after 7 days.
- YouTube uploads are idempotent per channel and render: `publish-youtube` keeps `uploads/publish-youtube/<channelId>/<renderId>.json` in the blob store (the session URL before any bytes, then the video id). Delete that record only if you really want the render uploaded again. Older `uploads/publish-youtube/<renderId>.json` records are read, never written: their video id is reused only after `videos.list` shows it on the same channel.
- Every YouTube write (upload, `setPrivacy`) first reads `channels.list mine=true` with the channel profile's credential and refuses with a permanent 409 `ProviderError` when it is another channel. The pipeline never sends a channel's writes with another credential. A scheduled upload stays `scheduled` (project `waiting` at `publish`) until `confirmRelease` reads it public; `upload-confirm-release` sleeps until `publishAt` and then polls.
- ElevenLabs voice settings apply to one request. Speech options.voiceSettings explicitly controls delivery and avoids needing voices_read. Otherwise the adapter reads saved settings before overriding speed. Eleven v3 uses its natural pace and stability 0.5. Forced alignment needs the forced_alignment permission.
- Caption timings come from ElevenLabs' character alignment of the text as sent (`alignment`). The `normalized_alignment` spells numbers out ("12" becomes "twelve"), so matching against it drops words. `matchCharacters` interpolates only the words it can't match; below 85% matched, the voice stage falls back to forced alignment. To check sync, run `align-elevenlabs` on the narration and compare word starts.
- Discovery: the dashboard button and the `ideas.discover` cron/event both go through `runDiscovery` (`packages/providers/all/src/discover.ts`). That module may import only lightweight IdeaSource packages, because the full registry pulls Remotion into the Next bundle. New sources go in its `SOURCES` map as well as the registry. Dedupe relies on the unique `ideas.dedupe_key`. Its URL key keeps path case and identifying query parameters, so don't lower-case it.
- Anthropic: current models reject forced `tool_choice` with a 400. `llm-anthropic` uses structured outputs (`output_config.format`) instead.
- Remotion: with `<Audio loop>`, the `volume` callback's frame restarts every loop. Compute envelopes from `useCurrentFrame()` (`apps/renderer/src/music.ts`).
- Narration pauses are shortened with ffmpeg after synthesis (`apps/pipeline/src/audio/pauses.ts`). Use temp files, not pipes: piped MP3 output keeps encoder padding, which puts the voice about 25ms behind the word timings.
- Captions show phrases in bundled Inter at a fixed 64px, horizontally centered. Placement samples the portrait crop for quiet top or bottom areas. Scene.captionPosition overrides the automatic choice. ElevenLabs is selected for narration with Eleven v3 at its natural pace and explicit stability 0.5. OpenAI remains an alternative. Pauses are capped at 0.25s.
- Authored animation sequences (`animationSequence` scenes) render only through the sequence worker container: build it with `pnpm animation-worker:build` and rebuild after changing `apps/renderer/src/motion`, the worker or its wrapper. The worker image runs under Docker's VM; when the machine is loaded, bundling inside it can take many minutes, so raise `ANIMATION_WORKER_TIMEOUT_MS` instead of assuming a hang. See `apps/animation-worker/README.md`.
- A sequence intermediate is locked to its manifest's global frames. The renderer never carries it into other beats, and `verifySequenceManifest` rejects it if the narration timing, beat membership or cue frames change, so re-author (or rebuild the manifest) after retiming narration.
