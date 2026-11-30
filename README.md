# TikTok AI Video Agent

Autonomous vertical (**9:16**, `1080×1920`) TikTok Shop video production agent for macOS.

Drop raw phone footage of a product into a folder, run `/make-video`, and the AI agent (via **Claude Code** or **Antigravity**) will:
1. Inspect every source clip using FFmpeg contact sheets (never inventing unverified claims).
2. Develop three distinct selling angles, pick the strongest one, and write a natural 20–25 s American English UGC script.
3. Generate voiceover narration with **ElevenLabs** (cached locally so duplicate text never burns credits twice) or an optional offline TTS engine.
4. Build a frame-accurate edit plan matched to voice timings and render a clean `1080×1920` MP4 with FFmpeg (never overwriting previous variants).
5. Deliver a copy-ready TikTok publishing package (on-screen hook, description + 5 hashtags, and 3 cover options).

---

## 1. Prerequisites (New Mac Setup)

Install **Homebrew** if you don't have it yet ([brew.sh](https://brew.sh)), then install Node.js 20+, Python 3.11+, and FFmpeg:

```bash
brew install node@20 python@3.11 ffmpeg
```

Verify the tools are on your `PATH`:

```bash
node -v        # v20.x or newer
python3 --version  # 3.11+
ffmpeg -version
ffprobe -version
```

> **Note on Ollama:** You do **not** need Ollama to run `/make-video` in Claude Code or Antigravity. Ollama (`qwen2.5:7b` / `qwen2.5vl:3b`) is only required if you use the older standalone local CLI pipeline (`src/generate-script.ts`, `src/tag-moments.ts`, etc.).

---

## 2. Clone & Install Dependencies

```bash
git clone https://github.com/Mari316/tiktok-content-agent.git
cd tiktok-content-agent
```

### Node.js dependencies

```bash
npm install
```

This installs TypeScript, `@types/node`, and `tsx` locally inside `node_modules/`, so `npx tsx ...` works offline and inside sandboxes without downloading packages at runtime.

### Python virtual environment (`.venv`)

`src/generate-voice.py` runs inside `.venv/bin/python` and needs `numpy` and `soundfile` (use Homebrew **Python 3.11+**, not the older macOS system `/usr/bin/python3` 3.9):

```bash
python3.11 -m venv .venv
.venv/bin/pip install --upgrade pip
.venv/bin/pip install -r requirements.txt
```

### Verify the local installation

```bash
npm test
python3 .claude/skills/make-video/discover.py --check
```

`npm test` should pass all unit tests, and `discover.py --check` will print a JSON readiness report (never printing any secrets).

---

## 3. Configure ElevenLabs (API Key, Voice ID & Settings)

### Step A — Create your local `.env`

```bash
cp .env.example .env
```

Open `.env` and paste your own ElevenLabs API key:

```env
ELEVENLABS_API_KEY=your_real_elevenlabs_api_key_here
ELEVENLABS_VOICE_ID=
```

> **Security:** `.env` is ignored by `.gitignore`. Never commit `.env` or paste API keys into config files, scripts, or chat logs.

### Step B — Configure your own Voice ID and voice settings

The repository ships with a default ElevenLabs Voice ID (`LnI9i9uodIAtSvAF2xax`, model `eleven_v4`) configured in `project.config.json`.

If you are setting this up on a **new ElevenLabs account**, simply set your own Voice ID in `.env` — **no code edits required**:

1. Open [ElevenLabs Voices](https://elevenlabs.io/app/voice-lab), choose a voice in your account, and copy its **Voice ID**.
2. Paste it into your local `.env`:
   ```env
   ELEVENLABS_API_KEY=your_real_elevenlabs_api_key_here
   ELEVENLABS_VOICE_ID=your_voice_id_here
   ```
3. Both `/make-video` (`src/generate-voice.py`) and the TypeScript pipeline (`src/config.ts`) automatically use `ELEVENLABS_VOICE_ID` from `.env` whenever `--voice` is not explicitly passed. Confirm with:
   ```bash
   python3 .claude/skills/make-video/discover.py --check
   ```
   Verify that `"elevenLabsKeyPresent": true`, `"envVoiceIdConfigured": true`, and `"effectiveVoiceId"` shows your Voice ID.

4. *(Optional)* To also customize the model (`eleven_v4` vs `eleven_multilingual_v2`), pause trimming (`maxPauseSeconds`), or per-voice `stability` / `similarityBoost` / `speed`, edit `voice.elevenlabs` in `project.config.json` (and the flags in `.claude/skills/make-video/SKILL.md` Step 4 if you want different `/make-video` defaults).

### Credit safety & caching
- Every ElevenLabs request is automatically cached by text + voice + settings hash in `.elevenlabs-cache/` (ignored by Git).
- You can preview character/credit estimates without calling the API by adding `--dry-run` to `src/generate-voice.py`.
- The pipeline never auto-switches voices on ElevenLabs errors and never buys credits.

### Optional free offline TTS engines
If you want to generate voiceovers completely offline without ElevenLabs:
- **Pocket TTS (`azelma`):** create a separate `.venv-pocket-tts` environment (`python3 -m venv .venv-pocket-tts && .venv-pocket-tts/bin/pip install pocket-tts numpy soundfile`) and run with `VOICE_PROVIDER=pocket`.
- **Kokoro (`af_heart`):** install `kokoro` into `.venv` and run with `VOICE_PROVIDER=kokoro`.

---

## 4. Using Claude Code or Antigravity

This repository is pre-configured for **both** AI coding environments and shares one single source of truth for the `/make-video` skill (`.claude/skills/make-video/`).

### Option A — Claude Code
1. Install [Claude Code](https://docs.anthropic.com/en/docs/claude-code) and sign in.
2. Open a terminal in the cloned repository root and start Claude Code:
   ```bash
   cd tiktok-content-agent
   claude
   ```
3. Claude Code automatically loads `CLAUDE.md` and the `/make-video` slash command from `.claude/skills/make-video/SKILL.md`.
4. Test readiness without spending credits:
   ```
   /make-video --check
   ```

### Option B — Antigravity
1. Open the cloned `tiktok-content-agent` folder as your workspace in **Antigravity**.
2. Antigravity automatically loads:
   - `GEMINI.md` (workspace rules, voice defaults, security & sandbox rules)
   - `.agents/skills.json` (which registers `.claude/skills`, enabling `/make-video`)
3. Run `/make-video --check` in the chat to confirm setup.
4. **Sandbox note:** Local steps (`discover.py`, `ffmpeg`, `ffprobe`, `render-smart-video.ts`) run inside Antigravity's sandbox. When the agent reaches the ElevenLabs voice step (`src/generate-voice.py`), Antigravity will ask your permission to allow outbound network access for that single command.

> **Chat language note:** By default, `GEMINI.md`, `CLAUDE.md`, and `.claude/skills/make-video/SKILL.md` instruct the assistant to chat with the owner in Russian while writing all video scripts and TikTok publishing copy in American English. If you prefer English chat replies, update the "Language & Communication" line in those files.

---

## 5. Adding Product Footage & Running `/make-video`

### 1. Create a product folder
Create a new folder under `products/<product-id>/videos/` (use lowercase letters, numbers, and hyphens) and copy your vertical `.MOV`, `.mp4`, or `.m4v` source clips into `videos/`:

```bash
mkdir -p products/my-product/videos
# Copy your raw clips into products/my-product/videos/
```

### 2. Optional: Add `product.txt`
Create `products/my-product/product.txt` with real seller/listing facts (what the product is, verified features, what NOT to claim). If you omit `product.txt`, `/make-video` will inspect your footage and create a minimal verified `product.txt` for you (or ask one question if the product isn't clear).

```txt
Product: 3-Quart Iced Coffee & Tea Brewer
Internal Brand Identification (DO NOT USE BRAND NAME IN COPY): ExampleBrand

Manufacturer-listed specifications:
- Brews iced coffee and iced tea directly over ice
- Removable filter basket
- Adjustable brew-strength slider
- Automatic shutoff
```

### 3. Run `/make-video`

- **Auto-detect the newest product:**
  ```
  /make-video
  ```
- **Target a specific product:**
  ```
  /make-video my-product
  ```
- **Create a brand-new variant with a different angle & unused shots:**
  ```
  /make-video my-product

  Create a completely NEW video variant with a different selling angle, fresh hook, and unused footage.
  ```

Each run writes into a **new variant folder** (`products/<id>/output/variants/mari-001/`, `mari-002/`, etc.) and never overwrites previous videos or variants. When done, the agent prints the exact `open <full path to MP4>` preview command and the copy-ready English TikTok publishing package.

---

## 6. Repository Structure

```text
.
├── .agents/skills.json                # Registers .claude/skills for Antigravity
├── .claude/skills/make-video/         # /make-video skill, creative standards & discover.py
│   ├── SKILL.md
│   ├── creative-standards.md
│   └── discover.py
├── CLAUDE.md                          # Architecture reference & Claude Code instructions
├── GEMINI.md                          # Antigravity instructions
├── project.config.json                # Default models, voice settings, video resolution
├── .env.example                       # Environment template (copy to .env)
├── requirements.txt                   # Core Python dependencies (.venv)
├── package.json                       # Node/TypeScript config & test runner
├── prompts/tiktok-examples.txt        # Style reference examples for script generation
├── src/                               # TypeScript & Python video/voice/planning engine + tests
└── products/                          # Local product footage & rendered outputs (ignored by Git)
```

### What stays local (excluded by `.gitignore`)
- `.env` and any secrets/keys
- `.elevenlabs-cache/` (cached generated audio)
- `.venv/`, `.venv-pocket-tts/`, `node_modules/`, `dist/`
- `products/` (your raw videos, `product.txt`, analysis JSONs, and rendered variants)
- `voice-tests/`, `output/`, temporary `.working.*` / `.bak*` files, and media binaries (`.MOV`, `.mp4`, `.wav`, `.mp3`, `.pcm`)

---

## 7. Useful Local Commands

```bash
# Run all TypeScript unit tests
npm test

# Check /make-video readiness (no API calls, no writes)
python3 .claude/skills/make-video/discover.py --check

# List products with footage and discovery verdict
python3 .claude/skills/make-video/discover.py

# Preview ElevenLabs credit estimate without calling API
.venv/bin/python src/generate-voice.py --engine elevenlabs --el-continuous --dry-run \
  --voice <VOICE_ID> --input <variant>/script.input.json --output /tmp/test.wav

# Render an existing manual edit plan
PRODUCT_ID=<id> VARIANT=<variant> npx tsx src/render-smart-video.ts
```
