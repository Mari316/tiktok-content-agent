---
name: make-video
description: Autonomous end-to-end TikTok Shop video production from existing product footage.
argument-hint: "[product-id]"
disable-model-invocation: true
---

# /make-video — autonomous TikTok Shop video production

Invoked by the owner only. Arguments: `$ARGUMENTS` (empty = auto-discover; a product id = use exactly that product; `--check` = check-only mode).
Reply to the owner **in Russian**, simply; scripts and narration are English. Run all commands from the current repository root. Follow `CLAUDE.md` (never overwrite files; new `VARIANT` each time; do not change shared code or other products).

## Step 0 — load the rules (always first)
Read `.claude/skills/make-video/creative-standards.md` completely before anything else. If it cannot be read, stop and report.

## Check-only mode (`$ARGUMENTS` contains `--check`)
Run `python3 .claude/skills/make-video/discover.py --check` and report: standards file and skill present, Mari default (`eleven_v4`) with Zara available on request and Azelma configured, ElevenLabs key present (never print it), audio-cache entries, engine files present, and the discovery verdict. Then add one line saying which product `/make-video` would pick (or that it would ask). **Do not** analyze footage, write a script, call ElevenLabs, render or write any file. Stop.

## Step 1 — choose the product
- If `$ARGUMENTS` is a product id: use exactly `products/<id>`; if it does not exist, say so and stop (never create a duplicate folder).
- Otherwise run `python3 .claude/skills/make-video/discover.py`. It lists products with footage, the newest footage timestamp (modification/copy time), whether any output exists after it, and a verdict.
  - `proceed` → one clear candidate (footage newer than all of its outputs, recent): continue and tell the owner which product was picked and why.
  - `ask` → several or no plausible candidates: show the short list (id, newest footage time, variants) and ask which product, **before any paid step**.
  - Never choose by folder name, and never because an old output was recently rendered (the owner often moves finished MP4s away: any file under `output/` counts as activity).

## Step 2 — product and footage analysis (no paid steps yet)
1. Read `products/<id>/product.txt` if present; list files in `videos/` with duration/resolution (`ffprobe`).
2. Review all footage with contact sheets in the scratchpad dir: `ffmpeg -y -i <video> -vf "fps=1,scale=108:192,tile=10x8" -frames:v 1 <scratch>/<name>.png`, then Read the images (add 2–4 fps strips for key moments). Optionally `PRODUCT_ID=<id> npx tsx src/scan-footage.ts` (no AI).
3. Decide per creative-standards §1: product identity, verified vs seller-listed vs unknown facts, usable vs excluded footage. If the product cannot be identified or essential facts are missing: ask ONE concise question now and stop.
4. If `product.txt` is missing, create a minimal one from verified facts only (brand only for internal identification; mark it "do not use brand in copy").

## Step 3 — creative decision (silent, no approvals)
Follow creative-standards §2–§3: three different angles, choose, improve, quality-check. Look at recent scripts/CTAs for variety. Do not show or ask for approval of intermediate scripts; the final script appears in the report.

## Step 4 — narration (the only paid step)
1. New variant dir: `products/<id>/output/variants/mari-NNN` (next free number; never reuse; use `zara-NNN` if Zara is explicitly requested, or `<voice>-NNN` when using a custom `.env` `ELEVENLABS_VOICE_ID`). Write `script.input.json`: `{"mode":"user-supplied","script":{"fullNarration":"<text>"}}` (sentences separated by spaces; each sentence ends with . ! or ?).
2. Run exactly (uses `ELEVENLABS_VOICE_ID` from `.env` if set, otherwise defaults to Mari `LnI9i9uodIAtSvAF2xax` from `project.config.json`; approved `eleven_v4` settings, one continuous request, pause reduction):
```
.venv/bin/python src/generate-voice.py --engine elevenlabs --el-continuous --el-max-pause 0.3 --el-model eleven_v4 --el-stability 0.35 --el-similarity 0.77 --el-speed 1.0 --input <variant>/script.input.json --output <variant>/voice.wav --timings <variant>/voice.timings.json
```
   (If the owner explicitly requests Zara: `--engine elevenlabs --el-continuous --el-max-pause 0.1 --el-model eleven_multilingual_v2 --voice jqcCZkN6Knx8BJ5TBdYR`. The script checks the cache first and logs requests/credits; add `--dry-run` only to preview an estimate.) Do NOT run it without `--engine elevenlabs` (it would silently use Kokoro). On any ElevenLabs error: report it and stop; never switch voice.
3. Read sentence times from `voice.timings.json` (`sentences[].startSeconds/endSeconds`). If the duration is clearly off the 20–25 s target, revise the text once (new variant dir, one extra request at most) — never change speed.

## Step 5 — edit plan and render (existing engine, no code changes)
1. Build `<variant>/smart-edit-plan.json` manually: `audioFile` (path to the variant's `voice.wav`), `totalDurationSeconds` (= voice duration), `generatedBy:"manual-plan"`, `timingSource:"voice-timings"`, and `clips[]` with `sourceVideo`, `sourceStartSeconds`, `durationSeconds`, `outputDurationSeconds`, `playbackSpeed:1`, `action:"manual shot"`, `narration:""`, `evidence:{basis:"generic",sentenceIndex,note:"Manual shot"}`. Per sentence, clip durations sum exactly to that sentence's voice time; clips never overlap in the same source; start times chosen so the whole clip stays usable.
2. Also write `<variant>/script.json` (script input + `productName`, `actualVoiceDurationSeconds`, `voiceTimings`).
3. Render: `PRODUCT_ID=<id> VARIANT=<variant name> npx tsx src/render-smart-video.ts` (prints `Video saved: <path>`).
4. Verify: file exists; `ffprobe` duration ≈ voice duration; inspect a 2–4 fps contact sheet of the render (opening frames, empty/cut frames, repeats); if a defect is found, fix it in a NEW variant reusing the same voice (no extra credits).

## Step 6 — report to the owner (Russian), then stop for review
Final MP4 path + exact `open <full path>` command; exact duration; complete script; selected angle and why (plus the other two angles in one line each); the first 3 seconds (spoken + visual); how visuals match the narration; voice confirmation (Mari + Voice ID + settings, or requested voice); actual ElevenLabs credits (requests × characters from the generator log); genuine limitations. Do not commit or push; do not start another video.

**Always end the report with the TikTok publishing package** (creative-standards §7; text only, English, copy-ready, nothing burned into the MP4, no extra render or credits). Use exactly this layout:

```
ON-SCREEN HOOK:
<one opening text hook>

DESCRIPTION + HASHTAGS:
<one persuasive caption>

<exactly 5 hashtags on one line, starting with #TikTokShopBlackFriday>

COVER OPTIONS:
1. <short cover>
2. <different selling approach>
3. <another strong cover>
```
