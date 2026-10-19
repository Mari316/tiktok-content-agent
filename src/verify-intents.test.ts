import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { addAnswer, emptyChecks } from "./intent-checks.js";
import { CHECKS_FILE, parseVerifyArguments, planVerification, runVerification } from "./verify-intents.js";
import { emptyFile, makeTag, upsertTag, type MomentRef } from "./moment-tags.js";

const NARRATION = "Hold the bottle in your hand. Just press the power button. Show the front of the box. Tap the cart now.";
const moments = (): MomentRef[] =>
  ["products/p/videos/a.mov", "products/p/videos/b.mov"].flatMap((source, s) =>
    [0, 3, 6, 9].map((start, i) => ({ id: s * 4 + i + 1, sourceVideo: source, startSeconds: start, durationSeconds: 3, priority: s * 4 + i + 1, quiet: false, peakSeconds: start + 1.5 }))
  );

let dir: string;
let analysis: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "verify-"));
  analysis = path.join(dir, "analysis");
  mkdirSync(analysis);
  mkdirSync(path.join(dir, "out"));
  writeFileSync(path.join(analysis, "moments.json"), JSON.stringify({ format: "moments/1", moments: moments(), sources: [] }));
  writeFileSync(path.join(dir, "out", "script.json"), JSON.stringify({ script: { fullNarration: NARRATION } }));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const options = () => ({ productName: "Zenith Brewer", productId: "p", scriptFile: path.join(dir, "out", "script.json"), analysisDirectory: analysis });
const snapshot = (root: string): string[] =>
  readdirSync(root, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? snapshot(path.join(root, e.name)).map((f) => `${e.name}/${f}`) : [`${e.name}:${readFileSync(path.join(root, e.name)).length}`])).sort();
const withTags = () => {
  const list = moments();
  const tags = list.slice(0, 3).reduce((file, m) => upsertTag(file, makeTag(m, [{ seconds: m.startSeconds + 1.5, role: "primary", answers: { product_in_use: true, button_pressed: true } }])), emptyFile("m", 1, []));
  writeFileSync(path.join(analysis, "moment-tags.json"), JSON.stringify(tags));
};

describe("the verification plan command", () => {
  it("plans the questions and frames, shares one question between intents, and changes no file", async () => {
    withTags();
    const before = snapshot(dir);
    const result = await planVerification(options());
    assert.ok(result.requests.length >= 1);
    assert.match(result.text, /Question: What is the situation between the hands and the product/);
    assert.match(result.text, /Nothing is asked of the model/);
    assert.ok(result.summary.callsNeeded > 0 && result.summary.callsNeeded === result.summary.frames);
    assert.deepEqual(snapshot(dir), before);
  });

  it("works with no tags at all: nothing promising, nothing to verify", async () => {
    const result = await planVerification(options());
    assert.equal(result.requests.length, 0);
    assert.ok(result.warnings.some((w) => /No moment-tags\.json/.test(w)));
    assert.match(result.text, /0 window check\(s\)/);
  });

  it("does not ask again what the cache already holds", async () => {
    withTags();
    const first = await planVerification(options());
    let checks = emptyChecks("m");
    for (const r of first.requests) for (const t of r.frames) checks = addAnswer(checks, { key: r.windowKey, id: r.momentId }, r.question, { seconds: t, answer: "B" });
    writeFileSync(path.join(analysis, CHECKS_FILE), JSON.stringify(checks));
    const again = await planVerification(options());
    assert.equal(again.summary.callsNeeded, 0);
    assert.equal(again.summary.cachedFrames, first.summary.frames);
  });

  it("ignores a cache file of another format with a note, and explains missing inputs", async () => {
    withTags();
    writeFileSync(path.join(analysis, CHECKS_FILE), JSON.stringify({ format: "other" }));
    assert.ok((await planVerification(options())).warnings.some((w) => /intent-checks\.json ignored/.test(w)));
    rmSync(path.join(analysis, "moments.json"));
    await assert.rejects(planVerification(options()), /footage scan first/);
    rmSync(path.join(dir, "out", "script.json"));
    await assert.rejects(planVerification(options()), /Script not found/);
  });

  it("reads --top and --json and the dry-run flag", () => {
    assert.deepEqual(parseVerifyArguments([]), { json: false, run: false, crop: "off" });
    assert.deepEqual(parseVerifyArguments(["--top=2", "--json", "--dry-run"]), { top: 2, json: true, run: false, crop: "off" });
    assert.deepEqual(parseVerifyArguments(["--run", "--crop=tight"]), { json: false, run: true, crop: "tight" });
    for (const bad of ["--top=0", "--top=x", "--top=", "--nope", "--crop=big"]) assert.throws(() => parseVerifyArguments([bad]), bad);
  });

  it("the top setting limits the windows per intent", async () => {
    withTags();
    const one = await planVerification({ ...options(), top: 1 });
    const three = await planVerification({ ...options(), top: 3 });
    assert.ok(one.summary.requests <= three.summary.requests);
  });

  it("runs the checks through injected helpers, saves after each answer, and reuses what is cached", async () => {
    withTags();
    const plan = await planVerification(options());
    const saved: number[] = [];
    let calls = 0;
    const deps = {
      getImage: async () => "img",
      ask: async () => {
        calls++;
        return '{"answer":"A"}';
      },
      save: async (f: { entries: object }) => {
        saved.push(Object.keys(f.entries).length);
      },
    };
    const first = await runVerification(plan.requests, emptyChecks("m"), deps);
    assert.equal(first.asked, plan.summary.callsNeeded);
    assert.equal(calls, first.asked);
    assert.equal(saved.length, first.asked);
    const second = await runVerification(plan.requests, first.file, deps);
    assert.equal(second.asked, 0);
    assert.equal(second.reused, first.asked);
    assert.equal(calls, first.asked);
  });

  it("a failed or unusable reply stays unanswered, and the run goes on", async () => {
    withTags();
    const plan = await planVerification(options());
    let n = 0;
    const report = await runVerification(plan.requests, emptyChecks("m"), {
      getImage: async () => "img",
      ask: async () => {
        n++;
        if (n === 1) throw new Error("timeout");
        return n === 2 ? "nonsense" : '{"answer":"unclear"}';
      },
      save: async () => {},
    });
    assert.equal(report.failed, 2);
    assert.ok(report.asked >= 1 && report.unclear === report.asked);
    assert.ok(Object.values(report.file.entries).every((e) => e.frames.every((f) => f.answer === "unclear")));
  });
});
