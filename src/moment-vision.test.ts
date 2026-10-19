import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  FrameError,
  OLLAMA_NUM_CTX,
  OLLAMA_TEMPERATURE,
  OllamaError,
  PANEL_VERSION,
  analyzeMoment,
  askOllama,
  buildPrompt,
  chooseFrameSeconds,
  confirmationFrameSeconds,
  extractFrame,
  ffmpegFrameArgs,
  parseModelAnswer,
  type FfmpegResult,
  type VisionDeps,
  type VisionOptions,
} from "./moment-vision.js";
import { addedCoverage, cueEvidence, INDEPENDENT_FRAME_GAP, type MomentRef } from "./moment-tags.js";
import { CUE_NAMES, CUES } from "./visual-cues.js";

const moment: MomentRef = { id: 7, sourceVideo: "videos/x.mov", startSeconds: 6, durationSeconds: 3, priority: 2, quiet: false, peakSeconds: 7.4 };
const options: VisionOptions = { model: "qwen2.5vl:3b", ollamaUrl: "http://127.0.0.1:11434/", maxAttempts: 2, retryDelayMs: 0 };
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const noSleep = async () => undefined;

const ffmpegOk = (calls: string[][] = []): NonNullable<VisionDeps["runFfmpeg"]> => async (args) => {
  calls.push(args);
  return { stdout: JPEG, stderr: "", code: 0 } satisfies FfmpegResult;
};
const reply = (content: unknown, status = 200) =>
  new Response(JSON.stringify(status === 200 ? { message: { content } } : { error: content }), { status });
const fetchSequence = (...steps: Array<(init: RequestInit) => Promise<Response> | Response>) => {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  let index = 0;
  const impl = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return steps[Math.min(index++, steps.length - 1)](init);
  }) as unknown as typeof fetch;
  return { impl, seen };
};
const answer = (record: Record<string, unknown>) => JSON.stringify(record);

describe("which frame is analysed", () => {
  it("uses the strongest-motion second for a moving window and the middle for a quiet one", () => {
    assert.equal(chooseFrameSeconds(moment), 7.4);
    assert.equal(chooseFrameSeconds({ ...moment, quiet: true }), 7.5);
  });

  it("falls back to the middle without a peak and stays inside the window", () => {
    assert.equal(chooseFrameSeconds({ ...moment, peakSeconds: undefined }), 7.5);
    assert.equal(chooseFrameSeconds({ ...moment, peakSeconds: Number.NaN }), 7.5);
    assert.equal(chooseFrameSeconds({ ...moment, peakSeconds: 99 }), 8.95);
    assert.equal(chooseFrameSeconds({ ...moment, peakSeconds: -4 }), 6);
  });

  it("offers an independent second frame, or none when the window is too short", () => {
    const second = confirmationFrameSeconds(moment, 7.4);
    assert.ok(second !== null && Math.abs(second - 7.4) >= INDEPENDENT_FRAME_GAP - 1e-9);
    assert.ok(second! >= 6 && second! < 9);
    assert.equal(confirmationFrameSeconds({ ...moment, durationSeconds: 0.2 }, 6.1), null);
  });
});

describe("where the second frame goes", () => {
  const sees = (m: { startSeconds: number; durationSeconds: number }, first: number, second: number) => addedCoverage(m, [first], second);

  it("goes to the unseen end of the window, a full second inside it", () => {
    // 2.9 s window whose first frame sits near the start: the action began late in the window.
    const m = { startSeconds: 5.723, durationSeconds: 2.862, quiet: false };
    const second = confirmationFrameSeconds(m, 6)!;
    assert.equal(+second.toFixed(3), 8.085);
    assert.equal(sees(m, 6, second), 1);
  });

  it("mirrors when the first frame sits near the end", () => {
    const m = { startSeconds: 10, durationSeconds: 3, quiet: false };
    assert.equal(+confirmationFrameSeconds(m, 12.6)!.toFixed(3), 10.5);
  });

  it("is always independent of the first frame, and a quiet middle frame still gets a partner", () => {
    const m = { startSeconds: 0, durationSeconds: 2.5, quiet: true };
    const second = confirmationFrameSeconds(m, 1.25)!;
    assert.ok(second !== null && Math.abs(second - 1.25) >= INDEPENDENT_FRAME_GAP - 1e-9);
    assert.ok(second > 2.3, "the very edge, as the best available unseen time");
  });

  it("gives up when the window cannot hold two independent frames", () => {
    assert.equal(confirmationFrameSeconds({ startSeconds: 0, durationSeconds: 1.5, quiet: false }, 0.75), null);
    assert.equal(confirmationFrameSeconds({ startSeconds: 0, durationSeconds: 0.2, quiet: false }, 0.1), null);
  });

  it("for any window and first frame: inside the window, independent, and no candidate end does better", () => {
    for (const duration of [1.2, 1.8, 2.4, 2.5, 2.9, 3, 4.2]) {
      for (let step = 0; step <= 20; step++) {
        const m = { startSeconds: 7, durationSeconds: duration, quiet: false };
        const first = chooseFrameSeconds({ ...m, peakSeconds: 7 + (duration * step) / 20 });
        const second = confirmationFrameSeconds(m, first);
        if (second === null) continue;
        assert.ok(second >= 7 && second < 7 + duration, `${duration}/${step}`);
        assert.ok(Math.abs(second - first) >= INDEPENDENT_FRAME_GAP - 1e-9, `${duration}/${step}`);
        for (const other of [7 + duration - 0.5, 7.5, 7 + duration - 0.05, 7.05]) {
          if (other < 7 || other >= 7 + duration || Math.abs(other - first) < INDEPENDENT_FRAME_GAP - 1e-9) continue;
          assert.ok(sees(m, first, second) + 1e-9 >= sees(m, first, other), `${duration}/${step} vs ${other}`);
        }
      }
    }
  });

  it("is deterministic and does not depend on the source or the moment's id", () => {
    const a = confirmationFrameSeconds({ startSeconds: 20.5, durationSeconds: 2.9, quiet: false }, 21.2);
    const b = confirmationFrameSeconds({ startSeconds: 20.5, durationSeconds: 2.9, quiet: false, peakSeconds: 99 }, 21.2);
    assert.equal(a, b);
    assert.equal(a, confirmationFrameSeconds({ startSeconds: 20.5, durationSeconds: 2.9, quiet: false }, 21.2));
  });
});

describe("the neutral question", () => {
  const prompt = buildPrompt();

  it("asks every cue of the panel, once, and demands true, false or null", () => {
    for (const cue of CUES) {
      assert.equal(prompt.split(`- ${cue.name}:`).length - 1, 1, cue.name);
      assert.ok(prompt.includes(cue.question));
    }
    assert.ok(prompt.includes("true | false | null"));
    assert.match(prompt, /Do not guess/);
  });

  it("never mentions the script, the advertisement or a product", () => {
    assert.ok(!/script|advert|commercial|sell|buy|HomeCraft|pillow|perfume/i.test(prompt));
  });

  it("can ask a subset and is deterministic", () => {
    const some = buildPrompt(["liquid_pouring", "button_pressed"]);
    assert.ok(some.includes("liquid_pouring") && some.includes("button_pressed") && !some.includes("product_closeup"));
    assert.equal(buildPrompt(), buildPrompt());
  });
});

describe("reading the model's answer strictly", () => {
  it("keeps true, false and null for the asked cues", () => {
    const parsed = parseModelAnswer(answer({ liquid_pouring: true, button_pressed: false, product_in_use: null }), ["liquid_pouring", "button_pressed", "product_in_use"]);
    assert.equal(parsed.valid, true);
    assert.deepEqual(parsed.answers, { liquid_pouring: true, button_pressed: false, product_in_use: null });
    assert.deepEqual(parsed.problems, []);
  });

  it("turns missing and unsupported values into unknown, never false", () => {
    const parsed = parseModelAnswer(answer({ liquid_pouring: "yes", button_pressed: 1, product_closeup: { a: 1 } }), ["liquid_pouring", "button_pressed", "product_closeup", "product_in_use"]);
    assert.deepEqual(parsed.answers, { liquid_pouring: null, button_pressed: null, product_closeup: null, product_in_use: null });
    assert.equal(parsed.problems.length, 4);
    assert.ok(Object.values(parsed.answers).every((value) => value !== false));
  });

  it("ignores keys that were not asked or do not exist", () => {
    const parsed = parseModelAnswer(answer({ liquid_pouring: true, teleport: true, button_pressed: true }), ["liquid_pouring"]);
    assert.deepEqual(parsed.answers, { liquid_pouring: true });
    assert.ok(parsed.problems.some((p) => p.startsWith("teleport")));
    assert.ok(parsed.problems.some((p) => p.startsWith("button_pressed: not asked")));
  });

  it("accepts a JSON object wrapped in fences or text, but nothing else", () => {
    assert.equal(parseModelAnswer('```json\n{"liquid_pouring": true}\n```', ["liquid_pouring"]).answers.liquid_pouring, true);
    assert.equal(parseModelAnswer('Sure! {"liquid_pouring": false} Hope it helps', ["liquid_pouring"]).answers.liquid_pouring, false);
    for (const bad of ["", "   ", "yes", "[true]", "null", "{ not json", '"liquid_pouring"', "42"]) {
      const parsed = parseModelAnswer(bad, ["liquid_pouring"]);
      assert.equal(parsed.valid, false, bad);
      assert.deepEqual(parsed.answers, { liquid_pouring: null }, bad);
    }
  });

  it("an empty object is a valid reply that says nothing: everything unknown", () => {
    const parsed = parseModelAnswer("{}", ["liquid_pouring"]);
    assert.equal(parsed.valid, true);
    assert.deepEqual(parsed.answers, { liquid_pouring: null });
  });
});

describe("FFmpeg frame extraction", () => {
  it("asks for one 320 px JPEG frame at the chosen second", async () => {
    const calls: string[][] = [];
    const image = await extractFrame("videos/x.mov", 7.4, {}, { runFfmpeg: ffmpegOk(calls) });
    assert.equal(image, JPEG.toString("base64"));
    const args = calls[0];
    assert.equal(args[args.indexOf("-ss") + 1], "7.400");
    assert.equal(args[args.indexOf("-i") + 1], "videos/x.mov");
    assert.deepEqual(args, ffmpegFrameArgs("videos/x.mov", 7.4));
    assert.ok(args.includes("scale=320:-2") && args.includes("mjpeg"));
  });

  it("reports readable errors for a failed run, an empty image and a missing program", async () => {
    await assert.rejects(extractFrame("v", 1, {}, { runFfmpeg: async () => ({ stdout: Buffer.alloc(0), stderr: "boom\nNo such file", code: 1 }) }), (e: Error) => e instanceof FrameError && /code 1.*No such file/.test(e.message));
    await assert.rejects(extractFrame("v", 1, {}, { runFfmpeg: async () => ({ stdout: Buffer.alloc(0), stderr: "", code: 0 }) }), /no image/);
    await assert.rejects(extractFrame("v", 1, {}, { runFfmpeg: async () => { throw new Error("spawn ffmpeg ENOENT"); } }), /could not be run/);
  });

  describe("with the real FFmpeg on a tiny synthetic clip", () => {
    let dir: string;
    let clip: string;
    before(() => {
      dir = mkdtempSync(path.join(os.tmpdir(), "moment-vision-"));
      clip = path.join(dir, "clip.mp4");
      execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=360x640:r=25:d=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", clip], { stdio: "pipe" });
    });
    after(() => rmSync(dir, { recursive: true, force: true }));

    it("returns a real JPEG", async () => {
      const bytes = Buffer.from(await extractFrame(clip, 1.5, {}), "base64");
      assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xd8]);
      assert.ok(bytes.length > 500);
    });

    it("fails clearly for a missing video", async () => {
      await assert.rejects(extractFrame(path.join(dir, "missing.mp4"), 1, {}), FrameError);
    });
  });
});

describe("calling Ollama", () => {
  it("sends one image to the configured model with the measured settings", async () => {
    const { impl, seen } = fetchSequence(() => reply('{"liquid_pouring": true}'));
    const text = await askOllama("QUJD", "the question", options, { fetchImpl: impl });
    assert.equal(text, '{"liquid_pouring": true}');
    assert.equal(seen[0].url, "http://127.0.0.1:11434/api/chat");
    const body = JSON.parse(seen[0].init.body as string);
    assert.equal(body.model, "qwen2.5vl:3b");
    assert.equal(body.stream, false);
    assert.equal(body.format, "json");
    assert.deepEqual(body.options, { temperature: OLLAMA_TEMPERATURE, num_ctx: OLLAMA_NUM_CTX });
    assert.equal(OLLAMA_TEMPERATURE, 0);
    assert.equal(OLLAMA_NUM_CTX, 4096);
    assert.deepEqual(body.messages, [{ role: "user", content: "the question", images: ["QUJD"] }]);
  });

  it("classifies failures", async () => {
    const run = (step: () => Promise<Response> | Response) => askOllama("x", "q", { ...options, ollamaTimeoutMs: 30 }, { fetchImpl: fetchSequence(step).impl });
    const kind = async (step: () => Promise<Response> | Response) => {
      try { await run(step); } catch (error) { return error as OllamaError; }
      throw new Error("expected a failure");
    };
    assert.equal((await kind(() => reply("overloaded", 503))).kind, "http");
    assert.equal((await kind(() => reply("overloaded", 503))).retryable, true);
    const missing = await kind(() => reply("model 'x' not found", 404));
    assert.equal(missing.kind, "model_missing");
    assert.equal(missing.fatal, true);
    assert.equal((await kind(() => reply('{"code":400,"type":"exceed_context_size_error"}', 400))).kind, "context");
    assert.equal((await kind(() => reply(""))).kind, "empty");
    assert.equal((await kind(() => new Response("not json", { status: 200 }))).kind, "empty");
    const down = await kind(() => { throw new TypeError("fetch failed"); });
    assert.equal(down.kind, "unreachable");
    assert.equal(down.fatal, true);
  });

  it("gives up after the timeout", async () => {
    const hang: typeof fetch = ((_: string, init: RequestInit) =>
      new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))))) as unknown as typeof fetch;
    await assert.rejects(askOllama("x", "q", { ...options, ollamaTimeoutMs: 20 }, { fetchImpl: hang }), (e: OllamaError) => e.kind === "timeout" && e.retryable);
  });
});

describe("analysing one moment", () => {
  const deps = (fetchImpl: typeof fetch, calls: string[][] = []): VisionDeps => ({ runFfmpeg: ffmpegOk(calls), fetchImpl, sleep: noSleep });

  it("stores the model's answers as an uncertain primary frame of this moment", async () => {
    const { impl } = fetchSequence(() => reply(answer({ liquid_pouring: true, button_pressed: true, product_in_use: null })));
    const result = await analyzeMoment(moment, "videos/x.mov", { ...options, cues: ["liquid_pouring", "button_pressed", "product_in_use"] }, deps(impl));
    assert.equal(result.status, "ok");
    assert.equal(result.fatal, false);
    assert.equal(result.frameSeconds, 7.4);
    assert.deepEqual(result.attempts, { frame: 1, model: 1 });
    const tag = result.tag!;
    assert.deepEqual([tag.key, tag.momentId, tag.sourceVideo, tag.startSeconds, tag.durationSeconds], ["videos/x.mov|6|3", 7, "videos/x.mov", 6, 3]);
    assert.deepEqual(tag.frames, [{ seconds: 7.4, role: "primary", answers: { liquid_pouring: true, button_pressed: true, product_in_use: null } }]);
  });

  it("its answers can never become a verified action: a button 'yes' stays unverified", async () => {
    const { impl } = fetchSequence(() => reply(answer(Object.fromEntries(CUE_NAMES.map((cue) => [cue, true])))));
    const result = await analyzeMoment(moment, "v", options, deps(impl));
    const level = (cue: (typeof CUE_NAMES)[number]) => cueEvidence(cue, result.tag!).level;
    assert.equal(level("button_pressed"), "unverified");
    assert.equal(level("item_placed_in_container"), "possible");
    assert.equal(level("liquid_pouring"), "confirmed");
    for (const cue of CUE_NAMES) assert.notEqual(level(cue), "verified");
  });

  it("uses the middle frame for a quiet moment", async () => {
    const calls: string[][] = [];
    const { impl } = fetchSequence(() => reply("{}"));
    const result = await analyzeMoment({ ...moment, quiet: true }, "v", options, deps(impl, calls));
    assert.equal(result.frameSeconds, 7.5);
    assert.equal(calls[0][calls[0].indexOf("-ss") + 1], "7.500");
  });

  it("retries a malformed reply and succeeds", async () => {
    const { impl, seen } = fetchSequence(() => reply("I think so"), () => reply(answer({ liquid_pouring: false })));
    const result = await analyzeMoment(moment, "v", { ...options, cues: ["liquid_pouring"] }, deps(impl));
    assert.equal(result.status, "ok");
    assert.equal(result.attempts.model, 2);
    assert.equal(seen.length, 2);
    assert.equal(result.tag!.frames[0].answers.liquid_pouring, false);
  });

  it("records 'unknown' everywhere when the model never answers usably", async () => {
    const { impl } = fetchSequence(() => reply("no idea"));
    const result = await analyzeMoment(moment, "v", { ...options, cues: ["liquid_pouring", "button_pressed"] }, deps(impl));
    assert.equal(result.status, "invalid_answer");
    assert.deepEqual(result.tag!.frames[0].answers, { liquid_pouring: null, button_pressed: null });
    assert.equal(cueEvidence("liquid_pouring", result.tag!).level, "unknown");
    assert.ok(result.problems.length >= 2);
  });

  it("stores nothing when the frame cannot be extracted, and never asks the model", async () => {
    const { impl, seen } = fetchSequence(() => reply("{}"));
    const failing: VisionDeps = { runFfmpeg: async () => ({ stdout: Buffer.alloc(0), stderr: "Invalid data", code: 1 }), fetchImpl: impl, sleep: noSleep };
    const result = await analyzeMoment(moment, "v", options, failing);
    assert.equal(result.status, "frame_failed");
    assert.equal(result.tag, null);
    assert.equal(result.attempts.frame, 2);
    assert.equal(seen.length, 0);
  });

  it("recovers when the first frame extraction fails", async () => {
    let n = 0;
    const flaky: VisionDeps = {
      runFfmpeg: async () => (n++ === 0 ? { stdout: Buffer.alloc(0), stderr: "", code: 1 } : { stdout: JPEG, stderr: "", code: 0 }),
      fetchImpl: fetchSequence(() => reply("{}")).impl,
      sleep: noSleep,
    };
    const result = await analyzeMoment(moment, "v", options, flaky);
    assert.equal(result.status, "ok");
    assert.equal(result.attempts.frame, 2);
  });

  it("stores nothing after repeated timeouts or server errors", async () => {
    const { impl, seen } = fetchSequence(() => reply("busy", 503));
    const result = await analyzeMoment(moment, "v", options, deps(impl));
    assert.equal(result.status, "model_failed");
    assert.equal(result.tag, null);
    assert.equal(result.fatal, false);
    assert.equal(seen.length, 2);
  });

  it("does not retry when the frame is too big for the context", async () => {
    const { impl, seen } = fetchSequence(() => reply('{"type":"exceed_context_size_error"}', 400));
    const result = await analyzeMoment(moment, "v", options, deps(impl));
    assert.equal(result.status, "model_failed");
    assert.equal(seen.length, 1);
  });

  it("reports a fatal problem at once when Ollama is down or the model is missing", async () => {
    const down = fetchSequence(() => { throw new TypeError("fetch failed"); });
    const first = await analyzeMoment(moment, "v", options, deps(down.impl));
    assert.deepEqual([first.status, first.fatal, first.tag, down.seen.length], ["model_failed", true, null, 1]);
    const missing = fetchSequence(() => reply("model not found", 404));
    const second = await analyzeMoment(moment, "v", options, deps(missing.impl));
    assert.deepEqual([second.fatal, missing.seen.length], [true, 1]);
  });

  it("a confirmation frame is recorded as such, at the requested second", async () => {
    const { impl } = fetchSequence(() => reply(answer({ item_placed_in_container: true })));
    const result = await analyzeMoment(moment, "v", { ...options, cues: ["item_placed_in_container"] }, deps(impl), "confirmation", 8.2);
    assert.equal(result.frameSeconds, 8.2);
    assert.deepEqual([result.tag!.frames[0].role, result.tag!.frames[0].seconds], ["confirmation", 8.2]);
  });

  it("is deterministic and does not change its inputs", async () => {
    const before = JSON.stringify([moment, options]);
    const run = async () => {
      const { impl } = fetchSequence(() => reply(answer({ liquid_pouring: true })));
      const result = await analyzeMoment(moment, "v", { ...options, cues: ["liquid_pouring"] }, deps(impl));
      return { ...result, milliseconds: 0 };
    };
    assert.deepEqual(await run(), await run());
    assert.equal(JSON.stringify([moment, options]), before);
  });

  it("the panel version is a positive integer that cached answers can be compared with", () => {
    assert.ok(Number.isInteger(PANEL_VERSION) && PANEL_VERSION >= 1);
  });
});
