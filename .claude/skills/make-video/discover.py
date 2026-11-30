#!/usr/bin/env python3
"""Read-only helper for /make-video: lists products with source footage and says which one looks like the new one.

Usage (from the project root):
  python3 .claude/skills/make-video/discover.py            # candidates + verdict (JSON)
  python3 .claude/skills/make-video/discover.py <id>       # facts about one product directory (JSON)
  python3 .claude/skills/make-video/discover.py --check    # readiness report, no production, no API calls

It never writes files, never calls an API and never prints secrets.
"""
import json
import os
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
PRODUCTS = ROOT / "products"
VIDEO_EXT = {".mov", ".mp4", ".m4v"}
FRESH_DAYS = 3  # footage newer than this counts as a candidate for "the new product"


def stamp(path: Path) -> float:
    st = path.stat()
    return max(st.st_mtime, getattr(st, "st_birthtime", 0.0))  # birthtime = when the file was copied in


def iso(ts):
    return time.strftime("%Y-%m-%d %H:%M", time.localtime(ts)) if ts else None


def product_facts(pdir: Path) -> dict:
    vdir = pdir / "videos"
    videos = [p for p in vdir.iterdir() if p.is_file() and p.suffix.lower() in VIDEO_EXT and not p.name.startswith(".")] if vdir.is_dir() else []
    newest_video = max((stamp(p) for p in videos), default=0.0)
    # any file under output/ counts as production activity: the owner often moves finished MP4s away after review
    outputs = [p for p in (pdir / "output").rglob("*") if p.is_file()] if (pdir / "output").is_dir() else []
    newest_output = max((p.stat().st_mtime for p in outputs), default=0.0)
    rendered = [p for p in outputs if p.suffix.lower() == ".mp4"]
    variants = sorted(p.name for p in (pdir / "output" / "variants").iterdir() if p.is_dir()) if (pdir / "output" / "variants").is_dir() else []
    return {
        "id": pdir.name,
        "videoCount": len(videos),
        "newestVideo": iso(newest_video),
        "newestVideoTs": newest_video,
        "hasProductTxt": (pdir / "product.txt").is_file(),
        "mp4Files": len(rendered),
        "newestOutputActivity": iso(newest_output),
        "variants": variants,
        # footage that arrived after the last output activity is "unproduced"; an old output alone says nothing about new footage
        "footageNewerThanLastRender": bool(videos) and newest_video > newest_output,
    }


def candidates():
    rows = [product_facts(p) for p in sorted(PRODUCTS.iterdir()) if p.is_dir()] if PRODUCTS.is_dir() else []
    return [r for r in rows if r["videoCount"] > 0]


def verdict(rows):
    now = time.time()
    fresh = [r for r in rows if r["footageNewerThanLastRender"] and now - r["newestVideoTs"] < FRESH_DAYS * 86400]
    fresh.sort(key=lambda r: r["newestVideoTs"], reverse=True)
    if len(fresh) == 1:
        return {"decision": "proceed", "product": fresh[0]["id"], "reason": f"only one product has footage newer than its last output within {FRESH_DAYS} days"}
    if not fresh:
        return {"decision": "ask", "reason": "no product has recent footage that is newer than its last output; ask which product to produce"}
    return {"decision": "ask", "reason": "several plausible candidates; ask the owner which one", "candidates": [r["id"] for r in fresh]}


def check():
    report = {}
    cfg = json.loads((ROOT / "project.config.json").read_text())
    voice = cfg.get("voice", {})
    el = voice.get("elevenlabs", {})
    report["defaultProvider"] = voice.get("provider")
    report["defaultVoiceId"] = voice.get("voiceId")
    report["defaultModelId"] = el.get("modelId")
    report["mariIsDefault"] = (
        voice.get("voiceId") == "LnI9i9uodIAtSvAF2xax"
        and voice.get("provider") == "elevenlabs"
        and el.get("modelId") == "eleven_v4"
    )
    report["zaraAvailable"] = (el.get("voices") or {}).get("Zara") == "jqcCZkN6Knx8BJ5TBdYR"
    report["pocketAzelmaConfigured"] = (voice.get("pocket") or {}).get("voiceId") == "azelma"
    report["maxPauseSeconds"] = el.get("maxPauseSeconds")
    env = ROOT / ".env"
    key_present = False
    env_voice_id = os.environ.get("ELEVENLABS_VOICE_ID", "").strip()
    if env.is_file():
        for line in env.read_text().splitlines():
            s = line.strip()
            if s.startswith("ELEVENLABS_API_KEY=") and s.split("=", 1)[1].strip().strip("\"'"):
                key_present = True
            elif not env_voice_id and s.startswith("ELEVENLABS_VOICE_ID="):
                env_voice_id = s.split("=", 1)[1].strip().strip("\"'")
    report["elevenLabsKeyPresent"] = key_present  # never prints the key
    report["envVoiceIdConfigured"] = bool(env_voice_id)
    report["effectiveVoiceId"] = env_voice_id or voice.get("voiceId")
    cache = ROOT / ".elevenlabs-cache"
    report["audioCacheEntries"] = len(list(cache.glob("*.pcm"))) if cache.is_dir() else 0
    skill = Path(__file__).resolve().parent
    report["creativeStandardsFile"] = (skill / "creative-standards.md").is_file()
    report["skillFile"] = (skill / "SKILL.md").is_file()
    for rel in ["src/generate-voice.py", "src/render-smart-video.ts", "src/scan-footage.ts"]:
        report["engine:" + rel] = (ROOT / rel).is_file()
    report["venvPython"] = (ROOT / ".venv" / "bin" / "python").is_file()
    rows = candidates()
    report["productsWithFootage"] = len(rows)
    report["discovery"] = verdict(rows)
    return report


def main():
    args = sys.argv[1:]
    if args and args[0] == "--check":
        out = check()
    elif args:
        pdir = PRODUCTS / args[0]
        out = product_facts(pdir) if pdir.is_dir() else {"error": f"products/{args[0]} does not exist"}
    else:
        rows = sorted(candidates(), key=lambda r: r["newestVideoTs"], reverse=True)
        out = {"verdict": verdict(rows), "products": [{k: v for k, v in r.items() if k != "newestVideoTs"} for r in rows]}
    if isinstance(out, dict):
        out.pop("newestVideoTs", None)
    print(json.dumps(out, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
