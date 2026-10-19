import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_SIMILARITY, pictureDistance, relateShots, resolveSimilarity, samplesBetween, similarityCloseness, type AppearanceData } from "./shot-similarity.js";

// A picture is 112 cells of one brightness, so the difference between two pictures is exactly the difference of the values.
const pic = (value: number) => Array<number>(112).fill(value);
const take = (source: string, value: number, from = 0, to = 12): AppearanceData => ({
  [source]: Array.from({ length: Math.round((to - from) * 2) + 1 }, (_, i) => ({ t: from + i / 2, appearance: pic(value) })),
});
const merge = (...parts: AppearanceData[]): AppearanceData => Object.assign({}, ...parts);
const span = (source: string, start: number, action?: string) => ({ sourceVideo: source, startSeconds: start, endSeconds: start + 2, ...(action ? { action } : {}) });

describe("picture distance", () => {
  it("is the mean brightness difference, symmetric, zero for the same picture", () => {
    assert.equal(pictureDistance([pic(100)], [pic(100)]), 0);
    assert.equal(pictureDistance([pic(100)], [pic(112)]), 12);
    assert.equal(pictureDistance([pic(100)], [pic(130)]), pictureDistance([pic(130)], [pic(100)]));
  });

  it("compares each picture with its closest one, so the same action at a different moment still matches", () => {
    assert.equal(pictureDistance([pic(10), pic(200)], [pic(200), pic(10)]), 0);
    assert.equal(pictureDistance([pic(10), pic(200)], [pic(10)]), 47.5, "(0 + 95) / 2: the 200 picture has no close partner");
  });

  it("says nothing without pictures, and picks the samples of a shot by time", () => {
    assert.equal(pictureDistance([], [pic(1)]), undefined);
    const data = take("a.mov", 50, 0, 4);
    assert.equal(samplesBetween(data, "a.mov", 1, 2).length, 3);
    assert.equal(samplesBetween(data, "missing.mov", 1, 2).length, 0);
    assert.equal(samplesBetween(undefined, "a.mov", 1, 2).length, 0);
  });
});

describe("telling repeated footage from look-alike footage", () => {
  const data = (valueA: number, valueB: number, sameFile = false) => (sameFile ? { "a.mov": [...take("a.mov", valueA, 0, 2)["a.mov"], ...take("a.mov", valueB, 6, 8)["a.mov"]] } : merge(take("a.mov", valueA), take("b.mov", valueB)));

  it("a practically identical picture is a duplicate with the same action or in the same take, not for different actions elsewhere", () => {
    assert.equal(relateShots(span("a.mov", 0, "pour"), span("b.mov", 0, "pour"), data(100, 103), DEFAULT_SIMILARITY).kind, "duplicate");
    assert.equal(relateShots(span("a.mov", 0, "pour"), span("b.mov", 0, "press"), data(100, 103), DEFAULT_SIMILARITY).kind, "different", "different action, different file");
    assert.equal(relateShots(span("a.mov", 0, "pour"), span("a.mov", 5, "press"), data(100, 103, true), DEFAULT_SIMILARITY).kind, "different", "different action, 3 s+ apart");
    assert.equal(relateShots({ sourceVideo: "a.mov", startSeconds: 0, endSeconds: 2, action: "pour" }, { sourceVideo: "a.mov", startSeconds: 3.5, endSeconds: 5.5, action: "press" }, take("a.mov", 100), DEFAULT_SIMILARITY).kind, "duplicate", "different action but the same take");
  });

  it("a very similar picture is a duplicate only with the same action or in the same take", () => {
    assert.equal(relateShots(span("a.mov", 0, "pour"), span("b.mov", 0, "pour"), data(100, 109)).kind, "duplicate");
    assert.equal(relateShots(span("a.mov", 0, "pour"), span("b.mov", 0, "press"), data(100, 109)).kind, "different", "different actions are never duplicates by appearance alone");
    // same file, 4 s apart, different actions: a static camera, not a repeat
    const same = relateShots(span("a.mov", 0, "pour"), span("a.mov", 6, "press"), data(100, 109, true));
    assert.equal(same.kind, "different");
    assert.equal(same.sameFile, true);
    assert.equal(same.gap, 4);
    // the same file touching within a second: one take, whatever the action
    const touching = relateShots({ sourceVideo: "a.mov", startSeconds: 0, endSeconds: 2, action: "pour" }, { sourceVideo: "a.mov", startSeconds: 2.5, endSeconds: 4.5, action: "press" }, take("a.mov", 100), DEFAULT_SIMILARITY);
    assert.equal(touching.kind, "duplicate");
  });

  it("a continuous take with the same action is a duplicate up to a larger difference", () => {
    const near = relateShots({ sourceVideo: "a.mov", startSeconds: 0, endSeconds: 2, action: "pour" }, { sourceVideo: "a.mov", startSeconds: 2.4, endSeconds: 4.4, action: "pour" }, merge({ "a.mov": [...take("a.mov", 100, 0, 2)["a.mov"], ...take("a.mov", 115, 2.4, 4.4)["a.mov"]] }));
    assert.equal(near.kind, "duplicate");
    const far = relateShots(span("a.mov", 0, "pour"), span("a.mov", 8, "pour"), { "a.mov": [...take("a.mov", 100, 0, 2)["a.mov"], ...take("a.mov", 115, 8, 10)["a.mov"]] });
    assert.equal(far.kind, "similar", "the same action 6 s later with a similar picture only looks alike");
  });

  it("look-alike footage from another file is similar, clearly different footage is different", () => {
    assert.equal(relateShots(span("a.mov", 0, "pour"), span("b.mov", 0, "pour"), data(100, 122)).kind, "similar");
    assert.equal(relateShots(span("a.mov", 0, "pour"), span("b.mov", 0, "pour"), data(100, 140)).kind, "different");
  });

  it("without pictures only the time speaks, and never says duplicate", () => {
    assert.equal(relateShots(span("a.mov", 0, "pour"), span("a.mov", 2.5, "pour"), undefined).kind, "similar");
    assert.equal(relateShots(span("a.mov", 0, "pour"), span("a.mov", 9, "pour"), undefined).kind, "different");
    assert.equal(relateShots(span("a.mov", 0, "pour"), span("b.mov", 0, "pour"), undefined).kind, "different");
  });

  it("the limits are settings, not facts", () => {
    const strict = resolveSimilarity({ duplicateBelow: 20, identicalBelow: 6 });
    assert.equal(relateShots(span("a.mov", 0, "pour"), span("b.mov", 0, "pour"), data(100, 117), strict).kind, "duplicate");
    assert.equal(relateShots(span("a.mov", 0, "pour"), span("b.mov", 0, "pour"), data(100, 117), DEFAULT_SIMILARITY).kind, "similar");
    const off = resolveSimilarity({ identicalBelow: 0, duplicateBelow: 0, continuousBelow: 0, similarBelow: 0 });
    assert.equal(relateShots(span("a.mov", 0, "pour"), span("b.mov", 0, "pour"), data(100, 100), off).kind, "different");
    assert.deepEqual(resolveSimilarity({ duplicateBelow: -3, similarBelow: "x", nearGapSeconds: NaN }), { ...DEFAULT_SIMILARITY });
  });

  it("is symmetric and says how close a look-alike is to a duplicate", () => {
    const d = data(100, 118);
    const ab = relateShots(span("a.mov", 0, "pour"), span("b.mov", 0, "pour"), d);
    const ba = relateShots(span("b.mov", 0, "pour"), span("a.mov", 0, "pour"), d);
    assert.deepEqual([ab.kind, ab.distance], [ba.kind, ba.distance]);
    assert.ok(similarityCloseness(ab) > similarityCloseness(relateShots(span("a.mov", 0, "pour"), span("b.mov", 0, "pour"), data(100, 124))));
    assert.equal(similarityCloseness({ kind: "different", sameFile: false, sameAction: true }), 0);
  });
});
