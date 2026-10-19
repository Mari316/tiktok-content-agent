// Stage T1-c: ask the local Vision model about ONE frame of a moment. FFmpeg and Ollama are
// reached through small injectable functions, so everything here can be tested without either.
//
// One frame per moment (the strongest-motion second for moving windows, the middle for quiet
// ones), 320 px wide, temperature 0, 4096 tokens of context: the configuration measured in the
// micro-benchmark (about 15 s per call). The answers are uncertain evidence, never verified
// actions: how far each one is believed is decided later (moment-tags.ts, visual-cues.ts).
// A missing, malformed or unsupported answer is UNKNOWN (null), never "false".

import { spawn } from "node:child_process";
import { CUES, CUE_NAMES, isCueName, type CueName } from "./visual-cues.js";
import {
  FRAME_COVERAGE_RADIUS,
  INDEPENDENT_FRAME_GAP,
  addedCoverage,
  makeTag,
  normalizeAnswers,
  type Answer,
  type MomentRef,
  type MomentTag,
} from "./moment-tags.js";

// Version of the cue panel and its wording. Answers cached under another version are void.
export const PANEL_VERSION = 1;
export const FRAME_WIDTH_PX = 320;
export const OLLAMA_TEMPERATURE = 0;
export const OLLAMA_NUM_CTX = 4096;
const END_MARGIN = 0.05;
const round3 = (value: number) => Math.round(value * 1000) / 1000;

export type VisionOptions = {
  // From config.models.vision and config.models.ollamaUrl.
  model: string;
  ollamaUrl: string;
  cues?: CueName[];
  ffmpegPath?: string;
  ffmpegTimeoutMs?: number;
  ollamaTimeoutMs?: number;
  // Tries per step (frame extraction, model call).
  maxAttempts?: number;
  retryDelayMs?: number;
};

export type FfmpegResult = { stdout: Buffer; stderr: string; code: number | null };

export type VisionDeps = {
  runFfmpeg?: (args: string[], timeoutMs: number) => Promise<FfmpegResult>;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
};

// --- Which frame ---------------------------------------------------------------------

type Timed = Pick<MomentRef, "startSeconds" | "durationSeconds" | "quiet" | "peakSeconds">;

const insideWindow = (moment: Timed, seconds: number) =>
  round3(Math.min(Math.max(seconds, moment.startSeconds), moment.startSeconds + moment.durationSeconds - END_MARGIN));

// The strongest-motion second for moving windows; the middle for quiet ones, where the "peak"
// is only noise. Always strictly inside the window.
export function chooseFrameSeconds(moment: Timed): number {
  const middle = moment.startSeconds + moment.durationSeconds / 2;
  const wanted = !moment.quiet && Number.isFinite(moment.peakSeconds) ? (moment.peakSeconds as number) : middle;
  return insideWindow(moment, wanted);
}

// The second frame goes where the first one saw least: of the possible positions (a full second
// of video inside either end of the window, or the very edge) the one that shows the most time the
// first frame did not, and is at least INDEPENDENT_FRAME_GAP away from it. A middle-of-the-window
// choice missed an action that began in the last third of the window. null when the window is too
// short to hold two independent frames.
export function confirmationFrameSeconds(moment: Timed, primarySeconds: number): number | null {
  const end = moment.startSeconds + moment.durationSeconds;
  const candidates = [
    end - FRAME_COVERAGE_RADIUS,
    moment.startSeconds + FRAME_COVERAGE_RADIUS,
    end - END_MARGIN,
    moment.startSeconds + END_MARGIN,
  ].map((seconds) => insideWindow(moment, seconds));
  let best: { seconds: number; added: number; distance: number } | null = null;
  for (const seconds of candidates) {
    const distance = Math.abs(seconds - primarySeconds);
    if (distance < INDEPENDENT_FRAME_GAP - 1e-9) continue;
    const added = addedCoverage(moment, [primarySeconds], seconds);
    if (!best || added > best.added + 1e-9 || (Math.abs(added - best.added) <= 1e-9 && (distance > best.distance + 1e-9 || (Math.abs(distance - best.distance) <= 1e-9 && seconds > best.seconds)))) {
      best = { seconds, added, distance };
    }
  }
  return best ? best.seconds : null;
}

// --- Prompt and answer ------------------------------------------------------------------

// Neutral by design: it never mentions the script, the advertisement or the product name.
export function buildPrompt(cues: CueName[] = [...CUE_NAMES]): string {
  const questions = cues.map((name) => `- ${name}: ${CUES.find((cue) => cue.name === name)?.question}`);
  const shape = cues.map((name) => `"${name}": true | false | null`).join(", ");
  return [
    "You are looking at one frame from a short video clip showing a product.",
    "For each key below, answer true only if it is clearly visible in this frame, false if it clearly is not, and null if you cannot tell. Do not guess.",
    "",
    ...questions,
    "",
    `Answer ONLY with a JSON object that has exactly these keys and no others: { ${shape} }`,
  ].join("\n");
}

export type ParsedAnswer = {
  answers: Partial<Record<CueName, Answer>>;
  // The reply was a JSON object (it may still say "unknown" for everything).
  valid: boolean;
  problems: string[];
};

function jsonObject(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}

// Strict: only true, false or null for the requested cue keys count. Everything else (a missing
// key, "yes", 1, a nested value) becomes null = unknown. Unknown keys are ignored.
export function parseModelAnswer(raw: string, cues: CueName[] = [...CUE_NAMES]): ParsedAnswer {
  const unknown = Object.fromEntries(cues.map((cue) => [cue, null])) as Partial<Record<CueName, Answer>>;
  const parsed = typeof raw === "string" ? jsonObject(raw) : undefined;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { answers: unknown, valid: false, problems: ["the reply is not a JSON object"] };
  }
  const record = parsed as Record<string, unknown>;
  const problems: string[] = [];
  const answers: Partial<Record<CueName, Answer>> = {};
  for (const cue of cues) {
    const value = record[cue];
    if (typeof value === "boolean" || value === null) answers[cue] = value;
    else {
      answers[cue] = null;
      problems.push(value === undefined ? `${cue}: missing` : `${cue}: unsupported value ${JSON.stringify(value)}`);
    }
  }
  for (const key of Object.keys(record)) {
    if (!cues.includes(key as CueName)) problems.push(`${key}: ${isCueName(key) ? "not asked" : "unknown key"} (ignored)`);
  }
  return { answers, valid: true, problems };
}

// --- FFmpeg --------------------------------------------------------------------------------

export class FrameError extends Error {}

export type OllamaFailure = "timeout" | "http" | "unreachable" | "model_missing" | "empty" | "context";

export class OllamaError extends Error {
  constructor(
    public readonly kind: OllamaFailure,
    message: string
  ) {
    super(message);
  }
  // No point in retrying or in analysing more moments.
  get fatal(): boolean {
    return this.kind === "unreachable" || this.kind === "model_missing";
  }
  get retryable(): boolean {
    return this.kind === "timeout" || this.kind === "http" || this.kind === "empty";
  }
}

export function ffmpegFrameArgs(videoPath: string, seconds: number, width = FRAME_WIDTH_PX): string[] {
  return [
    "-v", "error", "-nostdin",
    "-ss", seconds.toFixed(3),
    "-i", videoPath,
    "-frames:v", "1",
    "-vf", `scale=${width}:-2`,
    "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1",
  ];
}

export function runFfmpegProcess(ffmpegPath: string): (args: string[], timeoutMs: number) => Promise<FfmpegResult> {
  return (args, timeoutMs) =>
    new Promise((resolve, reject) => {
      const child = spawn(ffmpegPath, args, { stdio: ["ignore", "pipe", "pipe"] });
      const chunks: Buffer[] = [];
      let stderr = "";
      const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
      child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-2000);
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ stdout: Buffer.concat(chunks), stderr, code });
      });
    });
}

// One frame as base64 JPEG. Throws FrameError with a readable reason.
export async function extractFrame(
  videoPath: string,
  seconds: number,
  options: Pick<VisionOptions, "ffmpegPath" | "ffmpegTimeoutMs">,
  deps: VisionDeps = {}
): Promise<string> {
  const run = deps.runFfmpeg ?? runFfmpegProcess(options.ffmpegPath ?? "ffmpeg");
  let result: FfmpegResult;
  try {
    result = await run(ffmpegFrameArgs(videoPath, seconds), options.ffmpegTimeoutMs ?? 30_000);
  } catch (error) {
    throw new FrameError(`FFmpeg could not be run: ${(error as Error).message}`);
  }
  if (result.code !== 0) {
    throw new FrameError(`FFmpeg failed at ${seconds}s (code ${result.code}): ${result.stderr.trim().split("\n").slice(-2).join(" | ")}`);
  }
  if (result.stdout.length === 0) throw new FrameError(`FFmpeg produced no image at ${seconds}s`);
  return result.stdout.toString("base64");
}

// --- Ollama --------------------------------------------------------------------------------

// The raw text the model answered. Throws OllamaError.
export async function askOllama(
  imageBase64: string,
  prompt: string,
  options: Pick<VisionOptions, "model" | "ollamaUrl" | "ollamaTimeoutMs">,
  deps: VisionDeps = {}
): Promise<string> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.ollamaTimeoutMs ?? 120_000);
  let response: Response;
  try {
    response = await fetchImpl(`${options.ollamaUrl.replace(/\/+$/, "")}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        model: options.model,
        stream: false,
        format: "json",
        options: { temperature: OLLAMA_TEMPERATURE, num_ctx: OLLAMA_NUM_CTX },
        messages: [{ role: "user", content: prompt, images: [imageBase64] }],
      }),
    });
  } catch (error) {
    if ((error as Error).name === "AbortError") throw new OllamaError("timeout", `Ollama did not answer within ${(options.ollamaTimeoutMs ?? 120_000) / 1000}s`);
    throw new OllamaError("unreachable", `Could not reach Ollama at ${options.ollamaUrl}: ${(error as Error).message}`);
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    const body = (await response.text().catch(() => "")).slice(0, 300);
    if (response.status === 404) throw new OllamaError("model_missing", `Ollama model ${options.model} was not found (${body})`);
    if (/exceed_context_size/.test(body)) throw new OllamaError("context", `The frame does not fit the context window: ${body}`);
    throw new OllamaError("http", `Ollama HTTP ${response.status}: ${body}`);
  }
  let content: unknown;
  try {
    content = ((await response.json()) as { message?: { content?: unknown } }).message?.content;
  } catch {
    throw new OllamaError("empty", "Ollama returned an unreadable response");
  }
  if (typeof content !== "string" || content.trim().length === 0) throw new OllamaError("empty", "Ollama returned an empty answer");
  return content;
}

// --- One moment ------------------------------------------------------------------------------

export type AnalysisStatus = "ok" | "invalid_answer" | "frame_failed" | "model_failed";

export type MomentAnalysis = {
  status: AnalysisStatus;
  // What to store in moment-tags.json. null when nothing should be stored (the frame or the model
  // failed): the moment simply stays unanalyzed. When the model answered but not in a usable way,
  // the tag records "unknown" for every cue.
  tag: MomentTag | null;
  frameSeconds: number;
  attempts: { frame: number; model: number };
  problems: string[];
  // Stop the whole run (Ollama unreachable or the model is not installed).
  fatal: boolean;
  milliseconds: number;
};

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Asks the model the cue panel about one frame of one moment. Never throws for an ordinary
// failure; a fatal problem (Ollama unreachable) is reported in `fatal`.
export async function analyzeMoment(
  moment: MomentRef,
  videoPath: string,
  options: VisionOptions,
  deps: VisionDeps = {},
  role: "primary" | "confirmation" = "primary",
  forcedSeconds?: number
): Promise<MomentAnalysis> {
  const started = Date.now();
  const cues = options.cues ?? [...CUE_NAMES];
  const maxAttempts = Math.max(1, options.maxAttempts ?? 2);
  const pause = deps.sleep ?? wait;
  const frameSeconds = forcedSeconds ?? chooseFrameSeconds(moment);
  const attempts = { frame: 0, model: 0 };
  const problems: string[] = [];
  const finish = (status: AnalysisStatus, tag: MomentTag | null, fatal = false): MomentAnalysis => ({
    status, tag, frameSeconds, attempts, problems, fatal, milliseconds: Date.now() - started,
  });

  let image: string | undefined;
  while (!image && attempts.frame < maxAttempts) {
    attempts.frame++;
    try {
      image = await extractFrame(videoPath, frameSeconds, options, deps);
    } catch (error) {
      problems.push((error as Error).message);
    }
  }
  if (!image) return finish("frame_failed", null);

  const prompt = buildPrompt(cues);
  let lastReply: ParsedAnswer | undefined;
  while (attempts.model < maxAttempts) {
    attempts.model++;
    try {
      const reply = parseModelAnswer(await askOllama(image, prompt, options, deps), cues);
      problems.push(...reply.problems.map((problem) => `attempt ${attempts.model}: ${problem}`));
      if (reply.valid) {
        const tag = makeTag(moment, [{ seconds: frameSeconds, role, answers: normalizeAnswers(reply.answers) }]);
        return finish("ok", tag);
      }
      lastReply = reply;
    } catch (error) {
      if (!(error instanceof OllamaError)) throw error;
      problems.push(`attempt ${attempts.model}: ${error.message}`);
      if (error.fatal) return finish("model_failed", null, true);
      if (!error.retryable) return finish("model_failed", null);
    }
    if (attempts.model < maxAttempts) await pause(options.retryDelayMs ?? 500);
  }
  // The model answered but never in a usable way: remember that, as "unknown" everywhere.
  if (lastReply) {
    const tag = makeTag(moment, [{ seconds: frameSeconds, role, answers: normalizeAnswers(lastReply.answers) }]);
    return finish("invalid_answer", tag);
  }
  return finish("model_failed", null);
}
