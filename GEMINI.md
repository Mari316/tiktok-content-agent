# TikTok Content Agent — Antigravity Instructions

> Single source of truth for full project architecture, history, and pipelines: `CLAUDE.md`.
> Single source of truth for autonomous video production: `.claude/skills/make-video/SKILL.md` and `.claude/skills/make-video/creative-standards.md`.
> Read `CLAUDE.md` before modifying any code, config, or pipeline logic. Do not duplicate or diverge from those files.

## Language & Communication
- **Always communicate with the owner in Russian**, simply and clearly.
- Video scripts, voiceover narration, and TikTok publishing packages must always be in **natural American English**.
- Outside autonomous `/make-video` runs, keep changes minimal, explain briefly, and do not run Ollama, Vision, TTS, or FFmpeg renders without explicit owner permission (one command/step at a time).

## Non-Destructive Rules
- Preserve all existing products (`products/*`), variants, outputs, and caches (`.elevenlabs-cache/`, `analysis/`).
- Never overwrite finished files or reuse variant folders: every new video or visual fix goes into a **new** `VARIANT` folder (`products/<id>/output/variants/<variant>/`).
- Keep the system universal (product-agnostic). Never modify shared engine code or other products during video production.
- Never commit or push without explicit owner approval.

## Voice Configuration
- **Default voice (all future productions):** `ELEVENLABS_VOICE_ID` from local `.env` if set; otherwise ElevenLabs **Mari** (`LnI9i9uodIAtSvAF2xax`) from `project.config.json` with the approved **ElevenLabs v4** settings:
  - Default Voice ID (when `.env` does not set `ELEVENLABS_VOICE_ID`): `LnI9i9uodIAtSvAF2xax`
  - Model: `eleven_v4` (`--el-model eleven_v4`)
  - Flags: `--engine elevenlabs --el-continuous --el-max-pause 0.3 --el-stability 0.35 --el-similarity 0.77 --el-speed 1.0` (omit `--voice` so `.env` `ELEVENLABS_VOICE_ID` or `project.config.json` default is used automatically)
- **When the owner explicitly requests Zara:** ElevenLabs **Zara** (`jqcCZkN6Knx8BJ5TBdYR`) via `--engine elevenlabs --el-continuous --el-max-pause 0.1 --el-model eleven_multilingual_v2 --voice jqcCZkN6Knx8BJ5TBdYR` (variant `zara-NNN`).
- **Offline alternatives (only if explicitly requested):** Pocket TTS Azelma (`VOICE_PROVIDER=pocket`); Kokoro `af_heart` (`VOICE_PROVIDER=kokoro`).
- Always pass `--engine elevenlabs` explicitly when using ElevenLabs (without it, `generate-voice.py` silently uses Kokoro).
- **Never auto-switch voices on ElevenLabs errors** — stop and report the error. Never enable extra billing or buy credits.

## Creative & Publishing Essentials
- Follow `.claude/skills/make-video/creative-standards.md` completely (brand-neutral copy by default unless the owner asks for a brand name; no `"perfect"` or its forms; no invented specs, claims, prices, discounts, or personal reactions).
- After **every** finished video (new or edited, inside or outside `/make-video`):
  1. Provide the exact macOS preview command: `open <full path to MP4>` (taken from the render log).
  2. End the report with the copy-ready English **TikTok publishing package** (`ON-SCREEN HOOK`, `DESCRIPTION + HASHTAGS` with exactly 5 hashtags starting with `#TikTokShopBlackFriday`, and 3 `COVER OPTIONS`) per `.claude/skills/make-video/creative-standards.md` §7. Never burn text into the MP4.

## Security & Runtime Notes (Antigravity)
- **Never print, log, or expose API keys** (`.env` / `ELEVENLABS_API_KEY`).
- Do **not** disable sandbox security globally. Run local steps (`discover.py`, `ffprobe`, `ffmpeg`, `scan-footage.ts`, `render-smart-video.ts`) sandboxed; request sandbox bypass only for the single command that needs outbound network access (ElevenLabs API in `src/generate-voice.py`).
- Place temporary contact sheets from `/make-video` Step 2 in the conversation scratch directory or `/tmp/`, not inside the repository.
