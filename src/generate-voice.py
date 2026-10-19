
import argparse
import json
from pathlib import Path

import numpy as np
import soundfile as sf
from kokoro import KPipeline


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--voice", default="af_heart")
    parser.add_argument("--speed", type=float, default=1.0)
    args = parser.parse_args()

    if args.speed <= 0:
        parser.error("--speed must be greater than zero")

    with open(args.input, "r", encoding="utf-8") as file:
        data = json.load(file)

    script = data["script"]

    narration = (
        script.get("ttsNarration")
        or script["fullNarration"]
    ).strip()
    if not narration:
        raise ValueError("Script narration is empty")

    print(f"Generating voice: {args.voice}")
    print(f"Text: {narration}")

    pipeline = KPipeline(lang_code="a")
    audio_parts = []

    for _, _, audio in pipeline(
        narration,
        voice=args.voice,
        speed=args.speed,
    ):
        audio_parts.append(np.asarray(audio))

    if not audio_parts:
        raise RuntimeError("Kokoro did not generate audio")

    audio = np.concatenate(audio_parts)

    output_path = Path(args.output)
    output_path.parent.mkdir(parents=True, exist_ok=True)

    sf.write(output_path, audio, 24000)

    duration = len(audio) / 24000

    print(f"Voice saved: {output_path}")
    print(f"Duration: {duration:.1f} seconds")


if __name__ == "__main__":
    main()
