import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  FRAME_HEIGHT,
  FRAME_WIDTH,
  FrameAnalyzer,
  FrameSplitter,
  expectedFrameCount,
  ffmpegArgs,
  frameCountTolerance,
  hardwareDecoderAvailable,
  probeDuration,
  sampleFrames,
  validateFrames,
} from "./footage-sampler.js";

const FRAME_BYTES = FRAME_WIDTH * FRAME_HEIGHT;

describe("frame count and validation", () => {
  it("matches the frame counts measured on the real Iced Tea Maker footage", () => {
    const real: Array<[number, number]> = [[15.16, 30], [7.11, 14], [29.19, 58], [19.14, 38], [5.12, 10], [12.38, 25], [19.38, 39], [8.59, 17]];
    for (const [duration, frames] of real) assert.equal(expectedFrameCount(duration), frames, String(duration));
  });

  it("accepts small differences and rejects large ones", () => {
    assert.equal(validateFrames(12, 0, 12), undefined);
    assert.equal(validateFrames(11, 0, 12), undefined);
    assert.equal(validateFrames(100, 0, 100 + frameCountTolerance(100)), undefined);
    assert.match(validateFrames(3, 0, 12) ?? "", /unexpected frame count/);
    assert.match(validateFrames(0, 0, 12) ?? "", /no frames/);
    assert.match(validateFrames(12, 17, 12) ?? "", /truncated/);
  });
});

describe("ffmpegArgs", () => {
  it("asks for 2 fps, 90x160 gray raw frames on stdout", () => {
    const args = ffmpegArgs("in.mov", { fps: 2 });
    assert.ok(args.includes("fps=2,scale=90:160,format=gray"));
    assert.deepEqual(args.slice(-3), ["-f", "rawvideo", "-"]);
    assert.ok(!args.includes("-hwaccel"));
  });

  it("adds the hardware decoder before the input only when asked", () => {
    const args = ffmpegArgs("in.mov", { fps: 2, hwaccel: "videotoolbox" });
    assert.ok(args.indexOf("-hwaccel") < args.indexOf("-i"));
    assert.equal(args[args.indexOf("-hwaccel") + 1], "videotoolbox");
  });
});

describe("FrameSplitter", () => {
  const frames = Array.from({ length: 7 }, (_, i) => Buffer.alloc(FRAME_BYTES, i + 1));
  const stream = Buffer.concat(frames);

  it("returns the same whole frames however the stream is cut", () => {
    for (const chunkSize of [1, 7, 4096, FRAME_BYTES - 1, FRAME_BYTES, FRAME_BYTES + 1, stream.length]) {
      const splitter = new FrameSplitter();
      const out: Buffer[] = [];
      for (let offset = 0; offset < stream.length; offset += chunkSize) {
        out.push(...splitter.push(stream.subarray(offset, offset + chunkSize)).map((f) => Buffer.from(f)));
        assert.ok(splitter.leftoverBytes < FRAME_BYTES, "memory stays below one frame");
      }
      assert.equal(out.length, frames.length, `chunk ${chunkSize}`);
      out.forEach((frame, i) => assert.ok(frame.equals(frames[i])));
      assert.equal(splitter.leftoverBytes, 0);
    }
  });

  it("reports stray bytes of an incomplete last frame", () => {
    const splitter = new FrameSplitter();
    splitter.push(stream.subarray(0, FRAME_BYTES + 100));
    assert.equal(splitter.leftoverBytes, 100);
  });
});

describe("FrameAnalyzer", () => {
  const flat = (value: number) => new Uint8Array(FRAME_BYTES).fill(value);

  it("measures brightness, motion, sharpness and appearance frame by frame", () => {
    const analyzer = new FrameAnalyzer();
    const first = analyzer.feed(flat(100));
    const second = analyzer.feed(flat(100));
    const third = analyzer.feed(flat(160));
    assert.deepEqual([first.t, second.t, third.t], [0, 0.5, 1]);
    assert.equal(first.motion, 0);
    assert.equal(second.motion, 0);
    assert.equal(third.motion, 60);
    assert.equal(third.luma, 160);
    assert.equal(third.sharp, 0);
    assert.equal(third.appearance?.length, 8 * 14);
  });

  it("sees edges as sharpness", () => {
    const stripes = new Uint8Array(FRAME_BYTES);
    for (let i = 0; i < FRAME_BYTES; i++) stripes[i] = (i % FRAME_WIDTH) % 2 ? 200 : 0;
    // 89 of every 90 pixels in a row have a left neighbour 200 levels away.
    assert.equal(new FrameAnalyzer().feed(stripes).sharp, 197.78);
  });

  it("keeps only the previous frame (a later change in the caller's buffer does not matter)", () => {
    const analyzer = new FrameAnalyzer();
    const buffer = flat(50);
    analyzer.feed(buffer);
    buffer.fill(250);
    assert.equal(analyzer.feed(flat(60)).motion, 10);
  });
});

describe("sampling real FFmpeg output of synthetic videos", () => {
  let dir: string;
  const files: Record<string, string> = {};
  const ffmpeg = (args: string[]) => execFileSync("ffmpeg", ["-v", "error", "-y", ...args], { stdio: "pipe" });

  before(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "footage-sampler-"));
    // 3 s of still gray followed by 3 s of moving test pattern: 6 s, 12 samples at 2 fps.
    const graph = "color=c=0x808080:s=360x640:r=30:d=3[a];testsrc2=s=360x640:r=30:d=3[b];[a][b]concat=n=2:v=1:a=0[v]";
    files.h264 = path.join(dir, "still-then-motion.mp4");
    ffmpeg(["-filter_complex", graph, "-map", "[v]", "-c:v", "libx264", "-pix_fmt", "yuv420p", files.h264]);
    files.hevc = path.join(dir, "still-then-motion-hevc.mp4");
    ffmpeg(["-filter_complex", graph, "-map", "[v]", "-c:v", "libx265", "-tag:v", "hvc1", "-x265-params", "log-level=error", "-pix_fmt", "yuv420p", files.hevc]);
    files.landscape = path.join(dir, "landscape.mp4");
    ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=640x360:r=25:d=4", "-c:v", "libx264", "-pix_fmt", "yuv420p", files.landscape]);
    files.audio = path.join(dir, "audio-only.m4a");
    ffmpeg(["-f", "lavfi", "-i", "sine=d=2", "-c:a", "aac", files.audio]);
    files.corrupt = path.join(dir, "corrupt.mp4");
    writeFileSync(files.corrupt, Buffer.from("this is not a video ".repeat(50)));
    // Stand-ins for ffmpeg: one whose hardware path fails, one whose hardware path returns too few frames.
    const wrapper = (name: string, hardwareBranch: string) => {
      const file = path.join(dir, name);
      writeFileSync(
        file,
        `#!/bin/sh
if [ "$1" = "-hide_banner" ] && [ "$2" = "-hwaccels" ]; then echo "Hardware acceleration methods:"; echo "videotoolbox"; exit 0; fi
for a in "$@"; do
  if [ "$a" = "-hwaccel" ]; then ${hardwareBranch}; fi
done
exec ffmpeg "$@"
`
      );
      chmodSync(file, 0o755);
      return file;
    };
    files.failingHardware = wrapper("ffmpeg-hw-fails", 'echo "simulated hardware failure" >&2; exit 1');
    files.shortHardware = wrapper("ffmpeg-hw-short", 'ffmpeg "$@" | head -c 43200; exit 0');
  });

  after(() => rmSync(dir, { recursive: true, force: true }));

  it("probes the duration and rejects files that are not videos", async () => {
    assert.ok(Math.abs((await probeDuration(files.h264)) - 6) < 0.1);
    await assert.rejects(probeDuration(files.audio), /No video stream/);
    await assert.rejects(probeDuration(files.corrupt), /Cannot read video/);
    await assert.rejects(probeDuration(path.join(dir, "missing.mp4")), /Cannot read video/);
  });

  it("software decoding gives 12 valid samples with motion only in the moving half", async () => {
    const result = await sampleFrames(files.h264, { decoder: "software" });
    assert.equal(result.decoder, "software");
    assert.equal(result.fallbackReason, undefined);
    assert.equal(result.samples.length, 12);
    assert.equal(result.expectedFrames, 12);
    assert.deepEqual(result.samples.map((s) => s.t), Array.from({ length: 12 }, (_, i) => i * 0.5));
    assert.ok(result.samples.every((s) => s.appearance?.length === 8 * 14));
    const still = result.samples.slice(1, 5).map((s) => s.motion);
    const moving = result.samples.slice(7).map((s) => s.motion);
    assert.ok(Math.max(...still) < 1, JSON.stringify(still));
    assert.ok(Math.min(...moving) > 3, JSON.stringify(moving));
  });

  it("a landscape source is still delivered as 90x160 frames", async () => {
    const result = await sampleFrames(files.landscape, { decoder: "software" });
    assert.equal(result.samples.length, 8);
    assert.ok(result.samples.every((s) => s.appearance?.length === 8 * 14));
  });

  it("falls back to software when the hardware run fails, with the same result", async () => {
    const reference = await sampleFrames(files.h264, { decoder: "software" });
    const result = await sampleFrames(files.h264, { decoder: "auto", ffmpegPath: files.failingHardware });
    assert.equal(result.decoder, "software");
    assert.match(result.fallbackReason ?? "", /hardware decoding failed.*simulated hardware failure/);
    assert.deepEqual(result.samples, reference.samples);
  });

  it("falls back when the hardware run returns too few frames", async () => {
    const result = await sampleFrames(files.h264, { decoder: "auto", ffmpegPath: files.shortHardware });
    assert.equal(result.decoder, "software");
    assert.match(result.fallbackReason ?? "", /unexpected frame count/);
    assert.equal(result.samples.length, 12);
  });

  it("uses software straight away when the hardware decoder is not offered", async () => {
    assert.equal(await hardwareDecoderAvailable("no-such-accelerator"), false);
    const result = await sampleFrames(files.h264, { decoder: "auto", hwaccel: "no-such-accelerator" });
    assert.equal(result.decoder, "software");
    assert.match(result.fallbackReason ?? "", /not available/);
  });

  it("does not fall back when hardware decoding was demanded", async () => {
    await assert.rejects(sampleFrames(files.h264, { decoder: "hardware", ffmpegPath: files.failingHardware }), /Hardware decoding failed/);
  });

  it("reports a clear error for unusable input", async () => {
    await assert.rejects(sampleFrames(files.audio), /No video stream/);
    await assert.rejects(sampleFrames(files.corrupt), /Cannot read video/);
  });

  it("hardware decoding, when this Mac offers it, gives the same frames within a small difference", async (t) => {
    if (!(await hardwareDecoderAvailable())) return t.skip("no VideoToolbox on this machine");
    const hardware = await sampleFrames(files.hevc, { decoder: "hardware" });
    const software = await sampleFrames(files.hevc, { decoder: "software" });
    assert.equal(hardware.decoder, "videotoolbox");
    assert.equal(hardware.samples.length, software.samples.length);
    hardware.samples.forEach((sample, i) => {
      assert.ok(Math.abs(sample.luma - software.samples[i].luma) <= 3, `frame ${i}`);
    });
  });

  it("automatic mode with a healthy hardware decoder keeps the hardware result", async (t) => {
    if (!(await hardwareDecoderAvailable())) return t.skip("no VideoToolbox on this machine");
    const result = await sampleFrames(files.hevc, { decoder: "auto" });
    assert.equal(result.decoder, "videotoolbox");
    assert.equal(result.fallbackReason, undefined);
  });

  it("keeps the result small: samples hold numbers only, not frames", async () => {
    const result = await sampleFrames(files.h264, { decoder: "software" });
    assert.ok(JSON.stringify(result.samples).length < 20_000);
  });
});
