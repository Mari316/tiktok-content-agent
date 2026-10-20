import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { splitVoiceSentences, timingsForNarration } from "./voice-timings.js";

// The real src/generate-voice.py is run against a tiny fake `kokoro` package, so no model is needed.
// It voices each sentence with a sine wave whose length and pitch depend on the sentence text, so the
// tests can tell exactly what was produced.
const python = path.resolve(".venv", "bin", "python");
const haveVenv = existsSync(python);
const STUB = `
import json, os
import numpy as np

class KPipeline:
    def __init__(self, lang_code="a"):
        self.lang = lang_code

    def __call__(self, text, voice="af_heart", speed=1.0, split_pattern=None):
        with open(os.environ["STUB_LOG"], "a") as log:
            log.write(json.dumps({"text": text, "voice": voice, "speed": speed, "lang": self.lang}) + "\\n")
        n = int(24000 * 0.1 * len(text.split()) / speed)
        t = np.arange(n) / 24000.0
        loud = "loud" in text.split()
        audio = (0.99 if loud else 0.3) * np.sin(2 * np.pi * (200 + 10 * len(text)) * t)
        audio = audio.astype(np.float32)
        if "silent" in text.split():
            audio = np.zeros(n, dtype=np.float32)
        # words like lead400 / trail300 add that many milliseconds of silence before / after the speech
        import re
        lead = sum(int(m) for m in re.findall(r"lead(\\d+)", text))
        trail = sum(int(m) for m in re.findall(r"trail(\\d+)", text))
        audio = np.concatenate([np.zeros(24 * lead, dtype=np.float32), audio, np.zeros(24 * trail, dtype=np.float32)])
        half = len(audio) // 2
        yield text, "ps", audio[:half]
        yield text, "ps", audio[half:]
`;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "generate-voice-"));
  mkdirSync(path.join(dir, "stub", "kokoro"), { recursive: true });
  writeFileSync(path.join(dir, "stub", "kokoro", "__init__.py"), STUB);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

type Wav = { sampleRate: number; channels: number; bits: number; samples: Int16Array };
function readWav(file: string): Wav {
  const buffer = readFileSync(file);
  assert.equal(buffer.toString("ascii", 0, 4), "RIFF");
  let offset = 12;
  let sampleRate = 0, channels = 0, bits = 0;
  while (offset < buffer.length) {
    const id = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    if (id === "fmt ") {
      channels = buffer.readUInt16LE(offset + 10);
      sampleRate = buffer.readUInt32LE(offset + 12);
      bits = buffer.readUInt16LE(offset + 22);
    }
    if (id === "data") {
      const data = buffer.subarray(offset + 8, offset + 8 + size);
      return { sampleRate, channels, bits, samples: new Int16Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.length)) };
    }
    offset += 8 + size + (size % 2);
  }
  throw new Error("no data chunk");
}

function runVoice(narration: string, extraArgs: string[] = [], script: Record<string, string> = { fullNarration: narration }) {
  const input = path.join(dir, "script.json");
  const output = path.join(dir, "voice.wav");
  const timings = path.join(dir, "timings.json");
  const log = path.join(dir, "calls.jsonl");
  rmSync(log, { force: true });
  writeFileSync(input, JSON.stringify({ script }));
  const stdout = execFileSync(python, ["src/generate-voice.py", "--input", input, "--output", output, "--timings", timings, ...extraArgs], {
    env: { ...process.env, PYTHONPATH: path.join(dir, "stub"), STUB_LOG: log },
    encoding: "utf8",
  });
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  return { stdout, wav: readWav(output), timings: JSON.parse(readFileSync(timings, "utf8")), calls, output };
}
const expectedLength = (text: string, speed: number) => Math.floor((24000 * 0.1 * text.split(/\s+/).length) / speed) ;

const NARRATION = "Ever wished you could make tea? It brews up to 3 quarts, perfect for gatherings. Grab yours now!";

describe("voicing one sentence at a time", { skip: !haveVenv && "no .venv python" }, () => {
  it("asks Kokoro for each sentence separately with the same voice and speed, wording untouched", () => {
    const { calls } = runVoice(NARRATION, ["--voice", "af_heart", "--speed", "1.0"]);
    assert.deepEqual(calls.map((c) => c.text), splitVoiceSentences(NARRATION));
    assert.ok(calls.every((c) => c.voice === "af_heart" && c.speed === 1 && c.lang === "a"));
    assert.equal(calls.map((c) => c.text).join(" "), NARRATION);
  });

  it("passes the requested speed to Kokoro only (the joined audio is never stretched)", () => {
    const { calls, wav } = runVoice(NARRATION, ["--speed", "0.9", "--gap", "0"]);
    assert.ok(calls.every((c) => c.speed === 0.9));
    const sentences = splitVoiceSentences(NARRATION);
    assert.equal(wav.samples.length, sentences.reduce((sum, s) => sum + expectedLength(s, 0.9), 0));
  });

  it("joins the sentences with the exact silence and nothing else", () => {
    const { wav, timings } = runVoice(NARRATION, ["--gap", "0.05"]);
    const sentences = splitVoiceSentences(NARRATION);
    const gap = Math.round(0.05 * 24000);
    const lengths = sentences.map((s) => expectedLength(s, 1));
    assert.equal(wav.samples.length, lengths.reduce((a, b) => a + b, 0) + gap * (sentences.length - 1));
    let cursor = 0;
    sentences.forEach((sentence, i) => {
      // the sentence audio is exactly the stub's sine wave: no pitch or speed change
      const frequency = 200 + 10 * sentence.length;
      for (const k of [0, 1, 7, 100, lengths[i] - 1]) {
        const expected = Math.round(0.3 * Math.sin(2 * Math.PI * frequency * (k / 24000)) * 32767);
        assert.ok(Math.abs(wav.samples[cursor + k] - expected) <= 2, `sentence ${i} sample ${k}`);
      }
      cursor += lengths[i];
      if (i < sentences.length - 1) {
        assert.ok(wav.samples.subarray(cursor, cursor + gap).every((v) => v === 0), `silence after sentence ${i}`);
        cursor += gap;
      }
    });
    assert.equal(timings.sentences.length, sentences.length);
  });

  it("saves exact start and end times, in order, ending inside the audio", () => {
    const { wav, timings } = runVoice(NARRATION, ["--gap", "0.05"]);
    const rate = 24000;
    const sentences = splitVoiceSentences(NARRATION);
    let cursor = 0;
    timings.sentences.forEach((item: { index: number; text: string; words: number; startSeconds: number; endSeconds: number }, i: number) => {
      const length = expectedLength(sentences[i], 1);
      assert.equal(item.index, i);
      assert.equal(item.text, sentences[i]);
      assert.equal(item.words, sentences[i].split(/\s+/).length);
      assert.ok(Math.abs(item.startSeconds - cursor / rate) < 1e-6);
      assert.ok(Math.abs(item.endSeconds - (cursor + length) / rate) < 1e-6);
      cursor += length + Math.round(0.05 * rate);
    });
    assert.ok(Math.abs(timings.totalSeconds - wav.samples.length / rate) < 1e-5);
    assert.equal(timings.format, "voice-timings/1");
    assert.equal(timings.sentenceGapSeconds, 0.05);
    assert.equal(timings.sampleRate, 24000);
    assert.ok(timingsForNarration(timings, NARRATION), "the TypeScript reader accepts what Python wrote");
  });

  it("the default silence is 0.01 s", () => {
    const { timings } = runVoice(NARRATION);
    assert.equal(timings.sentenceGapSeconds, 0.01);
    const [a, b] = timings.sentences;
    assert.ok(Math.abs(b.startSeconds - a.endSeconds - 0.01) < 1e-4);
  });

  it("keeps 24 kHz mono 16-bit quality", () => {
    const { wav } = runVoice(NARRATION);
    assert.deepEqual([wav.sampleRate, wav.channels, wav.bits], [24000, 1, 16]);
  });

  it("works with one sentence, no gap, and question or exclamation marks", () => {
    const one = runVoice("Just one sentence here.");
    assert.equal(one.calls.length, 1);
    assert.equal(one.timings.sentences.length, 1);
    assert.equal(one.timings.sentences[0].startSeconds, 0);
    const noGap = runVoice(NARRATION, ["--gap", "0"]);
    for (let i = 1; i < noGap.timings.sentences.length; i++) assert.ok(Math.abs(noGap.timings.sentences[i].startSeconds - noGap.timings.sentences[i - 1].endSeconds) < 1e-6);
    assert.equal(runVoice("Really? Yes! Done.").calls.length, 3);
  });

  it("prefers ttsNarration over fullNarration, and uses the same sentence rule as the TypeScript side", () => {
    const tts = "First one, now. Second one!";
    const result = runVoice("ignored", [], { fullNarration: "Something else entirely.", ttsNarration: tts });
    assert.deepEqual(result.calls.map((c) => c.text), splitVoiceSentences(tts));
    for (const text of ["Wow!!  Really?!   Yes.", "It holds 3.5 quarts. Done", "Hello. World. Again."]) {
      assert.deepEqual(runVoice(text).calls.map((c) => c.text), splitVoiceSentences(text), text);
    }
  });

  it("rejects an empty narration, a bad speed and a bad gap, and writes nothing", () => {
    assert.throws(() => runVoice("   "), /Script narration is empty|Command failed/);
    assert.equal(existsSync(path.join(dir, "voice.wav")), false);
    assert.throws(() => runVoice(NARRATION, ["--speed", "0"]), /Command failed/);
    assert.throws(() => runVoice(NARRATION, ["--gap", "-1"]), /Command failed/);
  });
});


// --- The approved post-processing: trim the edges of every sentence, crossfade the neighbours ----------

const RATE = 24000;
const THRESHOLD = 10;
const audible = (x: Int16Array) => x.reduce((n, v) => n + (Math.abs(v) >= THRESHOLD ? 1 : 0), 0);

// An independent restatement of the rule, used as the oracle: edges trimmed to `edgeMs`, neighbours crossfaded for
// at most `fadeMs` and never longer than the silence both sentences really have at that seam.
function oracle(pieces: Int16Array[], edgeMs: number, fadeMs: number) {
  const keep = Math.floor((RATE * edgeMs) / 1000);
  const wanted = Math.floor((RATE * fadeMs) / 1000);
  const parts = pieces.map((pcm) => {
    const first = pcm.findIndex((v) => Math.abs(v) >= THRESHOLD);
    let last = pcm.length - 1;
    while (last >= 0 && Math.abs(pcm[last]) < THRESHOLD) last--;
    const lead = first, trail = pcm.length - 1 - last;
    return { samples: Array.from(pcm.subarray(Math.max(0, lead - keep), pcm.length - Math.max(0, trail - keep))), lead: Math.min(lead, keep), trail: Math.min(trail, keep) };
  });
  let joined = parts[0].samples.slice();
  const boundaries = [0];
  for (let i = 1; i < parts.length; i++) {
    const overlap = Math.min(wanted, parts[i - 1].trail, parts[i].lead);
    const base = joined.length - overlap;
    for (let k = 0; k < overlap; k++) {
      const t = ((k + 0.5) / overlap) * (Math.PI / 2);
      joined[base + k] = joined[base + k] * Math.cos(t) + parts[i].samples[k] * Math.sin(t);
    }
    joined = joined.concat(parts[i].samples.slice(overlap));
    boundaries.push(base + Math.floor(overlap / 2));
  }
  boundaries.push(joined.length);
  return { samples: Int16Array.from(joined.map((v) => Math.max(-32768, Math.min(32767, Math.round(v))))), boundaries };
}

const sentencesOf = (text: string) => splitVoiceSentences(text);
const runRawPieces = (text: string) => {
  const raw = runVoice(text, ["--gap", "0"]);
  return raw.timings.sentences.map((s: { startSeconds: number; endSeconds: number }) => raw.wav.samples.slice(Math.round(s.startSeconds * RATE), Math.round(s.endSeconds * RATE)));
};
const PADDED = "Alpha beta lead400 trail300. Gamma delta lead250 trail500 epsilon. Zeta eta lead900 trail2000. Theta iota lead300 trail60.";
const processedArgs = ["--edge-ms", "120", "--crossfade-ms", "20"];

describe("trimming and crossfading sentence edges (the approved Kokoro processing)", { skip: !haveVenv && "no .venv python" }, () => {
  it("equals the rule applied to the raw sentences, sample for sample", () => {
    const pieces = runRawPieces(PADDED);
    const expected = oracle(pieces, 120, 20);
    const { wav, timings } = runVoice(PADDED, processedArgs);
    assert.equal(wav.samples.length, expected.samples.length);
    assert.deepEqual(Array.from(wav.samples), Array.from(expected.samples));
    assert.deepEqual(timings.sentences.map((s: { startSeconds: number }) => Math.round(s.startSeconds * RATE)), expected.boundaries.slice(0, -1));
  });

  it("keeps every audible sample: nothing is clipped, only silence is cut", () => {
    const pieces = runRawPieces(PADDED);
    const { wav } = runVoice(PADDED, processedArgs);
    assert.equal(audible(wav.samples), pieces.reduce((n: number, p: Int16Array) => n + audible(p), 0));
  });

  it("sentence times come from the processed audio: contiguous, from 0 to exactly the end of the file", () => {
    const { wav, timings } = runVoice(PADDED, processedArgs);
    const items = timings.sentences as Array<{ index: number; text: string; startSeconds: number; endSeconds: number }>;
    assert.equal(items[0].startSeconds, 0);
    assert.ok(Math.abs(items[items.length - 1].endSeconds - wav.samples.length / RATE) < 1e-6);
    assert.ok(Math.abs(timings.totalSeconds - wav.samples.length / RATE) < 1e-6);
    items.forEach((item, i) => {
      assert.equal(item.index, i);
      assert.equal(item.text, sentencesOf(PADDED)[i]);
      if (i > 0) assert.ok(Math.abs(item.startSeconds - items[i - 1].endSeconds) < 1e-9, "no gap and no overlap between sentence times");
    });
    assert.equal(timings.sentenceGapSeconds, 0, "no extra gap is added");
    assert.deepEqual([timings.processing.edgeSilenceMs, timings.processing.crossfadeMs], [120, 20]);
    assert.ok(timingsForNarration(timings, PADDED), "the TypeScript reader accepts what Python wrote");
  });

  it("every boundary falls in silence, so a sentence time never cuts a word", () => {
    const { wav, timings } = runVoice(PADDED, processedArgs);
    for (const item of timings.sentences.slice(1) as Array<{ startSeconds: number }>) {
      const at = Math.round(item.startSeconds * RATE);
      assert.ok(wav.samples.subarray(at - 100, at + 100).every((v) => Math.abs(v) < THRESHOLD), `silence around ${item.startSeconds}`);
    }
  });

  it("never mixes speech: the crossfade window holds only silence", () => {
    const { wav, timings } = runVoice(PADDED, processedArgs);
    const fades = timings.processing.seamCrossfadeMs as number[];
    (timings.sentences.slice(1) as Array<{ startSeconds: number }>).forEach((item, i) => {
      const at = Math.round(item.startSeconds * RATE);
      const half = Math.ceil((fades[i] * RATE) / 2000);
      assert.ok(wav.samples.subarray(at - half, at + half).every((v) => v === 0), `seam ${i}`);
    });
  });

  it("keeps at most the edge silence: the pause between sentences is bounded", () => {
    const { timings } = runVoice(PADDED, processedArgs);
    // two edges of 120 ms joined with a 20 ms crossfade give 220 ms, however long the voice's own silence was
    for (const ms of timings.processing.seamSilenceMs as number[]) assert.ok(ms <= 221, `${ms} ms`);
    assert.deepEqual(timings.processing.seamCrossfadeMs, [20, 20, 20]);
  });

  it("a sentence that has almost no silence at its edge is joined without cutting or overlapping speech", () => {
    const text = "Alpha beta. Gamma delta lead10 trail10. Epsilon zeta.";
    const pieces = runRawPieces(text);
    const { wav, timings } = runVoice(text, processedArgs);
    assert.equal(audible(wav.samples), pieces.reduce((n: number, p: Int16Array) => n + audible(p), 0));
    // the crossfade is only as long as the silence both sides really have at the seam
    for (const ms of timings.processing.seamCrossfadeMs as number[]) assert.ok(ms < 20.01 && ms <= 10.1, `${ms} ms`);
    assert.deepEqual(Array.from(wav.samples), Array.from(oracle(pieces, 120, 20).samples));
  });

  it("with no silence at all at the seams the sentences are simply joined: no gap, no overlap", () => {
    const text = "Alpha beta. Gamma delta. Epsilon zeta.";
    const raw = runVoice(text, ["--gap", "0"]);
    const { wav, timings } = runVoice(text, processedArgs);
    assert.ok(Math.abs(wav.samples.length - raw.wav.samples.length) <= 6, `${wav.samples.length} vs ${raw.wav.samples.length}`);
    for (const ms of timings.processing.seamCrossfadeMs as number[]) assert.ok(ms < 0.2, `${ms} ms`);
  });

  it("trimming without a crossfade only trims: sentences are joined directly", () => {
    const pieces = runRawPieces(PADDED);
    const { wav, timings } = runVoice(PADDED, ["--edge-ms", "120"]);
    assert.deepEqual(Array.from(wav.samples), Array.from(oracle(pieces, 120, 0).samples));
    assert.deepEqual(timings.processing.seamCrossfadeMs, [0, 0, 0]);
    assert.equal(timings.sentenceGapSeconds, 0);
  });

  it("loud speech does not clip", () => {
    const text = "Alpha loud beta lead400 trail400. Gamma loud delta lead400 trail400.";
    const raw = runVoice(text, ["--gap", "0"]);
    const { wav, timings } = runVoice(text, processedArgs);
    const peak = (x: Int16Array) => x.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    assert.ok(peak(wav.samples) <= peak(raw.wav.samples), "never louder than the voiced sentences");
    assert.ok(peak(wav.samples) < 32767);
    assert.equal(timings.processing.scaledToAvoidClipping, false);
  });

  it("asks Kokoro for the same sentences with the same voice and speed, wording untouched", () => {
    const { calls } = runVoice(PADDED, [...processedArgs, "--voice", "af_heart", "--speed", "1.0"]);
    assert.deepEqual(calls.map((c) => c.text), sentencesOf(PADDED));
    assert.ok(calls.every((c) => c.voice === "af_heart" && c.speed === 1));
  });

  it("keeps 24 kHz mono 16-bit quality", () => {
    const { wav } = runVoice(PADDED, processedArgs);
    assert.deepEqual([wav.sampleRate, wav.channels, wav.bits], [24000, 1, 16]);
  });

  it("works with a single sentence", () => {
    const { wav, timings } = runVoice("Alone here lead500 trail500.", processedArgs);
    assert.equal(timings.sentences.length, 1);
    assert.equal(timings.sentences[0].startSeconds, 0);
    assert.ok(Math.abs(timings.sentences[0].endSeconds - wav.samples.length / RATE) < 1e-6);
    assert.deepEqual(timings.processing.seamCrossfadeMs, []);
  });

  it("fails clearly, and writes nothing, for a silent sentence", () => {
    assert.throws(() => runVoice("Fine one. Silent silent lead100.", processedArgs), /Command failed/);
    assert.equal(existsSync(path.join(dir, "voice.wav")), false);
  });

  it("refuses incompatible settings instead of adding a second gap or applying two kinds of joining", () => {
    assert.throws(() => runVoice(PADDED, [...processedArgs, "--gap", "0.05"]), /Command failed/);
    assert.throws(() => runVoice(PADDED, ["--crossfade-ms", "20"]), /Command failed/);
    assert.throws(() => runVoice(PADDED, ["--edge-ms", "10", "--crossfade-ms", "20"]), /Command failed/);
    assert.throws(() => runVoice(PADDED, ["--edge-ms", "-1"]), /Command failed/);
    // a gap of zero asks for nothing extra, so it is compatible
    assert.ok(runVoice(PADDED, [...processedArgs, "--gap", "0"]).wav.samples.length > 0);
  });

  it("the plain gap mode is unchanged (backward compatible)", () => {
    const { timings, wav } = runVoice(NARRATION, ["--gap", "0.05"]);
    assert.equal(timings.processing, undefined);
    assert.equal(timings.sentenceGapSeconds, 0.05);
    assert.equal(wav.samples.length, splitVoiceSentences(NARRATION).reduce((n, s) => n + expectedLength(s, 1), 0) + Math.round(0.05 * RATE) * 2);
  });
});

// The approved Moroccanoil voice is the regression reference: the same raw sentences must give the same file.
const APPROVED = path.resolve("products", "moroccanoil", "output", "variants", "e3d-001");
const haveReference = ["voice.raw.wav", "voice.raw.timings.json", "voice.wav", "script.json"].every((f) => existsSync(path.join(APPROVED, f)));

describe("regression: the approved Moroccanoil voice", { skip: (!haveVenv && "no .venv python") || (!haveReference && "approved Moroccanoil files are not on this machine") }, () => {
  it("processing its raw sentences reproduces the approved voice.wav and sentence times", () => {
    const code = `
import importlib.util, json, sys
import numpy as np, soundfile as sf
spec = importlib.util.spec_from_file_location("gv", "src/generate-voice.py"); gv = importlib.util.module_from_spec(spec); spec.loader.exec_module(gv)
raw, rate = sf.read(sys.argv[1] + "/voice.raw.wav", dtype="int16")
meta = json.load(open(sys.argv[1] + "/voice.raw.timings.json"))
pieces = [raw[round(s["startSeconds"] * rate):round(s["endSeconds"] * rate)] for s in meta["sentences"]]
final, bounds, report = gv.process_sentences(pieces, 120, 20)
approved, _ = sf.read(sys.argv[1] + "/voice.wav", dtype="int16")
timings = json.load(open(sys.argv[1] + "/script.json"))["voiceTimings"]["sentences"]
approvedBounds = [timings[0]["startSeconds"]] + [t["endSeconds"] for t in timings]
print(json.dumps({"same": bool(len(final) == len(approved) and (final == approved).all()), "boundaryMs": max(abs(b / rate - a) for b, a in zip(bounds, approvedBounds)) * 1000, "seam": report["seamSilenceMs"]}))
`;
    const out = JSON.parse(execFileSync(python, ["-c", code, APPROVED], { env: { ...process.env, PYTHONPATH: path.join(dir, "stub"), STUB_LOG: path.join(dir, "unused.jsonl") }, encoding: "utf8" }).trim().split("\n").pop() as string);
    assert.equal(out.same, true, "sample-identical to the approved voice.wav");
    assert.ok(out.boundaryMs < 1, `sentence times differ by ${out.boundaryMs} ms (the approved file stores milliseconds)`);
    assert.deepEqual(out.seam, [220, 220, 220, 220, 220]);
  });
});
