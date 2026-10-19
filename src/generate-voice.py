import argparse
import json
import re
from pathlib import Path

import numpy as np
import soundfile as sf
from kokoro import KPipeline

SAMPLE_RATE = 24000


def split_sentences(text):
    # Same rule as splitVoiceSentences in src/voice-timings.ts: cut after . ! or ? plus white space.
    return [part.strip() for part in re.split(r"(?<=[.!?])\s+", text.strip()) if part.strip()]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--voice", default="af_heart")
    parser.add_argument("--speed", type=float, default=1.0)
    parser.add_argument("--gap", type=float, default=0.01, help="silence between sentences, seconds")
    parser.add_argument("--timings", help="write exact sentence start/end times to this JSON file")
    args = parser.parse_args()

    if args.speed <= 0:
        parser.error("--speed must be greater than zero")
    if args.gap < 0:
        parser.error("--gap must not be negative")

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

    pipeline = KPipeline(lang_code="a")
    gap_samples = int(round(args.gap * SAMPLE_RATE))

    pieces = []
    timings = []
    cursor = 0  # samples written so far

    # Each sentence is voiced on its own and the pieces are only joined (never stretched or
    # re-pitched), so a sentence keeps the exact audio Kokoro produced for it.
    for index, sentence in enumerate(sentences):
        parts = [np.asarray(audio) for _, _, audio in pipeline(sentence, voice=args.voice, speed=args.speed)]
        if not parts:
            raise RuntimeError(f"Kokoro did not generate audio for sentence {index + 1}: {sentence}")
        audio = np.concatenate(parts)
        timings.append(
            {
                "index": index,
                "text": sentence,
                "words": len(sentence.split()),
                "startSeconds": round(cursor / SAMPLE_RATE, 6),
                "endSeconds": round((cursor + len(audio)) / SAMPLE_RATE, 6),
            }
        )
        pieces.append(audio)
        cursor += len(audio)
        if index < len(sentences) - 1 and gap_samples > 0:
            pieces.append(np.zeros(gap_samples, dtype=audio.dtype))
            cursor += gap_samples

    audio = np.concatenate(pieces)

    output_path = Path(args.output)
    output_path.parent.mkdir(parents=True, exist_ok=True)

    sf.write(output_path, audio, SAMPLE_RATE)

    duration = len(audio) / SAMPLE_RATE

    if args.timings:
        timings_path = Path(args.timings)
        timings_path.parent.mkdir(parents=True, exist_ok=True)
        with open(timings_path, "w", encoding="utf-8") as file:
            json.dump(
                {
                    "format": "voice-timings/1",
                    "voiceId": args.voice,
                    "speed": args.speed,
                    "sentenceGapSeconds": args.gap,
                    "sampleRate": SAMPLE_RATE,
                    "totalSeconds": round(duration, 6),
                    "sentences": timings,
                },
                file,
                indent=2,
            )
            file.write("\n")

    print(f"Voice saved: {output_path}")
    print(f"Duration: {duration:.1f} seconds")


if __name__ == "__main__":
    main()
