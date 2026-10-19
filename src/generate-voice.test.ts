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
        audio = (0.3 * np.sin(2 * np.pi * (200 + 10 * len(text)) * t)).astype(np.float32)
        half = n // 2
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
