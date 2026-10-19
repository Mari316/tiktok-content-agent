// Stage T0-b: read a video with FFmpeg and turn it into the per-frame signals used by
// footage-scan.ts. Frames are streamed and analysed one at a time, so memory stays small no
// matter how long the video is. No AI, no files written.
//
// Decoding prefers the Mac hardware decoder (VideoToolbox) and falls back to software decoding
// when the hardware path fails or produces unusable output.

import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { appearanceVector, type Sample } from "./footage-scan.js";

const execFileAsync = promisify(execFile);

export const SAMPLE_FPS = 2;
export const FRAME_WIDTH = 90;
export const FRAME_HEIGHT = 160;
const FRAME_BYTES = FRAME_WIDTH * FRAME_HEIGHT;
const STDERR_TAIL = 4000;

export type Decoder = "videotoolbox" | "software";

export type SamplerOptions = {
  // auto: hardware first, software if it fails; hardware: hardware only; software: software only.
  decoder?: "auto" | "hardware" | "software";
  fps?: number;
  ffmpegPath?: string;
  ffprobePath?: string;
  // Name of the hardware decoder (FFmpeg -hwaccel value). Tests use a bogus one to force the fallback.
  hwaccel?: string;
  // Kill FFmpeg when a run takes longer than this. Default scales with the video length.
  timeoutMs?: number;
};

export type SampleResult = {
  samples: Sample[];
  decoder: Decoder;
  expectedFrames: number;
  durationSeconds: number;
  // Why hardware decoding was abandoned (only set when the software decoder produced the result).
  fallbackReason?: string;
};

// --- Pure helpers ----------------------------------------------------------------------

// Frames FFmpeg's fps filter produces for a video of this length (verified: round(duration*fps)).
export function expectedFrameCount(durationSeconds: number, fps = SAMPLE_FPS): number {
  return Math.max(0, Math.round(durationSeconds * fps));
}

export function frameCountTolerance(expected: number): number {
  return Math.max(2, Math.ceil(expected * 0.1));
}

// Returns an error message, or undefined when the frames look right.
export function validateFrames(frameCount: number, leftoverBytes: number, expected: number): string | undefined {
  if (leftoverBytes !== 0) return `truncated frame data (${leftoverBytes} stray bytes after ${frameCount} frames)`;
  if (frameCount === 0) return "no frames were decoded";
  if (Math.abs(frameCount - expected) > frameCountTolerance(expected)) {
    return `unexpected frame count: got ${frameCount}, expected about ${expected}`;
  }
  return undefined;
}

export function ffmpegArgs(
  input: string,
  options: { fps: number; hwaccel?: string; width?: number; height?: number }
): string[] {
  const width = options.width ?? FRAME_WIDTH;
  const height = options.height ?? FRAME_HEIGHT;
  return [
    "-v", "error", "-nostdin",
    ...(options.hwaccel ? ["-hwaccel", options.hwaccel] : []),
    "-i", input,
    "-an", "-sn",
    "-vf", `fps=${options.fps},scale=${width}:${height},format=gray`,
    "-f", "rawvideo", "-",
  ];
}

// Cuts a byte stream into whole frames however the chunks are split.
export class FrameSplitter {
  private pending: Buffer = Buffer.alloc(0);

  constructor(private readonly frameBytes = FRAME_BYTES) {}

  push(chunk: Buffer): Buffer[] {
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    const frames: Buffer[] = [];
    let offset = 0;
    while (this.pending.length - offset >= this.frameBytes) {
      frames.push(this.pending.subarray(offset, offset + this.frameBytes));
      offset += this.frameBytes;
    }
    this.pending = this.pending.subarray(offset);
    return frames;
  }

  get leftoverBytes(): number {
    return this.pending.length;
  }
}

// Turns consecutive frames into Samples. Only the previous frame is kept.
export class FrameAnalyzer {
  private previous?: Uint8Array;
  private index = 0;

  constructor(
    private readonly fps = SAMPLE_FPS,
    private readonly width = FRAME_WIDTH,
    private readonly height = FRAME_HEIGHT
  ) {}

  feed(frame: Uint8Array): Sample {
    const { width, height, previous } = this;
    let luma = 0;
    let sharp = 0;
    let motion = 0;
    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        const value = frame[row + x];
        luma += value;
        if (x > 0) sharp += Math.abs(value - frame[row + x - 1]);
        if (previous) motion += Math.abs(value - previous[row + x]);
      }
    }
    const size = width * height;
    const sample: Sample = {
      t: Math.round((this.index / this.fps) * 1000) / 1000,
      luma: Math.round((luma / size) * 10) / 10,
      motion: previous ? Math.round((motion / size) * 100) / 100 : 0,
      sharp: Math.round((sharp / size) * 100) / 100,
      appearance: appearanceVector(frame, width, height),
    };
    this.previous = Uint8Array.from(frame);
    this.index++;
    return sample;
  }
}

// --- FFmpeg I/O --------------------------------------------------------------------------

export async function probeDuration(videoPath: string, ffprobePath = "ffprobe"): Promise<number> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(ffprobePath, [
      "-v", "error", "-select_streams", "v:0",
      "-show_entries", "stream=codec_type:format=duration",
      "-of", "default=noprint_wrappers=1", videoPath,
    ]));
  } catch (error) {
    throw new Error(`Cannot read video ${videoPath}: ${(error as Error).message.split("\n")[0]}`);
  }
  if (!/codec_type=video/.test(stdout)) throw new Error(`No video stream in ${videoPath}`);
  const duration = Number(/duration=([\d.]+)/.exec(stdout)?.[1]);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error(`Cannot read the duration of ${videoPath}`);
  return duration;
}

const hardwareLists = new Map<string, Promise<string>>();

export async function hardwareDecoderAvailable(hwaccel = "videotoolbox", ffmpegPath = "ffmpeg"): Promise<boolean> {
  if (!hardwareLists.has(ffmpegPath)) {
    hardwareLists.set(
      ffmpegPath,
      execFileAsync(ffmpegPath, ["-hide_banner", "-hwaccels"]).then(
        (result) => result.stdout,
        () => ""
      )
    );
  }
  const text = await (hardwareLists.get(ffmpegPath) as Promise<string>);
  return text.split(/\s+/).includes(hwaccel);
}

type RunResult = { samples: Sample[]; leftoverBytes: number; code: number | null; stderr: string };

function runFfmpeg(
  ffmpegPath: string,
  args: string[],
  fps: number,
  maxFrames: number,
  timeoutMs: number
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    const splitter = new FrameSplitter();
    const analyzer = new FrameAnalyzer(fps);
    const samples: Sample[] = [];
    let stderr = "";
    let tooMany = false;
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      for (const frame of splitter.push(chunk)) {
        if (samples.length >= maxFrames) {
          tooMany = true;
          child.kill("SIGKILL");
          return;
        }
        samples.push(analyzer.feed(frame));
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-STDERR_TAIL);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        samples,
        leftoverBytes: splitter.leftoverBytes,
        code: tooMany ? -1 : code,
        stderr: tooMany ? `${stderr}\nmore frames than expected` : stderr,
      });
    });
  });
}

// Samples a video at SAMPLE_FPS, 90x160 gray. Hardware decoding first when available; software
// decoding if the hardware run fails or its output does not validate. Throws a clear error when
// no decoder works.
export async function sampleFrames(videoPath: string, options: SamplerOptions = {}): Promise<SampleResult> {
  const fps = options.fps ?? SAMPLE_FPS;
  const ffmpegPath = options.ffmpegPath ?? "ffmpeg";
  const hwaccel = options.hwaccel ?? "videotoolbox";
  const mode = options.decoder ?? "auto";
  const durationSeconds = await probeDuration(videoPath, options.ffprobePath);
  const expected = expectedFrameCount(durationSeconds, fps);
  const maxFrames = expected + frameCountTolerance(expected) + 1;
  const timeoutMs = options.timeoutMs ?? Math.max(120_000, Math.ceil(durationSeconds * 8000));

  const attempt = async (accel?: string): Promise<{ samples?: Sample[]; error?: string }> => {
    const run = await runFfmpeg(ffmpegPath, ffmpegArgs(videoPath, { fps, hwaccel: accel }), fps, maxFrames, timeoutMs);
    if (run.code !== 0) {
      return { error: `ffmpeg exited with code ${run.code}: ${run.stderr.trim().split("\n").slice(-2).join(" | ")}` };
    }
    const problem = validateFrames(run.samples.length, run.leftoverBytes, expected);
    return problem ? { error: problem } : { samples: run.samples };
  };

  let fallbackReason: string | undefined;
  if (mode !== "software") {
    const available = mode === "hardware" || (await hardwareDecoderAvailable(hwaccel, ffmpegPath));
    if (available) {
      const result = await attempt(hwaccel);
      if (result.samples) {
        return { samples: result.samples, decoder: "videotoolbox", expectedFrames: expected, durationSeconds };
      }
      if (mode === "hardware") throw new Error(`Hardware decoding failed for ${videoPath}: ${result.error}`);
      fallbackReason = `hardware decoding failed: ${result.error}`;
    } else {
      fallbackReason = `hardware decoder "${hwaccel}" is not available`;
    }
  }

  const software = await attempt();
  if (!software.samples) throw new Error(`Software decoding failed for ${videoPath}: ${software.error}`);
  return { samples: software.samples, decoder: "software", expectedFrames: expected, durationSeconds, fallbackReason };
}
