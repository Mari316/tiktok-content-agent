import argparse
import io
import json
import math
import re
from pathlib import Path

import numpy as np
import soundfile as sf

SAMPLE_RATE = 24000
PCM_MAX = 32767
# Samples quieter than this (16-bit scale) count as silence when looking for the edges of a sentence.
SILENCE_THRESHOLD = 10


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
    parser.add_argument("--engine", choices=["kokoro", "pocket"], default="kokoro", help="TTS engine; pocket needs the pocket-tts package (its own Python environment) and takes --voice as a built-in voice name or a WAV path")
    parser.add_argument("--voice", default="af_heart")
    parser.add_argument("--speed", type=float, default=1.0)
    parser.add_argument("--gap", type=float, default=None, help="silence between sentences, seconds (plain joining; default 0.01)")
    parser.add_argument("--edge-ms", type=int, default=None, help="keep at most this much silence at the edges of every sentence, then join with a crossfade (replaces --gap)")
    parser.add_argument("--crossfade-ms", type=int, default=None, help="crossfade between neighbouring sentences (needs --edge-ms; default 0)")
    parser.add_argument("--silence-threshold", type=int, default=None, help="16-bit sample level below which audio counts as silence when trimming sentence edges (default 10; Pocket TTS ends sentences with a quiet tail, so it needs a higher level, e.g. 60)")
    parser.add_argument("--timings", help="write exact sentence start/end times to this JSON file")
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

    print(f"Generating voice: {args.voice}")
    print(f"Text: {narration}")

    if args.engine == "pocket":
        from pocket_tts import TTSModel

        model = TTSModel.load_model()
        if model.sample_rate != SAMPLE_RATE:
            raise RuntimeError(f"Pocket TTS sample rate is {model.sample_rate}, expected {SAMPLE_RATE}")
        voice_state = model.get_state_for_audio_prompt(args.voice)

        def voice_sentence(sentence):
            # Pocket TTS has no speed control; each sentence is generated on its own like with Kokoro.
            return [model.generate_audio(voice_state, sentence, copy_state=True).numpy()]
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
