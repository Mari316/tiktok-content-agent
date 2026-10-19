import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { FOOTAGE_LABELS_FORMAT, LEGACY_LABELS_FORMAT, applyFootageLabels, parseFootageLabels } from "./footage-labels.js";
import { buildReviewQueue, formatReviewQueue } from "./review-queue.js";
import { parseReviewArguments, runReview } from "./review-moments.js";
import { emptyFile, makeTag, momentKey, upsertTag, type MomentRef } from "./moment-tags.js";

const footage = (): MomentRef[] =>
  ["videos/one.mov", "videos/two.mov"].flatMap((source, s) =>
    Array.from({ length: 6 }, (_, i) => {
      const id = s * 6 + i + 1;
      return { id, sourceVideo: source, startSeconds: +(i * 2.8).toFixed(3), durationSeconds: 2.8, priority: ((id * 5) % 12) + 1, quiet: id % 4 === 0, peakSeconds: +(i * 2.8 + 1.2).toFixed(3) };
    })
  );
const tagsWith = (moments: MomentRef[], entries: Array<[number, Record<string, boolean | null>]>) =>
  entries.reduce((file, [id, answers]) => {
    const m = moments.find((x) => x.id === id)!;
    return upsertTag(file, makeTag(m, [{ seconds: m.peakSeconds!, role: "primary", answers }]));
  }, emptyFile("m", 1, []));

// One script per product category; the code never knows which product it is.
const SCRIPTS: Record<string, { text: string; press: RegExp }> = {
  kitchen: { text: "Pour the water into the tank. Press the start button. Tap the cart now.", press: /Press the start button/ },
  electronics: { text: "Press the power button to wake it. Open the lid to see the screen. Grab yours today.", press: /Press the power button/ },
  bag: { text: "Open the front flap and slide your phone in. Tap the shop link below.", press: /Open the front flap/ },
  beauty: { text: "Unbox it and look at the label. Scoop a little powder with the spoon. Order today.", press: /Scoop a little powder/ },
};

describe("the review queue works for any product category", () => {
  const moments = footage();
  for (const [category, { text, press }] of Object.entries(SCRIPTS)) {
    it(`${category}: lists only the requirements without confirmed footage`, () => {
      const queue = buildReviewQueue({ narration: text, productName: "Whatever", moments });
      assert.ok(queue.items.length >= 1, "nothing is confirmed without tags");
      const item = queue.items.find((i) => press.test(i.sentence))!;
      assert.ok(item, "the action sentence is listed");
      assert.ok(item.candidates.length >= 1 && item.candidates.length <= 3);
      assert.equal(item.candidatesAreGuesses, true);
      assert.ok(item.wants.length >= 1);
      assert.ok(item.preview.length === item.candidates.length && item.preview.every((p) => p.startsWith("ffmpeg -ss ")));
      assert.deepEqual(queue.items.map((i) => i.sentenceIndex), [...queue.items.map((i) => i.sentenceIndex)].sort((a, b) => a - b));
    });
  }

  it("a sentence with confirmed footage is not listed", () => {
    const tags = tagsWith(moments, [[3, { liquid_pouring: true }]]);
    const queue = buildReviewQueue({ narration: SCRIPTS.kitchen.text, productName: "X", moments, tags });
    assert.ok(queue.satisfied.includes(1));
    assert.ok(!queue.items.some((i) => /Pour the water/.test(i.sentence)));
  });

  it("an untrusted cue always asks for a human label, even when the model said yes", () => {
    const tags = tagsWith(moments, moments.map((m) => [m.id, { button_pressed: true }] as [number, Record<string, boolean | null>]));
    const queue = buildReviewQueue({ narration: "Press the power button.", productName: "X", moments, tags });
    assert.equal(queue.items.length, 1);
    assert.equal(queue.items[0].status, "unverified");
    assert.match(queue.items[0].reason, /only a human label can/);
  });

  it("shows windows with evidence first and says when they are only guesses", () => {
    const tags = tagsWith(moments, [[5, { loose_material_or_spoon: true }]]);
    const queue = buildReviewQueue({ narration: "Scoop a little powder with the spoon.", productName: "X", moments, tags });
    assert.equal(queue.items[0].candidatesAreGuesses, false);
    assert.equal(queue.items[0].candidates[0].momentId, 5);
    assert.equal(queue.items[0].candidates[0].level, "possible");
  });

  it("explains unknown (windows not analysed) and not found (all analysed, nothing there)", () => {
    const partial = tagsWith(moments, [[1, { liquid_pouring: false }]]);
    assert.match(buildReviewQueue({ narration: "Pour the water in.", productName: "X", moments, tags: partial }).items[0].reason, /not analysed yet/);
    const all = tagsWith(moments, moments.map((m) => [m.id, { liquid_pouring: false }] as [number, Record<string, boolean | null>]));
    assert.match(buildReviewQueue({ narration: "Pour the water in.", productName: "X", moments, tags: all }).items[0].reason, /no analysed window shows it/);
  });

  it("the label template is a valid version 2 label that, once answered, removes the item", () => {
    const fingerprints = { "videos/one.mov": "99:1", "videos/two.mov": "98:2" };
    const first = buildReviewQueue({ narration: "Press the power button.", productName: "X", moments, fingerprints });
    const template = first.items[0].template;
    assert.equal(template.fingerprint?.includes(":"), true);
    assert.deepEqual(template.facets, { action: "press", part: "button" });
    const parsed = parseFootageLabels({ format: FOOTAGE_LABELS_FORMAT, labels: [template] });
    assert.equal(parsed.labels.length, 1, parsed.problems.join(";"));
    const applied = applyFootageLabels(parsed.labels, moments, fingerprints);
    const second = buildReviewQueue({ narration: "Press the power button.", productName: "X", moments, labels: applied.humanLabels });
    assert.equal(second.items.length, 0);
    assert.deepEqual(second.satisfied, [1]);
  });

  it("answering one item does not hide the others, and a 'not there' label does not satisfy", () => {
    const text = "Press the power button. Pour the water in.";
    const labels = applyFootageLabels(parseFootageLabels({ format: FOOTAGE_LABELS_FORMAT, labels: [{ sourceVideo: "videos/one.mov", startSeconds: 0, endSeconds: 2.8, cue: "button_pressed", present: false }] }).labels, moments).humanLabels;
    const queue = buildReviewQueue({ narration: text, productName: "X", moments, labels });
    assert.equal(queue.items.length, 2);
  });

  it("limits the candidates, keeps the window order deterministic and never changes its input", () => {
    const snapshot = JSON.stringify(moments);
    const a = buildReviewQueue({ narration: SCRIPTS.kitchen.text, productName: "X", moments, candidatesPerItem: 2 });
    const b = buildReviewQueue({ narration: SCRIPTS.kitchen.text, productName: "X", moments: [...moments].reverse(), candidatesPerItem: 2 });
    assert.ok(a.items.every((i) => i.candidates.length <= 2));
    assert.deepEqual(a, b);
    assert.equal(JSON.stringify(moments), snapshot);
  });

  it("prints a readable queue that says answering is optional", () => {
    const text = formatReviewQueue(buildReviewQueue({ narration: SCRIPTS.electronics.text, productName: "X", moments }));
    assert.match(text, /Review queue: \d+ visual requirement/);
    assert.match(text, /Answering is optional/);
    assert.match(text, /label to copy/);
    assert.match(text, /"format"|"sourceVideo"/);
  });
});

describe("the review command reads and writes nothing", () => {
  let dir: string;
  let analysis: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "review-"));
    analysis = path.join(dir, "analysis");
    mkdirSync(analysis);
    mkdirSync(path.join(dir, "out"));
    const moments = footage();
    writeFileSync(path.join(analysis, "moments.json"), JSON.stringify({ format: "moments/1", moments, sources: [] }));
    writeFileSync(path.join(dir, "out", "script.json"), JSON.stringify({ script: { fullNarration: SCRIPTS.kitchen.text } }));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const snapshot = (root: string): string[] =>
    readdirSync(root, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? snapshot(path.join(root, e.name)).map((f) => `${e.name}/${f}`) : [`${e.name}:${readFileSync(path.join(root, e.name)).length}`])).sort();
  const options = () => ({ productName: "X", scriptFile: path.join(dir, "out", "script.json"), analysisDirectory: analysis });

  it("works with no tags and no labels at all, and changes no file", async () => {
    const before = snapshot(dir);
    const result = await runReview(options());
    assert.ok(result.queue.items.length > 0);
    assert.ok(result.warnings.some((w) => /No moment-tags\.json/.test(w)));
    assert.deepEqual(snapshot(dir), before);
  });

  it("reads labels of either version and a supplement, still without writing", async () => {
    const moments = footage();
    writeFileSync(path.join(analysis, "moment-tags.json"), JSON.stringify(tagsWith(moments, [[1, { liquid_pouring: true }]])));
    writeFileSync(path.join(analysis, "moment-labels.json"), JSON.stringify({ format: LEGACY_LABELS_FORMAT, labels: [{ key: momentKey(moments[1]), cue: "button_pressed", present: true }] }));
    const before = snapshot(dir);
    const result = await runReview(options());
    assert.deepEqual(result.queue.satisfied.sort(), [1, 2]);
    writeFileSync(path.join(analysis, "moment-labels.json"), JSON.stringify({ format: FOOTAGE_LABELS_FORMAT, labels: [{ sourceVideo: "videos/one.mov", startSeconds: 2.8, endSeconds: 5.0, facets: { action: "press", part: "button" }, present: true }] }));
    const v2 = await runReview(options());
    assert.ok(v2.queue.satisfied.includes(2));
    assert.deepEqual(snapshot(dir).filter((f) => !f.startsWith("analysis/moment-labels")), before.filter((f) => !f.startsWith("analysis/moment-labels")));
  });

  it("fails clearly on missing inputs", async () => {
    rmSync(path.join(analysis, "moments.json"));
    await assert.rejects(runReview(options()), /footage scan first/);
    rmSync(path.join(dir, "out", "script.json"));
    await assert.rejects(runReview(options()), /Script not found/);
  });

  it("reads --limit and --json", () => {
    assert.deepEqual(parseReviewArguments([]), { json: false });
    assert.deepEqual(parseReviewArguments(["--limit=2", "--json"]), { limit: 2, json: true });
    for (const bad of ["--limit=0", "--limit=x", "--limit=", "--nope"]) assert.throws(() => parseReviewArguments([bad]), bad);
  });
});
