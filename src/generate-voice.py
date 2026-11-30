import argparse
import base64
import hashlib
import io
import json
import math
import os
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path

import numpy as np
import soundfile as sf

SAMPLE_RATE = 24000
PCM_MAX = 32767
# Samples quieter than this (16-bit scale) count as silence when looking for the edges of a sentence.
SILENCE_THRESHOLD = 10



# ---- ElevenLabs (optional provider; the key is only ever read from the environment or a local .env file) ----
ELEVENLABS_API = "https://api.elevenlabs.io/v1/text-to-speech"
# Always rooted in the project directory (this file lives in <project>/src), whatever folder the script is started from.
PROJECT_ROOT = Path(__file__).resolve().parent.parent
ELEVENLABS_CACHE_DIR = PROJECT_ROOT / ".elevenlabs-cache"
# Credits per character (estimate for the report only): Flash/Turbo models cost half, the others one credit.
def elevenlabs_credit_rate(model_id):
    return 0.5 if ("flash" in model_id or "turbo" in model_id) else 1.0


def report_usage(requests, characters, model_id, sent):
    """Log how many requests are made (or would be made) and the estimated credits."""
    rate = elevenlabs_credit_rate(model_id)
    print(f"ElevenLabs: {requests} billable request(s), {characters} characters, about {characters * rate:g} credits ({model_id}){'' if sent else ' - dry run, nothing sent'}.")


def stop_dry_run(requests, characters, model_id):
    """--dry-run: report the estimate and stop (nothing is sent, nothing is written)."""
    report_usage(requests, characters, model_id, False)
    sys.exit(0)


def load_dotenv(path=PROJECT_ROOT / ".env"):
    """Put KEY=VALUE lines of a local .env file into the environment (never overrides existing variables)."""
    file = Path(path)
    if not file.is_file():
        return
    for line in file.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


def resolve_elevenlabs_voice(cli_voice):
    """Resolve ElevenLabs Voice ID: explicit --voice > ELEVENLABS_VOICE_ID (env/.env) > project.config.json."""
    if cli_voice and cli_voice.strip():
        return cli_voice.strip()
    load_dotenv()
    env_voice = os.environ.get("ELEVENLABS_VOICE_ID", "").strip()
    if env_voice:
        return env_voice
    cfg_file = PROJECT_ROOT / "project.config.json"
    if cfg_file.is_file():
        cfg = json.loads(cfg_file.read_text(encoding="utf-8"))
        voice = cfg.get("voice") or {}
        el = voice.get("elevenlabs") or {}
        cfg_voice = (el.get("voiceId") or voice.get("voiceId") or "").strip()
        if cfg_voice:
            return cfg_voice
    raise RuntimeError("ElevenLabs Voice ID is not set (set ELEVENLABS_VOICE_ID in .env, pass --voice, or configure project.config.json)")


def elevenlabs_cache_key(text, voice_id, model_id, settings, previous_text, next_text):
    payload = json.dumps([text, voice_id, model_id, settings, previous_text, next_text], sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def elevenlabs_request(text, voice_id, model_id, settings, previous_text, next_text, api_key):
    """One request with timing data. Returns (int16 samples at 24 kHz, alignment dict or None). No retries: a failed request must not burn credits twice."""
    body = {"text": text, "model_id": model_id}
    if settings:
        body["voice_settings"] = settings
    if previous_text:
        body["previous_text"] = previous_text
    if next_text:
        body["next_text"] = next_text
    request = urllib.request.Request(
        f"{ELEVENLABS_API}/{voice_id}/with-timestamps?output_format=pcm_24000",
        data=json.dumps(body).encode("utf-8"),
        headers={"xi-api-key": api_key, "Content-Type": "application/json", "Accept": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=120) as response:
            payload = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", errors="replace")[:300]
        if "quota" in detail.lower() or error.code == 402:
            raise RuntimeError(f"ElevenLabs credits are used up or extra charges would be needed (HTTP {error.code}). Stopping: no other voice is used and nothing is purchased. {detail}") from None
        raise RuntimeError(f"ElevenLabs request failed: HTTP {error.code} {detail}") from None
    except urllib.error.URLError as error:
        raise RuntimeError(f"ElevenLabs request failed: {error.reason}") from None
    audio = np.frombuffer(base64.b64decode(payload["audio_base64"]), dtype="<i2")
    if audio.size == 0:
        raise RuntimeError("ElevenLabs returned no audio")
    return audio, payload.get("alignment")




def cap_long_silences(samples, target_pause, threshold_db=-36.0, min_pause=0.2, edge=0.05, crossfade_ms=10):
    """Shorten the waiting gaps between sentences of ElevenLabs audio to about target_pause seconds.
    A gap is a stretch quieter than threshold_db (RMS over 5 ms, room tone included) that lasts at least min_pause.
    Inside it the first and last `edge` seconds are always kept (word tails and onsets), and so is anything that looks like a
    breath (high-frequency noise above room tone); only the rest of the room tone is removed, joined with a short equal-power crossfade.
    Returns (samples, removed [(start_s, end_s)] in the original time)."""
    frame = SAMPLE_RATE // 200
    count = len(samples) // frame
    x = samples.astype(np.float64)
    db = np.empty(count)
    hf = np.empty(count)
    freqs = np.fft.rfftfreq(frame, 1 / SAMPLE_RATE)
    window = np.hanning(frame)
    for i in range(count):
        seg = x[i * frame:(i + 1) * frame]
        db[i] = 20 * np.log10((np.sqrt(np.mean(seg ** 2)) + 1) / 32768)
        power = np.abs(np.fft.rfft(seg * window)) ** 2
        hf[i] = power[freqs > 3000].sum() / (power.sum() + 1e-9)
    quiet = db < threshold_db
    breath = (db > -46.0) & (hf > 0.15)
    edge_frames, min_frames, xf = int(round(edge * 200)), int(round(min_pause * 200)), int(SAMPLE_RATE * crossfade_ms / 1000)
    extra_keep = max(0, int(round(target_pause * 200)) - 2 * edge_frames)  # frames of room tone kept in addition to the edges
    removed, i = [], 0
    while i < count:
        if not quiet[i]:
            i += 1
            continue
        j = i
        while j < count and quiet[j]:
            j += 1
        if j - i >= min_frames:
            protect = np.zeros(j - i, dtype=bool)
            protect[:edge_frames] = True
            protect[-edge_frames:] = True
            protect |= breath[i:j]
            k = 0
            while k < j - i:
                if protect[k]:
                    k += 1
                    continue
                m = k
                while m < j - i and not protect[m]:
                    m += 1
                if m - k > max(5, xf // frame + extra_keep + 1):
                    removed.append(((i + k + extra_keep) * frame, (i + m) * frame))
                k = m
        i = j
    if not removed:
        return samples, []
    out, cursor = [], 0
    fade = np.linspace(0.0, 1.0, xf)
    for start, end in removed:
        out.append(samples[cursor:start - xf])
        a = x[start - xf:start]
        b = x[end - xf:end]
        out.append(np.round(a * np.cos(fade * np.pi / 2) + b * np.sin(fade * np.pi / 2)).astype(samples.dtype))
        cursor = end
    out.append(samples[cursor:])
    return np.concatenate(out), [(start / SAMPLE_RATE, end / SAMPLE_RATE) for start, end in removed]


def shift_time(seconds, removed):
    """Map a time in the original audio to the audio after silences were removed."""
    return seconds - sum(min(seconds, end) - start for start, end in removed if seconds > start)


def write_continuous_elevenlabs(args, sentences):
    """One ElevenLabs request for the whole narration; the audio is written untouched (natural pauses and breathing)."""
    load_dotenv()
    api_key = os.environ.get("ELEVENLABS_API_KEY", "").strip()
    settings = {}
    for name, value in (("stability", args.el_stability), ("similarity_boost", args.el_similarity), ("style", args.el_style), ("speed", args.el_speed)):
        if value is not None:
            settings[name] = value
    text = " ".join(sentences)
    key = elevenlabs_cache_key(text, args.voice, args.el_model, settings, None, None)
    cached, cached_alignment = ELEVENLABS_CACHE_DIR / f"{key}.pcm", ELEVENLABS_CACHE_DIR / f"{key}.json"
    if cached.is_file() and cached_alignment.is_file():
        samples = np.frombuffer(cached.read_bytes(), dtype="<i2")
        alignment = json.loads(cached_alignment.read_text(encoding="utf-8"))
        print("ElevenLabs: 0 requests, narration taken from cache")
    else:
        if args.dry_run:
            stop_dry_run(1, len(text), args.el_model)
        report_usage(1, len(text), args.el_model, True)
        if not api_key:
            raise RuntimeError("ELEVENLABS_API_KEY is not set (put it in the local .env file)")
        samples, alignment = elevenlabs_request(text, args.voice, args.el_model, settings, None, None, api_key)
        ELEVENLABS_CACHE_DIR.mkdir(parents=True, exist_ok=True)
        cached.write_bytes(samples.tobytes())
        if alignment:
            cached_alignment.write_text(json.dumps(alignment), encoding="utf-8")
    removed = []
    if args.el_max_pause > 0:
        samples, removed = cap_long_silences(samples, args.el_max_pause)
    total = len(samples) / SAMPLE_RATE
    # Sentence boundaries from the character timing: the cut between two sentences is the middle of the pause between them.
    starts_c = (alignment or {}).get("character_start_times_seconds") or []
    ends_c = (alignment or {}).get("character_end_times_seconds") or []
    chars = (alignment or {}).get("characters") or []
    if "".join(chars) != text or len(starts_c) != len(chars):
        raise RuntimeError("ElevenLabs timing does not match the narration text; cannot derive sentence times")
    bounds = [0.0]
    offset = 0
    for index, sentence in enumerate(sentences[:-1]):
        last_char = offset + len(sentence) - 1
        next_first = last_char + 2  # the joining space sits between
        bounds.append(round(shift_time((ends_c[last_char] + starts_c[next_first]) / 2, removed), 6))
        offset += len(sentence) + 1
    bounds.append(round(total, 6))
    output_path = Path(args.output)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    sf.write(output_path, samples, SAMPLE_RATE, subtype="PCM_16")
    if args.timings:
        body = {
            "format": "voice-timings/1", "voiceId": args.voice, "speed": 1.0, "sentenceGapSeconds": 0.0, "sampleRate": SAMPLE_RATE,
            "totalSeconds": round(total, 6),
            "sentences": [{"index": i, "text": sentence, "words": len(sentence.split()), "startSeconds": bounds[i], "endSeconds": bounds[i + 1]} for i, sentence in enumerate(sentences)],
            "processing": {"mode": "elevenlabs-continuous", "maxPauseSeconds": args.el_max_pause, "removedSilences": [[round(a, 3), round(b, 3)] for a, b in removed], "note": "One request; quiet gaps of 0.2 s or more were shortened to about maxPauseSeconds (word edges and breaths kept, 10 ms crossfade; 0 = untouched); sentence times from ElevenLabs character timing, shifted for the removed silences."},
            "elevenlabs": {"modelId": args.el_model, "alignment": alignment, "alignmentTimeBase": "original audio before silence removal"},
        }
        Path(args.timings).parent.mkdir(parents=True, exist_ok=True)
        Path(args.timings).write_text(json.dumps(body, indent=2) + "\n", encoding="utf-8")
    print(f"Voice saved: {output_path}")
    print(f"Duration: {total:.1f} seconds")


def split_sentences(text):
    # Same rule as splitVoiceSentences in src/voice-timings.ts: cut after . ! or ? plus white space.
    return [part.strip() for part in re.split(r"(?<=[.!?])\s+", text.strip()) if part.strip()]


def to_pcm16(audio):
    # The very conversion soundfile applies when it writes a float signal as a 16-bit file (done by soundfile
    # itself, in memory), so processed and plainly joined audio hold identical samples.
    buffer = io.BytesIO()
    sf.write(buffer, np.asarray(audio), SAMPLE_RATE, format="WAV", subtype="PCM_16")
    buffer.seek(0)
    pcm, _ = sf.read(buffer, dtype="int16")
    return pcm


def edge_silence(pcm):
    """Samples of silence before the first and after the last audible sample."""
    audible = np.flatnonzero(np.abs(pcm.astype(np.int32)) >= SILENCE_THRESHOLD)
    if audible.size == 0:
        raise RuntimeError("A sentence came out silent")
    return int(audible[0]), int(len(pcm) - 1 - audible[-1])


def process_sentences(pieces, edge_ms, crossfade_ms, sample_rate=SAMPLE_RATE):
    """Trims the silence around every sentence to at most `edge_ms` and joins neighbours with an equal-power crossfade.

    `pieces` are the 16-bit samples of each sentence as voiced. Only silence is ever cut or overlapped:
    a crossfade is never longer than the silence the two sentences really have at that seam, so no speech
    is clipped or mixed, and no extra silence is added. Sentence times are taken from the finished audio:
    a sentence runs from the middle of the crossfade before it to the middle of the crossfade after it.
    Returns (samples, boundaries, report); boundaries has len(pieces) + 1 sample positions, from 0 to len(samples).
    """
    keep = sample_rate * edge_ms // 1000
    wanted = sample_rate * crossfade_ms // 1000
    trimmed, lead_kept, trail_kept = [], [], []
    for index, pcm in enumerate(pieces):
        lead, trail = edge_silence(pcm)
        start = max(0, lead - keep)
        end = len(pcm) - max(0, trail - keep)
        piece = pcm[start:end]
        # trimming may only remove silence: the audible samples are exactly the same before and after
        if np.count_nonzero(np.abs(pcm.astype(np.int32)) >= SILENCE_THRESHOLD) != np.count_nonzero(np.abs(piece.astype(np.int32)) >= SILENCE_THRESHOLD):
            raise RuntimeError(f"Trimming sentence {index + 1} would cut speech")
        trimmed.append(piece.astype(np.float64))
        lead_kept.append(min(lead, keep))
        trail_kept.append(min(trail, keep))

    joined = trimmed[0].copy()
    boundaries = [0]
    overlaps = []
    for index in range(1, len(trimmed)):
        overlap = min(wanted, trail_kept[index - 1], lead_kept[index], len(joined), len(trimmed[index]))
        base = len(joined) - overlap
        if overlap > 0:
            # same weights as the approved Moroccanoil processing: t = (k + 0.5) / overlap
            fade_out = np.array([math.cos((k + 0.5) / overlap * math.pi / 2) for k in range(overlap)])
            fade_in = np.array([math.sin((k + 0.5) / overlap * math.pi / 2) for k in range(overlap)])
            joined[base:] = joined[base:] * fade_out + trimmed[index][:overlap] * fade_in
        joined = np.concatenate([joined, trimmed[index][overlap:]])
        boundaries.append(base + overlap // 2)
        overlaps.append(overlap)
    boundaries.append(len(joined))

    peak = float(np.max(np.abs(joined))) if len(joined) else 0.0
    scale = 1.0
    if peak > PCM_MAX:
        # never expected (only silence is mixed), but audio must not clip
        scale = PCM_MAX / peak
        joined = joined * scale
    final = np.clip(np.rint(joined), -PCM_MAX - 1, PCM_MAX).astype(np.int16)

    # silence the listener hears across each seam, from the finished audio
    seam_silence = []
    for position in boundaries[1:-1]:
        low = high = position
        while low > 0 and abs(int(final[low - 1])) < SILENCE_THRESHOLD:
            low -= 1
        while high < len(final) and abs(int(final[high])) < SILENCE_THRESHOLD:
            high += 1
        seam_silence.append(round((high - low) * 1000 / sample_rate))
    report = {
        "edgeSilenceMs": edge_ms,
        "crossfadeMs": crossfade_ms,
        "thresholdPcm": SILENCE_THRESHOLD,
        "seamCrossfadeMs": [round(o * 1000 / sample_rate, 3) for o in overlaps],
        "seamSilenceMs": seam_silence,
        "scaledToAvoidClipping": scale != 1.0,
        "note": "Each sentence keeps at most the edge silence and neighbours are joined with an equal-power crossfade; a sentence runs from the middle of the crossfade before it to the middle of the crossfade after it.",
    }
    return final, boundaries, report


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--engine", choices=["kokoro", "pocket", "elevenlabs"], default="kokoro", help="TTS engine; pocket needs the pocket-tts package (its own Python environment) and takes --voice as a built-in voice name or a WAV path")
    parser.add_argument("--voice", default=None, help="Voice name/ID (for elevenlabs: defaults to ELEVENLABS_VOICE_ID from env/.env, then project.config.json; for other engines: af_heart)")
    parser.add_argument("--speed", type=float, default=1.0)
    parser.add_argument("--gap", type=float, default=None, help="silence between sentences, seconds (plain joining; default 0.01)")
    parser.add_argument("--edge-ms", type=int, default=None, help="keep at most this much silence at the edges of every sentence, then join with a crossfade (replaces --gap)")
    parser.add_argument("--crossfade-ms", type=int, default=None, help="crossfade between neighbouring sentences (needs --edge-ms; default 0)")
    parser.add_argument("--silence-threshold", type=int, default=None, help="16-bit sample level below which audio counts as silence when trimming sentence edges (default 10; Pocket TTS ends sentences with a quiet tail, so it needs a higher level, e.g. 60)")
    parser.add_argument("--timings", help="write exact sentence start/end times to this JSON file")
    parser.add_argument("--el-model", default="eleven_multilingual_v2", help="ElevenLabs model id (--engine elevenlabs; --voice is the ElevenLabs Voice ID)")
    parser.add_argument("--el-stability", type=float, default=None)
    parser.add_argument("--el-similarity", type=float, default=None)
    parser.add_argument("--el-style", type=float, default=None)
    parser.add_argument("--el-speed", type=float, default=None)
    parser.add_argument("--el-continuous", action="store_true", help="ElevenLabs only: voice the whole text in ONE request and keep the audio exactly as generated (no trimming, no gaps, no crossfade); sentence times come from ElevenLabs character timing")
    parser.add_argument("--el-max-pause", type=float, default=0.1, help="ElevenLabs --el-continuous only: shorten waiting gaps (quiet stretches of 0.2 s or more) to about this many seconds; word edges and breaths are kept (0 = keep the audio exactly as generated)")
    parser.add_argument("--yes", action="store_true", help="accepted for compatibility; no approval flag is needed any more (the cache is always checked first, --dry-run only reports the estimate)")
    parser.add_argument("--dry-run", action="store_true", help="ElevenLabs only: print characters, requests and cached sentences, call nothing")
    args = parser.parse_args()

    if args.speed <= 0:
        parser.error("--speed must be greater than zero")
    if args.gap is not None and args.gap < 0:
        parser.error("--gap must not be negative")
    if args.silence_threshold is not None:
        if args.silence_threshold < 1:
            parser.error("--silence-threshold must be at least 1")
        global SILENCE_THRESHOLD
        SILENCE_THRESHOLD = args.silence_threshold
    processed = args.edge_ms is not None
    if processed:
        if args.edge_ms < 0:
            parser.error("--edge-ms must not be negative")
        crossfade_ms = 0 if args.crossfade_ms is None else args.crossfade_ms
        if crossfade_ms < 0:
            parser.error("--crossfade-ms must not be negative")
        if crossfade_ms > args.edge_ms:
            parser.error("--crossfade-ms must not be longer than --edge-ms")
        if args.gap is not None and args.gap > 0:
            parser.error("--gap cannot be combined with --edge-ms: trimming and crossfading already decide the silence between sentences")
    else:
        if args.crossfade_ms is not None:
            parser.error("--crossfade-ms needs --edge-ms")
        crossfade_ms = 0
    gap = 0.01 if args.gap is None else args.gap

    with open(args.input, "r", encoding="utf-8") as file:
        data = json.load(file)

    script = data["script"]

    narration = (
        script.get("ttsNarration")
        or script["fullNarration"]
    ).strip()
    if not narration:
        raise ValueError("Script narration is empty")

    sentences = split_sentences(narration)

    if args.engine == "elevenlabs":
        args.voice = resolve_elevenlabs_voice(args.voice)
    elif not args.voice:
        args.voice = "af_heart"

    print(f"Generating voice: {args.voice}")
    print(f"Text: {narration}")

    if args.engine == "elevenlabs" and args.el_continuous:
        write_continuous_elevenlabs(args, sentences)
        return

    if args.engine == "pocket":
        from pocket_tts import TTSModel

        model = TTSModel.load_model()
        if model.sample_rate != SAMPLE_RATE:
            raise RuntimeError(f"Pocket TTS sample rate is {model.sample_rate}, expected {SAMPLE_RATE}")
        voice_state = model.get_state_for_audio_prompt(args.voice)

        def voice_sentence(sentence):
            # Pocket TTS has no speed control; each sentence is generated on its own like with Kokoro.
            return [model.generate_audio(voice_state, sentence, copy_state=True).numpy()]
    elif args.engine == "elevenlabs":
        load_dotenv()
        api_key = os.environ.get("ELEVENLABS_API_KEY", "").strip()
        settings = {}
        for name, value in (("stability", args.el_stability), ("similarity_boost", args.el_similarity), ("style", args.el_style), ("speed", args.el_speed)):
            if value is not None:
                settings[name] = value
        alignments = {}
        stats = {"requests": 0, "cached": 0, "characters": 0}
        # Check the cache for every sentence first: nothing is sent unless --yes is given for the sentences that are missing.
        missing = []
        for position, item in enumerate(sentences):
            before = sentences[position - 1] if position > 0 else None
            after = sentences[position + 1] if position + 1 < len(sentences) else None
            if not (ELEVENLABS_CACHE_DIR / f"{elevenlabs_cache_key(item, args.voice, args.el_model, settings, before, after)}.pcm").is_file():
                missing.append(item)
        if missing and args.dry_run:
            stop_dry_run(len(missing), sum(len(item) for item in missing), args.el_model)

        def voice_sentence(sentence):
            index = sentences.index(sentence) if sentence in sentences else 0
            previous_text = sentences[index - 1] if index > 0 else None
            next_text = sentences[index + 1] if index + 1 < len(sentences) else None
            key = elevenlabs_cache_key(sentence, args.voice, args.el_model, settings, previous_text, next_text)
            cached = ELEVENLABS_CACHE_DIR / f"{key}.pcm"
            cached_alignment = ELEVENLABS_CACHE_DIR / f"{key}.json"
            if cached.is_file():
                stats["cached"] += 1
                if cached_alignment.is_file():
                    alignments[sentence] = json.loads(cached_alignment.read_text(encoding="utf-8"))
                return [np.frombuffer(cached.read_bytes(), dtype="<i2")]
            stats["requests"] += 1
            stats["characters"] += len(sentence)
            if not api_key:
                raise RuntimeError("ELEVENLABS_API_KEY is not set (put it in the local .env file)")
            samples, alignment = elevenlabs_request(sentence, args.voice, args.el_model, settings, previous_text, next_text, api_key)
            ELEVENLABS_CACHE_DIR.mkdir(parents=True, exist_ok=True)
            cached.write_bytes(samples.tobytes())
            if alignment:
                cached_alignment.write_text(json.dumps(alignment), encoding="utf-8")
                alignments[sentence] = alignment
            return [samples]
    else:
        from kokoro import KPipeline

        pipeline = KPipeline(lang_code="a")

        def voice_sentence(sentence):
            return [np.asarray(audio) for _, _, audio in pipeline(sentence, voice=args.voice, speed=args.speed)]

    # Each sentence is voiced on its own and the pieces are only joined (never stretched or
    # re-pitched), so a sentence keeps the exact audio the engine produced for it.
    voiced = []
    for index, sentence in enumerate(sentences):
        parts = voice_sentence(sentence)
        if not parts:
            raise RuntimeError(f"{args.engine} did not generate audio for sentence {index + 1}: {sentence}")
        voiced.append(np.concatenate(parts))

    if args.engine == "elevenlabs":
        print(f"ElevenLabs: {stats['requests']} request(s), {stats['characters']} characters generated, {stats['cached']} sentence(s) from cache")

    processing = None
    if processed:
        audio, boundaries, processing = process_sentences([to_pcm16(piece) for piece in voiced], args.edge_ms, crossfade_ms)
        starts = boundaries[:-1]
        ends = boundaries[1:]
        applied_gap = 0.0
    else:
        gap_samples = int(round(gap * SAMPLE_RATE))
        pieces = []
        starts, ends = [], []
        cursor = 0  # samples written so far
        for index, piece in enumerate(voiced):
            starts.append(cursor)
            ends.append(cursor + len(piece))
            pieces.append(piece)
            cursor += len(piece)
            if index < len(voiced) - 1 and gap_samples > 0:
                pieces.append(np.zeros(gap_samples, dtype=piece.dtype))
                cursor += gap_samples
        audio = np.concatenate(pieces)
        applied_gap = gap

    output_path = Path(args.output)
    output_path.parent.mkdir(parents=True, exist_ok=True)

    sf.write(output_path, audio, SAMPLE_RATE, subtype="PCM_16")

    # The times describe the file that was written: its length must be what the times end at.
    written = sf.info(str(output_path)).frames
    if written != len(audio):
        raise RuntimeError(f"Written audio has {written} samples, expected {len(audio)}")

    duration = len(audio) / SAMPLE_RATE

    if args.timings:
        timings = [
            {
                "index": index,
                "text": sentence,
                "words": len(sentence.split()),
                "startSeconds": round(starts[index] / SAMPLE_RATE, 6),
                "endSeconds": round(ends[index] / SAMPLE_RATE, 6),
            }
            for index, sentence in enumerate(sentences)
        ]
        body = {
            "format": "voice-timings/1",
            "voiceId": args.voice,
            "speed": args.speed,
            "sentenceGapSeconds": applied_gap,
            "sampleRate": SAMPLE_RATE,
            "totalSeconds": round(duration, 6),
            "sentences": timings,
        }
        if processing is not None:
            body["processing"] = processing
        if args.engine == "elevenlabs":
            # Character timing reported by ElevenLabs for each sentence (informational; sentence times above come from the written WAV).
            body["elevenlabs"] = {"modelId": args.el_model, "alignment": [alignments.get(sentence) for sentence in sentences]}
        timings_path = Path(args.timings)
        timings_path.parent.mkdir(parents=True, exist_ok=True)
        with open(timings_path, "w", encoding="utf-8") as file:
            json.dump(body, file, indent=2)
            file.write("\n")

    if processing is not None:
        print(f"Edge silence kept: {args.edge_ms} ms, crossfade: {crossfade_ms} ms, silence at seams: {processing['seamSilenceMs']} ms")
    print(f"Voice saved: {output_path}")
    print(f"Duration: {duration:.1f} seconds")


if __name__ == "__main__":
    main()
