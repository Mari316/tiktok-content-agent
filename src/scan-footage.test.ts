import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import {
  MOMENTS_FILE,
  SCAN_FILE,
  chooseConcurrency,
  parseArguments,
  runScan,
  writeJsonAtomic,
} from "./scan-footage.js";

let dir: string;
let analysis: string;
const resolve = (source: string) => path.join(dir, source);
const ffmpeg = (args: string[]) => execFileSync("ffmpeg", ["-v", "error", "-y", ...args], { stdio: "pipe" });
const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const readJson = (file: string) => JSON.parse(readFileSync(path.join(analysis, file), "utf8"));
const SOURCES = ["still-motion.mp4", "pattern.mp4", "short.mp4"];

before(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "scan-footage-"));
  ffmpeg([
    "-filter_complex",
    "color=c=0x808080:s=360x640:r=30:d=3[a];testsrc2=s=360x640:r=30:d=3[b];[a][b]concat=n=2:v=1:a=0[v]",
    "-map", "[v]", "-c:v", "libx264", "-pix_fmt", "yuv420p", resolve(SOURCES[0]),
  ]);
  ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=360x640:r=25:d=7.1", "-c:v", "libx264", "-pix_fmt", "yuv420p", resolve(SOURCES[1])]);
  ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=360x640:r=25:d=0.8", "-c:v", "libx264", "-pix_fmt", "yuv420p", resolve(SOURCES[2])]);
  writeFileSync(resolve("corrupt.mp4"), Buffer.from("not a video ".repeat(80)));
});

after(() => rmSync(dir, { recursive: true, force: true }));

beforeEach(() => {
  analysis = path.join(dir, `analysis-${Math.random().toString(36).slice(2)}`);
});

const scan = (overrides: Record<string, unknown> = {}) =>
  runScan({ sources: SOURCES, resolve, analysisDirectory: analysis, decoder: "software", ...overrides } as Parameters<typeof runScan>[0]);

describe("first scan", () => {
  it("covers every source completely and writes both files", async () => {
    const summary = await scan();
    assert.equal(summary.scanned, 3);
    assert.equal(summary.cached, 0);
    assert.equal(summary.failed, 0);
    const moments = readJson(MOMENTS_FILE);
    assert.equal(moments.format, "moments/1");
    for (const source of moments.sources) {
      const own = moments.moments.filter((m: { sourceVideo: string }) => m.sourceVideo === source.sourceVideo);
      const covered = own.reduce((sum: number, m: { durationSeconds: number }) => sum + m.durationSeconds, 0);
      assert.ok(Math.abs(covered - source.durationSeconds) <= 0.003, source.sourceVideo);
      assert.equal(own[0].startSeconds, 0);
    }
    assert.equal(moments.moments.length, summary.momentCount);
    assert.deepEqual(
      moments.moments.map((m: { priority: number }) => m.priority).sort((a: number, b: number) => a - b),
      moments.moments.map((_: unknown, i: number) => i + 1),
    );
    assert.ok(readJson(SCAN_FILE).sources[SOURCES[0]].samples.length === 12);
  });

  it("keeps quiet windows and marks the short source unusable instead of dropping it", async () => {
    await scan();
    const moments = readJson(MOMENTS_FILE).moments;
    assert.ok(moments.some((m: { quiet: boolean }) => m.quiet));
    const short = moments.filter((m: { sourceVideo: string }) => m.sourceVideo === SOURCES[2]);
    assert.equal(short.length, 1);
    assert.equal(short[0].usable, false);
  });

  it("the moving half of a video ranks above the still half", async () => {
    await scan();
    const own = readJson(MOMENTS_FILE).moments.filter((m: { sourceVideo: string }) => m.sourceVideo === SOURCES[0]);
    assert.equal(own.length, 2);
    assert.ok(own[1].priority < own[0].priority);
    assert.ok(own[1].motionMean > own[0].motionMean);
  });
});

describe("cache and resume", () => {
  it("does nothing on the second run and leaves both files untouched", async () => {
    await scan();
    const before = [SCAN_FILE, MOMENTS_FILE].map((f) => [sha(path.join(analysis, f)), statSync(path.join(analysis, f)).mtimeMs]);
    const second = await scan();
    assert.equal(second.scanned, 0);
    assert.equal(second.cached, 3);
    const after = [SCAN_FILE, MOMENTS_FILE].map((f) => [sha(path.join(analysis, f)), statSync(path.join(analysis, f)).mtimeMs]);
    assert.deepEqual(after, before);
  });

  it("a cached run changes nothing even when files finished in a different order the first time", async () => {
    await scan({ concurrency: 3 });
    const files = [SCAN_FILE, MOMENTS_FILE].map((f) => path.join(analysis, f));
    const before = files.map((f) => [sha(f), statSync(f).mtimeMs]);
    const second = await scan({ concurrency: 3 });
    assert.equal(second.cached, 3);
    assert.deepEqual(files.map((f) => [sha(f), statSync(f).mtimeMs]), before);
    assert.deepEqual(Object.keys(readJson(SCAN_FILE).sources), SOURCES);
  });

  it("rescans only the source that changed", async () => {
    await scan();
    const changed = resolve(SOURCES[1]);
    const later = new Date(Date.now() + 5000);
    utimesSync(changed, later, later);
    const summary = await scan();
    assert.equal(summary.scanned, 1);
    assert.equal(summary.cached, 2);
    assert.equal(summary.sources.find((s) => s.sourceVideo === SOURCES[1])?.cached, false);
  });

  it("--force scans everything again", async () => {
    await scan();
    const summary = await scan({ force: true });
    assert.equal(summary.scanned, 3);
    assert.equal(summary.cached, 0);
  });

  it("resumes after an interruption and removes leftover temporary files", async () => {
    await scan();
    const file = path.join(analysis, SCAN_FILE);
    const partial = readJson(SCAN_FILE);
    delete partial.sources[SOURCES[1]];
    delete partial.sources[SOURCES[2]];
    writeFileSync(file, JSON.stringify(partial));
    writeFileSync(`${file}.tmp-999-1`, "{ half written");
    const summary = await scan();
    assert.equal(summary.cached, 1);
    assert.equal(summary.scanned, 2);
    assert.deepEqual(readdirSync(analysis).filter((n) => n.includes(".tmp-")), []);
    assert.equal(Object.keys(readJson(SCAN_FILE).sources).length, 3);
  });

  it("sets a damaged scan file aside and scans again", async () => {
    await scan();
    writeFileSync(path.join(analysis, SCAN_FILE), '{"format": "footage-scan/1", "sources": {');
    const summary = await scan();
    assert.equal(summary.scanned, 3);
    assert.equal(readdirSync(analysis).filter((n) => n.startsWith(`${SCAN_FILE}.corrupt-`)).length, 1);
    assert.equal(readJson(SCAN_FILE).format, "footage-scan/1");
  });

  it("forgets sources that left the project", async () => {
    await scan();
    const summary = await scan({ sources: SOURCES.slice(0, 2) });
    assert.equal(summary.cached, 2);
    assert.deepEqual(Object.keys(readJson(SCAN_FILE).sources).sort(), SOURCES.slice(0, 2).sort());
    assert.ok(!readJson(MOMENTS_FILE).moments.some((m: { sourceVideo: string }) => m.sourceVideo === SOURCES[2]));
  });
});

describe("safety", () => {
  it("never overwrites files it did not write", async () => {
    mkdirSync(analysis, { recursive: true });
    const foreign = path.join(analysis, MOMENTS_FILE);
    writeFileSync(foreign, JSON.stringify({ hello: "world" }));
    const digest = sha(foreign);
    await assert.rejects(scan(), /Refusing to overwrite/);
    assert.equal(sha(foreign), digest);
    writeFileSync(path.join(analysis, SCAN_FILE), JSON.stringify({ format: "something-else" }));
    rmSync(foreign);
    await assert.rejects(scan(), /Refusing to overwrite/);
  });

  it("leaves the other analysis files of the product untouched", async () => {
    mkdirSync(analysis, { recursive: true });
    const sentinels = ["selected-candidates.json", "candidate-clips.json", "actions-analysis.json", "visibility-validation.json", "smart-edit-plan.json"];
    for (const name of sentinels) writeFileSync(path.join(analysis, name), JSON.stringify({ keep: name }));
    const digests = sentinels.map((name) => sha(path.join(analysis, name)));
    await scan();
    await scan({ force: true });
    assert.deepEqual(sentinels.map((name) => sha(path.join(analysis, name))), digests);
    assert.deepEqual(
      readdirSync(analysis).filter((n) => !sentinels.includes(n)).sort(),
      [MOMENTS_FILE, SCAN_FILE].sort(),
    );
  });

  it("an unreadable source does not stop the others, and its timeline is still covered when its length is known", async () => {
    const summary = await scan({ sources: [...SOURCES, "corrupt.mp4", "missing.mp4"] });
    assert.equal(summary.failed, 2);
    assert.equal(summary.scanned, 3);
    const moments = readJson(MOMENTS_FILE);
    assert.ok(moments.moments.length > 0);
    assert.ok(!moments.moments.some((m: { sourceVideo: string }) => m.sourceVideo.includes("corrupt") || m.sourceVideo.includes("missing")));
    assert.ok(moments.sources.find((s: { sourceVideo: string }) => s.sourceVideo === "corrupt.mp4").error);
    // The failed source is not cached, so the next run tries it again.
    assert.equal(readJson(SCAN_FILE).sources["corrupt.mp4"], undefined);
  });

  it("writes JSON atomically without leaving temporary files", async () => {
    mkdirSync(analysis, { recursive: true });
    const file = path.join(analysis, "x.json");
    await writeJsonAtomic(file, { a: 1 });
    await writeJsonAtomic(file, { a: 2 });
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { a: 2 });
    assert.deepEqual(readdirSync(analysis), ["x.json"]);
  });
});

describe("decoder choice", () => {
  it("records the software fallback when the hardware run fails", async () => {
    const wrapper = path.join(dir, "ffmpeg-hw-fails");
    writeFileSync(
      wrapper,
      `#!/bin/sh
if [ "$1" = "-hide_banner" ] && [ "$2" = "-hwaccels" ]; then echo "Hardware acceleration methods:"; echo "videotoolbox"; exit 0; fi
for a in "$@"; do if [ "$a" = "-hwaccel" ]; then echo "simulated hardware failure" >&2; exit 1; fi; done
exec ffmpeg "$@"
`
    );
    chmodSync(wrapper, 0o755);
    const summary = await scan({ decoder: "auto", ffmpegPath: wrapper });
    assert.equal(summary.failed, 0);
    const saved = readJson(SCAN_FILE).sources[SOURCES[0]];
    assert.equal(saved.decoder, "software");
    assert.match(saved.fallbackReason, /simulated hardware failure/);
  });

  it("picks the number of parallel files from the decoder", async () => {
    assert.equal(await chooseConcurrency("software"), 1);
    assert.equal(await chooseConcurrency("auto", 3), 3);
    assert.ok([1, 4].includes(await chooseConcurrency("auto")));
  });

  it("understands the command line options", () => {
    assert.deepEqual(parseArguments([], {}), { force: false, decoder: "auto" });
    assert.deepEqual(parseArguments(["--force", "--decoder=software"], {}), { force: true, decoder: "software" });
    assert.deepEqual(parseArguments([], { SCAN_DECODER: "hardware" }), { force: false, decoder: "hardware" });
    assert.throws(() => parseArguments(["--decoder=gpu"], {}), /Invalid decoder/);
    assert.throws(() => parseArguments(["--oops"], {}), /Unknown argument/);
  });
});
