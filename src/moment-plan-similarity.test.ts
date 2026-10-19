import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FOOTAGE_LABELS_FORMAT, applyFootageLabels, parseFootageLabels } from "./footage-labels.js";
import { buildMomentPlan, type EditInput, type PlannedMomentClip } from "./moment-plan.js";
import { emptyFile, makeTag, type MomentRef, type MomentTagsFile } from "./moment-tags.js";
import type { AppearanceData } from "./shot-similarity.js";
import type { CueName } from "./visual-cues.js";

const LIMITS = { minDuration: 1, maxDuration: 4 };
const pic = (value: number) => Array<number>(112).fill(value);
const windows = (sources: string[], priorities: Record<string, number> = {}): MomentRef[] =>
  sources.flatMap((source, s) =>
    [0, 3, 6, 9].map((start, i) => ({ id: s * 4 + i + 1, sourceVideo: source, startSeconds: start, durationSeconds: 3, priority: priorities[`${source}@${start}`] ?? 10 + s * 4 + i, quiet: false, peakSeconds: start + 1.5 }))
  );
// a source in which every moment looks like `valueOf(t)`
const scene = (source: string, valueOf: (t: number) => number): AppearanceData => ({ [source]: Array.from({ length: 25 }, (_, i) => ({ t: i / 2, appearance: pic(valueOf(i / 2)) })) });
const merge = (...parts: AppearanceData[]): AppearanceData => Object.assign({}, ...parts);
const tagsFor = (moments: MomentRef[], pick: (m: MomentRef) => Partial<Record<CueName, boolean>> | undefined): MomentTagsFile =>
  moments.reduce((file, m) => {
    const answers = pick(m);
    return answers ? { ...file, tags: { ...file.tags, [`${m.sourceVideo}|${m.startSeconds}|${m.durationSeconds}`]: makeTag(m, [{ seconds: m.startSeconds + 1.5, role: "primary", answers }]) } } : file;
  }, emptyFile("m", 1, []));
const plan = (moments: MomentRef[], narration: string, extra: Partial<EditInput> = {}) =>
  buildMomentPlan({ narration, productName: "Whatever", audioDuration: 12, moments, limits: LIMITS, ...extra });
const spansOf = (clips: PlannedMomentClip[]) => clips.map((c) => ({ source: c.sourceVideo, start: c.sourceStartSeconds, end: c.sourceStartSeconds + c.durationSeconds }));
const labelled = (moments: MomentRef[], labels: unknown[]) => {
  const applied = applyFootageLabels(parseFootageLabels({ format: FOOTAGE_LABELS_FORMAT, labels }).labels, moments);
  return { labels: applied.humanLabels, labelFacts: applied.facts };
};

describe("one continuous take is not used again and again", () => {
  const sources = ["v/take.mov", "v/b.mov", "v/c.mov", "v/d.mov"];
  const moments = windows(sources, { "v/take.mov@0": 1, "v/take.mov@3": 2, "v/take.mov@6": 3, "v/take.mov@9": 4 }); // the best T0 priorities sit in the one take
  // the one take has a single picture; the other files change from window to window and from file to file
  const appearance = merge(
    scene("v/take.mov", () => 255),
    scene("v/b.mov", (t) => 20 + 60 * Math.floor(t / 3)),
    scene("v/c.mov", (t) => 50 + 60 * Math.floor(t / 3)),
    scene("v/d.mov", (t) => 5 + 60 * Math.floor(t / 3) + (t < 3 ? 25 : 0))
  );
  const tags = tagsFor(moments, () => ({ liquid_pouring: true })); // every window shows pouring, as far as the model can tell
  const narration = "Pour the tea into the glass. Pour the water into the tank. Pour a little more. Tap the cart now.";

  it("uses at most one shot of a take whose windows all look the same, when other footage shows the same action", () => {
    const result = plan(moments, narration, { tags, appearance });
    assert.ok(result.clips.filter((c) => c.sourceVideo === "v/take.mov").length <= 1);
    assert.deepEqual(result.repeats.filter((r) => r.kind === "duplicate"), []);
    assert.equal(result.pictureData, true);
  });

  it("without the pictures the same take can be used repeatedly (what the picture check prevents)", () => {
    const result = plan(moments, narration, { tags });
    assert.equal(result.pictureData, false);
    assert.ok(result.clips.filter((c) => c.sourceVideo === "v/take.mov").length >= 1);
  });

  it("two consecutive shots never look alike when different footage is available", () => {
    const result = plan(moments, narration, { tags, appearance });
    assert.deepEqual(result.repeats.filter((r) => r.consecutive), []);
  });
});

describe("relevance comes first", () => {
  it("a relevant shot that only looks alike is still chosen over an unrelated shot that looks different", () => {
    const sources = ["v/a.mov", "v/b.mov", "v/c.mov", "v/d.mov"];
    const moments = windows(sources);
    // two relevant windows in different files with a similar (not identical) picture, everything else unrelated
    const tags = tagsFor(moments, (m) => (m.sourceVideo === "v/a.mov" && m.startSeconds === 3) || (m.sourceVideo === "v/b.mov" && m.startSeconds === 3) ? { liquid_pouring: true } : undefined);
    const appearance = merge(scene("v/a.mov", () => 100), scene("v/b.mov", () => 118), scene("v/c.mov", () => 30), scene("v/d.mov", () => 230));
    const result = plan(moments, "Pour the tea into the glass. Pour the water into the tank. Tap the cart now.", { tags, appearance, audioDuration: 9 });
    const relevant = result.clips.filter((c) => c.evidence.basis === "evidence");
    assert.deepEqual(relevant.map((c) => c.sourceVideo).sort(), ["v/a.mov", "v/b.mov"]);
    assert.ok(result.repeats.some((r) => r.kind === "similar"), "and the report says they look alike");
    assert.deepEqual(result.repeats.filter((r) => r.kind === "duplicate"), []);
  });

  it("a verified label still wins over a look-alike of an earlier shot", () => {
    const sources = ["v/a.mov", "v/b.mov", "v/c.mov"];
    const moments = windows(sources);
    const appearance = merge(scene("v/a.mov", () => 100), scene("v/b.mov", () => 120), scene("v/c.mov", () => 200));
    const result = plan(moments, "Press the start button. Tap the cart now.", {
      appearance,
      audioDuration: 8,
      ...labelled(moments, [{ sourceVideo: "v/b.mov", startSeconds: 4, endSeconds: 5, facets: { action: "press", part: "button" }, present: true }]),
    });
    const press = result.clips.find((c) => c.evidence.level === "verified");
    assert.ok(press, "the labelled press is used");
    assert.equal(press.sourceVideo, "v/b.mov");
  });
});

describe("different actions are not duplicates because of a static camera", () => {
  it("two labelled actions in one file with almost the same picture are both used", () => {
    const moments = windows(["v/gadget.mov", "v/x.mov", "v/y.mov"]);
    const appearance = merge(scene("v/gadget.mov", () => 100), scene("v/x.mov", () => 180), scene("v/y.mov", () => 40));
    // windows 0-3 s and 6-9 s of the gadget file: a static camera, nearly the same picture, but two different actions
    const result = plan(moments, "Press the power button, then open the lid.", {
      appearance,
      audioDuration: 6,
      ...labelled(moments, [
        { sourceVideo: "v/gadget.mov", startSeconds: 1, endSeconds: 2, facets: { action: "press", part: "power button" }, present: true },
        { sourceVideo: "v/gadget.mov", startSeconds: 7, endSeconds: 8, facets: { action: "open", part: "lid" }, present: true },
      ]),
    });
    const verified = result.clips.filter((c) => c.evidence.level === "verified");
    assert.deepEqual(verified.map((c) => c.evidence.intent?.action).sort(), ["open", "press"]);
    assert.deepEqual(result.repeats.filter((r) => r.kind === "duplicate"), []);
  });
});

describe("when there is not enough distinct footage", () => {
  const sources = ["v/a.mov", "v/b.mov", "v/c.mov"];
  const moments = windows(sources);
  // everything is one scene with the same picture
  const appearance = merge(scene("v/a.mov", () => 100), scene("v/b.mov", () => 101), scene("v/c.mov", () => 102));

  it("still finishes the video, and says which shots repeat and why", () => {
    const result = plan(moments, "Pour the tea. Pour the water. Pour more. Tap the cart now.", { appearance, tags: tagsFor(moments, () => ({ liquid_pouring: true })) });
    assert.ok(Math.abs(result.clips.reduce((sum, c) => sum + c.outputDurationSeconds, 0) - 12) < 1e-6);
    assert.ok(result.repeats.some((r) => r.kind === "duplicate"));
    assert.ok(result.warnings.some((w) => /repeat the same footage/.test(w) && /not enough distinct footage/.test(w)));
    assert.ok(result.clips.every((c) => c.playbackSpeed === 1));
  });

  it("the report entries say how the shots relate", () => {
    const result = plan(moments, "Pour the tea. Pour the water. Pour more. Tap the cart now.", { appearance });
    for (const pair of result.repeats) {
      assert.ok(pair.a < pair.b && pair.distance !== undefined && typeof pair.sameFile === "boolean");
      assert.equal(pair.consecutive, pair.b === pair.a + 1);
    }
  });
});

describe("settings, missing data and determinism", () => {
  const moments = windows(["v/a.mov", "v/b.mov", "v/c.mov"]);
  const appearance = merge(scene("v/a.mov", () => 100), scene("v/b.mov", () => 100), scene("v/c.mov", () => 100));
  const narration = "Pour the tea. Pour the water. Pour more. Tap the cart now.";

  it("the limits can be switched off: nothing is then called a repeat", () => {
    const result = plan(moments, narration, { appearance, similarity: { identicalBelow: 0, duplicateBelow: 0, continuousBelow: 0, similarBelow: 0, nearGapSeconds: 0, takeGapSeconds: 0 } });
    assert.deepEqual(result.repeats, []);
  });

  it("an empty picture set behaves like none", () => {
    const a = plan(moments, narration, { appearance: {} });
    const b = plan(moments, narration);
    assert.deepEqual(a.clips, b.clips);
    assert.equal(a.pictureData, false);
  });

  it("is the same for any input order and does not depend on the product's name", () => {
    const one = plan(moments, narration, { appearance, productName: "Alpha One" });
    const two = plan([...moments].reverse(), narration, { appearance, productName: "Zeta Nine Pro" });
    assert.deepEqual(spansOf(one.clips), spansOf(two.clips));
  });

  it("does not change its inputs", () => {
    const snapshot = JSON.stringify([moments, appearance]);
    plan(moments, narration, { appearance });
    assert.equal(JSON.stringify([moments, appearance]), snapshot);
  });

  it("keeps every other rule: normal speed, exact length, inside the sources, no overlaps", () => {
    const result = plan(moments, narration, { appearance });
    assert.ok(Math.abs(result.clips.reduce((sum, c) => sum + c.outputDurationSeconds, 0) - 12) < 1e-6);
    for (const c of result.clips) assert.ok(c.sourceStartSeconds >= 0 && c.sourceStartSeconds + c.durationSeconds <= 12 + 1e-6);
    spansOf(result.clips).forEach((x, i, all) => all.slice(i + 1).forEach((y) => { if (x.source === y.source) assert.ok(x.end <= y.start + 0.05 || y.end <= x.start + 0.05); }));
  });
});

describe("other categories: a bag, a cushion and a gadget", () => {
  const stories: Array<[string, string]> = [
    ["bag", "Open the front flap. Slide your phone into the pocket. Zip it shut. Tap the shop link."],
    ["cushion", "Unzip the cover. Place the cushion between your knees. Toss the cover in the wash. Order today."],
    ["gadget", "Press the power button. Plug the cable into the port. Turn the dial. Grab yours today."],
  ];
  for (const [name, narration] of stories) {
    it(`${name}: no two consecutive shots repeat the same footage when other footage exists`, () => {
      const moments = windows(["v/a.mov", "v/b.mov", "v/c.mov", "v/d.mov", "v/e.mov"]);
      // each file is one calm take with its own picture; the first file is also the most attractive one
      // ten mutually different pictures (28 apart) spread over five files: enough distinct footage for the whole story
      const levels = [0, 28, 56, 84, 112, 140, 168, 196, 224, 252];
      const appearance = merge(
        ...["v/a.mov", "v/b.mov", "v/c.mov", "v/d.mov", "v/e.mov"].map((source, s) => scene(source, (t) => levels[(s * 2 + (Math.floor(t / 3) % 2)) % levels.length]))
      );
      const result = plan(moments, narration, { appearance, audioDuration: 14 });
      assert.deepEqual(result.repeats.filter((r) => r.consecutive), []);
      assert.deepEqual(result.repeats.filter((r) => r.kind === "duplicate"), []);
      assert.ok(result.clips.length >= 6);
    });
  }
});
