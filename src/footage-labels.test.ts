import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  FOOTAGE_LABELS_FORMAT,
  LEGACY_LABELS_FORMAT,
  MIN_LABEL_OVERLAP_SECONDS,
  applyFootageLabels,
  cueForFacets,
  facetsForCue,
  fingerprintOf,
  normalizeFacet,
  normalizeFacets,
  parseFootageLabels,
  statFingerprints,
  type FootageLabel,
} from "./footage-labels.js";
import { buildMomentPlan } from "./moment-plan.js";
import { emptyFile, makeTag, matchRequirement, momentKey, parseLabelsFile, upsertTag, type MomentRef } from "./moment-tags.js";
import { CUE_NAMES } from "./visual-cues.js";
import { extractRequirements } from "./visual-requirements.js";

// Two products from different categories share the same machinery: only the footage differs.
const clip = (id: number, source: string, start: number, duration = 2.8, priority = id): MomentRef => ({
  id, sourceVideo: source, startSeconds: start, durationSeconds: duration, priority, quiet: false, peakSeconds: start + duration / 2,
});
const footage = (source: string, windows = 8): MomentRef[] => Array.from({ length: windows }, (_, i) => clip(i + 1, source, +(i * 2.8).toFixed(3), 2.8, ((i * 5) % windows) + 1));
const v2 = (labels: unknown[]) => ({ format: FOOTAGE_LABELS_FORMAT, labels });
const label = (extra: Partial<FootageLabel> & { sourceVideo: string }): FootageLabel => ({ startSeconds: 0, endSeconds: 1, facets: { action: "press" }, present: true, ...extra });

describe("facets", () => {
  it("are normalised free text, so any product part or action can be named", () => {
    assert.equal(normalizeFacet("  Brew-Strength  Dial "), "brew strength dial");
    assert.equal(normalizeFacet("!!"), undefined);
    assert.equal(normalizeFacet(3), undefined);
    assert.deepEqual(normalizeFacets({ action: "Tap", part: "Zipper pull", color: "red", target: "" }), { action: "tap", part: "zipper pull" });
    assert.deepEqual(normalizeFacets(null), {});
  });

  it("map to a generic cue for products of any category", () => {
    const cases: Array<[Record<string, string>, string | undefined]> = [
      [{ action: "pour", object: "liquid", target: "reservoir" }, "liquid_pouring"], // kitchen appliance
      [{ action: "fill", target: "tank" }, "liquid_pouring"],
      [{ action: "press", part: "power button" }, "button_pressed"], // electronics
      [{ action: "insert", object: "cable", target: "port" }, "item_placed_in_container"],
      [{ action: "open", part: "front flap" }, "lid_or_cover_handled"], // bag
      [{ action: "unzip", part: "zipper" }, "lid_or_cover_handled"],
      [{ action: "scoop", object: "powder" }, "loose_material_or_spoon"], // beauty / food
      [{ action: "add", object: "powder" }, "loose_material_or_spoon"],
      [{ action: "spray", object: "perfume", target: "wrist" }, "product_in_use"],
      [{ action: "hold", object: "pillow" }, "product_in_use"],
      [{ part: "label" }, "label_or_text_visible"],
      [{ object: "packaging" }, "packaging_visible"],
      [{ shot: "closeup" }, "product_closeup"],
      [{ object: "banana" }, undefined],
    ];
    for (const [facets, cue] of cases) assert.equal(cueForFacets(facets), cue, JSON.stringify(facets));
  });

  it("every cue has template facets that map back to the same cue", () => {
    for (const cue of CUE_NAMES) assert.equal(cueForFacets(facetsForCue(cue)), cue, cue);
  });
});

describe("reading label files", () => {
  it("reads version 2 and drops bad entries with a note", () => {
    const parsed = parseFootageLabels(v2([
      { sourceVideo: "v/a.mov", fingerprint: "10:20", startSeconds: 1, endSeconds: 2, facets: { action: "Pour", target: "Reservoir" }, present: true, note: "yes" },
      { sourceVideo: "v/a.mov", startSeconds: 3, endSeconds: 4, cue: "button_pressed", present: false },
      { sourceVideo: "v/a.mov", startSeconds: 5, endSeconds: 4, facets: { action: "x" }, present: true },
      { sourceVideo: "v/a.mov", startSeconds: 1, endSeconds: 2, present: true },
      { startSeconds: 1, endSeconds: 2, facets: { action: "x" }, present: true },
      { sourceVideo: "v/a.mov", startSeconds: 1, endSeconds: 2, facets: { action: "x" }, cue: "teleport", present: true },
      { sourceVideo: "v/a.mov", startSeconds: 1, endSeconds: 2, facets: { action: "x" }, present: "yes" },
      null,
    ]));
    assert.equal(parsed.version, 2);
    assert.equal(parsed.labels.length, 2);
    assert.deepEqual(parsed.labels[0].facets, { action: "pour", target: "reservoir" });
    assert.equal(parsed.labels[0].fingerprint, "10:20");
    assert.equal(parsed.labels[1].cue, "button_pressed");
    assert.equal(parsed.problems.length, 6);
  });

  it("still reads version 1 files exactly as before", () => {
    const raw = { format: LEGACY_LABELS_FORMAT, labels: [{ key: "videos/a b|0|2.8", cue: "button_pressed", present: true, note: "seen" }, { key: "bad", cue: "button_pressed", present: true }, { key: "v|0|3", cue: "nonsense", present: true }] };
    const parsed = parseFootageLabels(raw);
    assert.equal(parsed.version, 1);
    assert.equal(parsed.labels.length, 1);
    assert.deepEqual(
      { ...parsed.labels[0] },
      { sourceVideo: "videos/a b", startSeconds: 0, endSeconds: 2.8, facets: facetsForCue("button_pressed"), cue: "button_pressed", present: true, note: "seen", legacy: true }
    );
    assert.equal(parsed.problems.length, 2);
    // the old reader also accepts the good entry (it never checked the shape of the key)
    assert.ok(parseLabelsFile(raw).labels.some((l) => l.key === "videos/a b|0|2.8"));
  });

  it("ignores other formats and non-objects without failing", () => {
    for (const raw of [null, undefined, 3, "x", [], { format: "other" }, { format: FOOTAGE_LABELS_FORMAT }]) {
      const parsed = parseFootageLabels(raw);
      assert.deepEqual(parsed.labels, []);
    }
    assert.equal(parseFootageLabels({ format: "other" }).version, 0);
  });
});

describe("turning labels into evidence on windows", () => {
  const moments = footage("v/bag.mov");
  const key = (i: number) => momentKey(moments[i]);

  it("a legacy label reaches exactly its own window", () => {
    const { humanLabels } = applyFootageLabels(parseFootageLabels({ format: LEGACY_LABELS_FORMAT, labels: [{ key: key(2), cue: "lid_or_cover_handled", present: true }] }).labels, moments);
    assert.deepEqual(humanLabels.map((l) => [l.key, l.cue, l.present]), [[key(2), "lid_or_cover_handled", true]]);
  });

  it("a positive label reaches every window that shares enough footage, with its own seconds", () => {
    const { humanLabels, outcomes } = applyFootageLabels([label({ sourceVideo: "v/bag.mov", startSeconds: 2.2, endSeconds: 3.4, cue: "button_pressed" })], moments);
    // window 2 is 2.8-5.6 (0.6 s shared), window 1 is 0-2.8 (0.6 s shared)
    assert.deepEqual(humanLabels.map((l) => l.key), [key(0), key(1)]);
    assert.deepEqual([humanLabels[1].startSeconds, humanLabels[1].endSeconds], [2.8, 3.4]);
    assert.equal(outcomes[0].applied, 2);
  });

  it("a sliver of overlap does not count, unless it is most of a short label", () => {
    const tiny = applyFootageLabels([label({ sourceVideo: "v/bag.mov", startSeconds: 2.6, endSeconds: 3.6, cue: "button_pressed" })], moments);
    assert.deepEqual(tiny.humanLabels.map((l) => l.key), [key(1)], "0.2 s into window 1 is below the minimum");
    assert.ok(0.2 < MIN_LABEL_OVERLAP_SECONDS);
    const short = applyFootageLabels([label({ sourceVideo: "v/bag.mov", startSeconds: 2.7, endSeconds: 2.9, cue: "button_pressed" })], moments);
    assert.equal(short.humanLabels.length, 2, "half of a 0.2 s label lies in each window, so both reach");
  });

  it("'not there' excludes a window only when it covers most of it", () => {
    const most = applyFootageLabels([label({ sourceVideo: "v/bag.mov", startSeconds: 2.8, endSeconds: 5.0, cue: "button_pressed", present: false })], moments);
    assert.deepEqual(most.humanLabels.map((l) => [l.key, l.present]), [[key(1), false]]);
    const small = applyFootageLabels([label({ sourceVideo: "v/bag.mov", startSeconds: 2.8, endSeconds: 3.8, cue: "button_pressed", present: false })], moments);
    assert.equal(small.humanLabels.length, 0);
    assert.ok(small.warnings.some((w) => /covers under 60%/.test(w)));
  });

  it("uses facets when no cue is given; facets with no generic cue still become facts for matching", () => {
    const mapped = applyFootageLabels([label({ sourceVideo: "v/bag.mov", startSeconds: 0, endSeconds: 2, facets: { action: "open", part: "flap" } })], moments);
    assert.equal(mapped.humanLabels[0].cue, "lid_or_cover_handled");
    const unmapped = applyFootageLabels([label({ sourceVideo: "v/bag.mov", startSeconds: 0, endSeconds: 2, facets: { object: "banana" } })], moments);
    assert.equal(unmapped.humanLabels.length, 0, "no generic cue, so no cue-level label");
    assert.ok(unmapped.facts.length > 0, "but the facets still reach the windows, for semantic matching");
    assert.equal(unmapped.facts[0].facets.object, "banana");
  });

  it("checks fingerprints: a changed file voids the label, an unknown one only warns", () => {
    const fp = { "v/bag.mov": fingerprintOf(100, 5) };
    const base = { sourceVideo: "v/bag.mov", startSeconds: 0, endSeconds: 2, cue: "button_pressed" as const };
    const stale = applyFootageLabels([label({ ...base, fingerprint: "100:6" })], moments, fp);
    assert.equal(stale.humanLabels.length, 0);
    assert.match(stale.warnings[0], /has changed/);
    const fresh = applyFootageLabels([label({ ...base, fingerprint: "100:5" })], moments, fp);
    assert.equal(fresh.humanLabels.length, 1);
    assert.deepEqual(fresh.warnings, []);
    const unchecked = applyFootageLabels([label({ ...base, fingerprint: "100:5" })], moments, {});
    assert.equal(unchecked.humanLabels.length, 1);
    assert.match(unchecked.warnings[0], /could not be checked/);
    const none = applyFootageLabels([label(base)], moments, fp);
    assert.equal(none.humanLabels.length, 1);
    assert.match(none.warnings[0], /no fingerprint/);
  });

  it("ignores a label about a video that is not in the scan", () => {
    const result = applyFootageLabels([label({ sourceVideo: "v/other.mov", cue: "button_pressed" })], moments);
    assert.equal(result.humanLabels.length, 0);
    assert.match(result.warnings[0], /source video not found/);
  });

  it("the last label wins for a window and cue", () => {
    const labels = [
      label({ sourceVideo: "v/bag.mov", startSeconds: 0, endSeconds: 2.8, cue: "button_pressed", present: true }),
      label({ sourceVideo: "v/bag.mov", startSeconds: 0, endSeconds: 2.8, cue: "button_pressed", present: false }),
    ];
    const { humanLabels } = applyFootageLabels(labels, moments);
    const requirement = extractRequirements("Press the power button.", "Anything")[0];
    const match = matchRequirement(requirement, moments, undefined, humanLabels);
    assert.equal(match.ranked.find((r) => r.id === 1)?.level, "excluded");
  });

  it("measures real files by size and modification time, and leaves unreadable ones out", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "labels-"));
    try {
      writeFileSync(path.join(dir, "a.mov"), "12345");
      const result = await statFingerprints(["a.mov", "missing.mov"], (s) => path.join(dir, s));
      assert.match(result["a.mov"], /^5:\d+$/);
      assert.equal(result["missing.mov"], undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("labels are optional and only help", () => {
  const moments = footage("v/pillow.mov");
  const narration = "Press the power button. Unbox it now. Tap the cart today.";
  const input = (extra = {}) => ({ narration, productName: "Anything", audioDuration: 16, moments, limits: { minDuration: 1, maxDuration: 4 }, ...extra });

  it("a plan without labels is identical whether labels are missing or empty", () => {
    assert.deepEqual(buildMomentPlan(input()), buildMomentPlan(input({ labels: [] })));
  });

  it("a timed label confirms the window and centres the shot on that time", () => {
    const target = moments[4]; // 11.2 - 14.0
    const { humanLabels } = applyFootageLabels([label({ sourceVideo: "v/pillow.mov", startSeconds: 13.0, endSeconds: 13.8, cue: "button_pressed" })], moments);
    const plan = buildMomentPlan(input({ labels: humanLabels }));
    const shot = plan.clips.find((clip) => clip.evidence.momentId === target.id);
    assert.ok(shot, "the labelled window is used");
    assert.equal(shot.evidence.level, "verified");
    assert.ok(shot.sourceStartSeconds <= 13.0 && 13.8 <= shot.sourceStartSeconds + shot.durationSeconds + 0.2, "the shot covers the labelled seconds");
  });

  it("labels never turn a fallback into 'confirmed': only verified, with a human source in the note", () => {
    const { humanLabels } = applyFootageLabels([label({ sourceVideo: "v/pillow.mov", startSeconds: 0, endSeconds: 2.8, cue: "button_pressed" })], moments);
    const plan = buildMomentPlan(input({ labels: humanLabels }));
    for (const clip of plan.clips.filter((c) => c.evidence.basis === "evidence")) assert.equal(clip.evidence.level, "verified");
    assert.ok(plan.clips.some((c) => /^Verified by a human label/.test(c.action)));
  });

  it("builds a valid empty tag set for the planner without any labels file", () => {
    const tags = upsertTag(emptyFile("m", 1, []), makeTag(moments[0], [{ seconds: 1, role: "primary", answers: { liquid_pouring: true } }]));
    assert.ok(buildMomentPlan(input({ tags })).clips.length > 0);
  });
});
