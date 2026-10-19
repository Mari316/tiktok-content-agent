# TikTok Content Agent

Free, local TikTok content tools that run on your Mac. No paid APIs.

This first step converts a video to a vertical **1080×1920** MP4, keeps the original aspect ratio (black bars instead of stretching), and caps length at **20 seconds**.

## Requirements

- Node.js 20
- FFmpeg (already installed; must be on your `PATH`)
- Ollama (already installed; local HTTP API on `127.0.0.1:11434`)
- Ollama model `qwen2.5:7b` by default (`ollama pull qwen2.5:7b` if you do not have it yet). Override with `OLLAMA_MODEL`.

## Setup

From the project root:

```bash
npm install
```

This installs only TypeScript and Node type definitions. Nothing is downloaded at convert time except what `npm install` puts in `node_modules`.

## Convert a video

Quote paths that contain spaces.

Default output is next to the input file, named `{original-name}-tiktok.mp4`:

```bash
npm run convert -- "/path/to/holiday clip.mp4"
```

That writes `/path/to/holiday clip-tiktok.mp4` and does not change the input file.

Choose an output path:

```bash
npm run convert -- "/path/to/holiday clip.mp4" "/path/to/output/ready.mp4"
```

`npm run convert` compiles TypeScript, then runs `node dist/convert.js`.

## Behavior

- Output frame: 1080×1920, H.264 + AAC MP4
- Aspect ratio is preserved; the picture is scaled to fit and padded with black
- Duration is limited to 20 seconds (`-t 20`)
- Existing output files are never overwritten (`ffmpeg -n`, plus a check before FFmpeg runs)
- The input file is never overwritten

If the output path already exists, the command exits with an error. Pick a new filename.

## FFmpeg only

Conversion uses Node.js built-in `child_process.spawn` with an argument list, so spaces in paths are handled without a shell. You can confirm FFmpeg is available with:

```bash
ffmpeg -version
```

## Generate a TikTok Shop script

Uses the local Ollama HTTP API and Node.js built-in `fetch`. No paid APIs or extra packages.

Duration must be a whole number from **15 to 35 seconds**. Narration must land in the **160–175 English words per minute** range for that duration. The first draft targets the **midpoint** of that range (for example, **70 words** for a 25-second script). The generator validates JSON, hashtags, narration match, and word count, and sends a targeted revision to Ollama up to **5 total attempts**. Each revision states the exact number of words to add or remove to hit the midpoint. If it still fails, nothing is saved.

Validation tests (no Ollama):

```bash
npm test
```

Quote values that contain spaces:

```bash
npm run script -- --product "Ceramic Travel Mug" --features "leak-proof lid, keeps drinks hot 6 hours" --duration 20
```

Default output is `scripts/ceramic-travel-mug-script.json`. Choose a path:

```bash
npm run script -- --product "Ceramic Travel Mug" --features "leak-proof lid, keeps drinks hot 6 hours" --duration 20 --output "/path/with spaces/mug-script.json"
```

The model returns hook, body, CTA, cover title, description, and 5 hashtags. `fullNarration` is assembled in TypeScript by joining hook, body, and CTA. Scripts only use the product name and features you pass in. They do not invent prices, discounts, coupons, or availability.

Existing JSON files are never overwritten. If Ollama is not running, start it with `ollama serve`. Override the host with `OLLAMA_HOST` and the model with `OLLAMA_MODEL` if needed.

Video convert (`npm run convert`) and script generate (`npm run script`) are separate commands.
