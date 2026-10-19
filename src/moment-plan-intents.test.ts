import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FOOTAGE_LABELS_FORMAT, applyFootageLabels, parseFootageLabels } from "./footage-labels.js";
import { buildMomentPlan, placeShot, type EditInput, type PlannedMomentClip, type QualityClip } from "./moment-plan.js";
import { emptyFile, makeTag, type MomentRef, type MomentTagsFile } from "./moment-tags.js";
import type { CueName } from "./visual-cues.js";

const LIMITS = { minDuration: 1, maxDuration: 4 };
// four source videos of 12 s, each cut into four windows of 3 s
const SOURCES = ["v/a.mov", "v/b.mov", "v/c.mov", "v/d.mov"];
const footage = (priorities: Record<string, number> = {}): MomentRef[] =>
  SOURCES.flatMap((source, s) =>
    [0, 3, 6, 9].map((start, i) => ({
      id: s * 4 + i + 1,
      sourceVideo: source,
      startSeconds: start,
      durationSeconds: 3,
      priority: priorities[`${source}@${start}`] ?? 8 + s * 4 + i,
      quiet: false,
      peakSeconds: start + 1.5,
    }))
  );
const idOf = (moments: MomentRef[], source: string, start: number) => moments.find((m) => m.sourceVideo === source && m.startSeconds === start)!.id;
const tagsFor = (moments: MomentRef[], entries: Array<[string, number, Partial<Record<CueName, boolean>>]>): MomentTagsFile =>
  entries.reduce((file, [source, start, answers]) => {
    const m = moments.find((x) => x.sourceVideo === source && x.startSeconds === start)!;
    return { ...file, tags: { ...file.tags, [`${m.sourceVideo}|${m.startSeconds}|${m.durationSeconds}`]: makeTag(m, [{ seconds: start + 1.5, role: "primary", answers }]) } };
  }, emptyFile("m", 1, []));
const clip = (source: string, start: number, action: string): QualityClip => ({ sourceVideo: source, startSeconds: start, durationSeconds: 3, action });
const labelsFor = (moments: MomentRef[], labels: unknown[]) => {
  const applied = applyFootageLabels(parseFootageLabels({ format: FOOTAGE_LABELS_FORMAT, labels }).labels, moments);
  return { labels: applied.humanLabels, labelFacts: applied.facts };
};
const shotsOf = (plan: ReturnType<typeof buildMomentPlan>, sentence: number, intent?: number) =>
  plan.clips.filter((c) => c.evidence.sentenceIndex === sentence && (intent === undefined || c.evidence.intent?.index === intent));
const assertValidPlan = (clips: PlannedMomentClip[], audio: number) => {
  assert.ok(Math.abs(clips.reduce((sum, c) => sum + c.outputDurationSeconds, 0) - audio) < 1e-6);
  for (const c of clips) {
    assert.equal(c.playbackSpeed, 1);
    assert.ok(c.sourceStartSeconds >= 0 && c.sourceStartSeconds + c.durationSeconds <= 12 + 1e-6, "inside its source video");
  }
  clips.forEach((a, i) => clips.slice(i + 1).forEach((b) => {
    if (a.sourceVideo === b.sourceVideo) assert.ok(a.sourceStartSeconds + a.durationSeconds <= b.sourceStartSeconds + 0.05 || b.sourceStartSeconds + b.durationSeconds <= a.sourceStartSeconds + 0.05, "no overlap");
  }));
  assert.equal(new Set(clips.map((c) => c.evidence.momentId)).size, clips.length);
};

// The three mismatches found in the second Iced Tea Maker video, restated for no product in particular.
const NARRATION = "Adjust the brew strength to your liking. Just fill the water reservoir and press a button. Tap the cart now.";
const SPANS = [{ start: 0, end: 4.5 }, { start: 4.5, end: 11 }, { start: 11, end: 14 }];
const moments = footage({ "v/b.mov@0": 1, "v/c.mov@3": 2, "v/c.mov@0": 5 });
const baseInput = (extra: Partial<EditInput> = {}): EditInput => ({ narration: NARRATION, productName: "Zenith Brewer", audioDuration: 14, moments, sentenceSpans: SPANS, limits: LIMITS, ...extra });
const CLIPS = [
  clip("v/c.mov", 0, "A hand is pouring water from a glass pitcher into the Zenith Brewer."),
  clip("v/c.mov", 3, "The Zenith Brewer is being used to pour iced tea into a glass."),
];
const TAGS = tagsFor(moments, [
  ["v/c.mov", 0, { liquid_pouring: true }],
  ["v/c.mov", 3, { liquid_pouring: true }],
  ["v/b.mov", 0, { product_in_use: true }],
  ["v/a.mov", 3, { product_in_use: true }],
]);

describe("mismatch: 'fill the water reservoir' chose pouring a drink into a glass", () => {
  it("without any description the best-priority pouring window wins (the facets are what decide)", () => {
    const plan = buildMomentPlan(baseInput({ tags: TAGS }));
    const fill = shotsOf(plan, 1, 0)[0];
    assert.equal(fill.evidence.momentId, idOf(moments, "v/c.mov", 3));
    assert.match(fill.action, /destination not checked/);
  });

  it("with descriptions it fills the machine with water, not a glass with tea, although the glass window has the better T0 priority", () => {
    const plan = buildMomentPlan(baseInput({ tags: TAGS, analyzedClips: CLIPS }));
    const fill = shotsOf(plan, 1, 0)[0];
    assert.equal(fill.evidence.momentId, idOf(moments, "v/c.mov", 0));
    assert.equal(fill.evidence.level, "confirmed", "the pour itself is as trusted as before");
    assert.equal(fill.evidence.slots?.target, "compatible");
    assert.ok(!/does not match/.test(fill.action));
    // the glass window may still serve the sentence later, but never first
    assert.ok(shotsOf(plan, 1, 0).findIndex((c) => c.evidence.momentId === idOf(moments, "v/c.mov", 3)) !== 0);
  });

  it("a person's label settles it", () => {
    const labelled = labelsFor(moments, [{ sourceVideo: "v/c.mov", startSeconds: 4, endSeconds: 5, facets: { action: "pour", object: "water", target: "reservoir" }, present: true }]);
    const plan = buildMomentPlan(baseInput({ tags: TAGS, analyzedClips: [CLIPS[1]], ...labelled }));
    const fill = shotsOf(plan, 1, 0)[0];
    assert.equal(fill.evidence.level, "verified");
    assert.equal(fill.evidence.slots?.target, "match");
  });
});

describe("mismatch: the real button press existed but was never chosen", () => {
  const labelled = labelsFor(moments, [{ sourceVideo: "v/d.mov", startSeconds: 5.7, endSeconds: 6.5, facets: { action: "press", part: "button" }, present: true }]);

  it("a sentence with two actions gets a separate, ordered shot for each", () => {
    const plan = buildMomentPlan(baseInput({ tags: TAGS, analyzedClips: CLIPS, ...labelled }));
    assert.equal(plan.sentences[1].intents.length, 2);
    assert.deepEqual(plan.sentences[1].intents.map((i) => i.action), ["pour", "press"]);
    const fill = shotsOf(plan, 1, 0);
    const press = shotsOf(plan, 1, 1);
    assert.ok(fill.length >= 1 && press.length >= 1);
    const order = plan.clips.filter((c) => c.evidence.sentenceIndex === 1).map((c) => c.evidence.intent?.index);
    assert.deepEqual(order, [...order].sort((a, b) => (a as number) - (b as number)), "the fill shots come before the press shots");
  });

  it("the labelled press is chosen, verified, and the shot covers it even though it crosses a window boundary", () => {
    const plan = buildMomentPlan(baseInput({ tags: TAGS, analyzedClips: CLIPS, ...labelled }));
    const press = shotsOf(plan, 1, 1)[0];
    assert.equal(press.evidence.level, "verified");
    assert.match(press.action, /^Verified by a human label/);
    assert.ok([idOf(moments, "v/d.mov", 3), idOf(moments, "v/d.mov", 6)].includes(press.evidence.momentId));
    assert.ok(press.sourceStartSeconds <= 5.7 + 1e-6 && 6.5 <= press.sourceStartSeconds + press.durationSeconds + 1e-6, "covers the labelled seconds");
    assert.ok(press.sourceStartSeconds < 6 && press.sourceStartSeconds + press.durationSeconds > 6, "runs across the window boundary at 6 s");
    assertValidPlan(plan.clips, 14);
  });

  it("without a label, the press is an honest fallback and the fill is still served", () => {
    const plan = buildMomentPlan(baseInput({ tags: TAGS, analyzedClips: CLIPS }));
    const press = shotsOf(plan, 1, 1)[0];
    assert.equal(press.evidence.basis, "fallback");
    assert.match(press.action, /^Fallback product shot: no confirmed footage of button pressed/);
    assert.match(press.action, /cannot be verified without a human label/);
    assert.equal(shotsOf(plan, 1, 0)[0].evidence.basis, "evidence");
    assert.equal(plan.sentences[1].needsHumanLabel, true);
  });
});

describe("mismatch: 'adjust the brew strength' was shown with the wrong part of the product", () => {
  it("a labelled touch on the control panel is chosen and centred", () => {
    const labelled = labelsFor(moments, [{ sourceVideo: "v/a.mov", startSeconds: 3.5, endSeconds: 4.5, facets: { action: "adjust", part: "control panel" }, present: true }]);
    const plan = buildMomentPlan(baseInput({ tags: TAGS, analyzedClips: CLIPS, ...labelled }));
    const adjust = shotsOf(plan, 0, 0)[0];
    assert.equal(adjust.evidence.momentId, idOf(moments, "v/a.mov", 3));
    assert.equal(adjust.evidence.level, "verified");
    assert.ok(adjust.sourceStartSeconds <= 3.5 + 1e-6 && 4.5 <= adjust.sourceStartSeconds + adjust.durationSeconds + 1e-6);
  });

  it("automatically, a description of turning a control beats a generic 'in use' window", () => {
    const clips = [...CLIPS, clip("v/d.mov", 0, "A hand turns the dial on the Zenith Brewer.")];
    const plan = buildMomentPlan(baseInput({ tags: TAGS, analyzedClips: clips }));
    const adjust = shotsOf(plan, 0, 0)[0];
    assert.equal(adjust.evidence.momentId, idOf(moments, "v/d.mov", 0));
    assert.equal(adjust.evidence.level, "possible", "still only a possible match: it is just a description");
    assert.match(adjust.action, /^Possible match, not confirmed \(from the clip description\)/);
  });

  it("the setting is read as a control, with the setting's name as a detail", () => {
    const plan = buildMomentPlan(baseInput({ tags: TAGS }));
    assert.deepEqual(plan.sentences[0].intents.map((i) => [i.action, i.part, i.detail]), [["adjust", "control", "brew strength"]]);
  });
});

describe("unrelated categories and the rules that always hold", () => {
  const scripts: Array<{ name: string; narration: string; labels: unknown[]; actions: string[] }> = [
    { name: "bag", narration: "Open the front flap and slide your phone into the pocket. Tap the shop link below.", actions: ["open", "insert"], labels: [
      { sourceVideo: "v/a.mov", startSeconds: 1, endSeconds: 2.5, facets: { action: "open", part: "front flap" }, present: true },
      { sourceVideo: "v/b.mov", startSeconds: 7, endSeconds: 8.5, facets: { action: "slide", object: "phone", target: "pocket" }, present: true },
    ] },
    { name: "electronics", narration: "Press the power button to wake it, and plug the cable into the port. Order yours today.", actions: ["press", "insert"], labels: [
      { sourceVideo: "v/c.mov", startSeconds: 4, endSeconds: 5, facets: { action: "press", part: "power button" }, present: true },
      { sourceVideo: "v/d.mov", startSeconds: 10, endSeconds: 11.5, facets: { action: "plug", part: "cable", target: "port" }, present: true },
    ] },
    { name: "beauty", narration: "Scoop a little powder with the spoon, then spray it on your wrist. Grab yours today.", actions: ["scoop", "use"], labels: [
      { sourceVideo: "v/a.mov", startSeconds: 7, endSeconds: 8.5, facets: { action: "scoop", object: "powder" }, present: true },
      { sourceVideo: "v/c.mov", startSeconds: 1, endSeconds: 2.5, facets: { action: "spray", target: "wrist" }, present: true },
    ] },
    { name: "pillow", narration: "Unzip the cover and toss it in the wash. Order yours today.", actions: ["open", "insert"], labels: [
      { sourceVideo: "v/b.mov", startSeconds: 4, endSeconds: 5.5, facets: { action: "unzip", part: "cover" }, present: true },
    ] },
  ];
  for (const script of scripts) {
    it(`${script.name}: the intents follow the script and labelled footage is used in order`, () => {
      const labelled = labelsFor(moments, script.labels);
      const plan = buildMomentPlan({ narration: script.narration, productName: "Any Product", audioDuration: 14, moments, limits: LIMITS, ...labelled });
      assert.deepEqual(plan.sentences[0].intents.map((i) => i.action), script.actions);
      assertValidPlan(plan.clips, 14);
      const verified = plan.clips.filter((c) => c.evidence.level === "verified");
      assert.ok(verified.length >= 1, "the labelled footage is used");
      for (const c of verified) assert.match(c.action, /^Verified by a human label/);
      // without labels the same script still produces a valid, honest plan
      const plain = buildMomentPlan({ narration: script.narration, productName: "Any Product", audioDuration: 14, moments, limits: LIMITS });
      assertValidPlan(plain.clips, 14);
      assert.ok(plain.clips.every((c) => c.evidence.level !== "verified"));
      assert.ok(plain.clips.filter((c) => c.evidence.basis === "fallback").every((c) => /^Fallback product shot/.test(c.action)));
    });
  }

  it("labels and descriptions are optional: the plan is the same with empty inputs", () => {
    const a = buildMomentPlan(baseInput({ tags: TAGS }));
    const b = buildMomentPlan(baseInput({ tags: TAGS, labels: [], labelFacts: [], analyzedClips: [] }));
    assert.deepEqual(a, b);
  });

  it("the product's name never matters", () => {
    const a = buildMomentPlan(baseInput({ tags: TAGS, analyzedClips: CLIPS, productName: "Alpha One" }));
    const b = buildMomentPlan(baseInput({ tags: TAGS, analyzedClips: CLIPS, productName: "Zeta Nine Pro" }));
    assert.deepEqual(a.clips.map((c) => [c.sourceVideo, c.sourceStartSeconds]), b.clips.map((c) => [c.sourceVideo, c.sourceStartSeconds]));
  });

  it("a shot never leaves its source video, even for a label at the very end", () => {
    const labelled = labelsFor(moments, [{ sourceVideo: "v/d.mov", startSeconds: 11.4, endSeconds: 12, facets: { action: "press", part: "button" }, present: true }]);
    const plan = buildMomentPlan(baseInput({ tags: TAGS, ...labelled, sourceDurations: { "v/d.mov": 12, "v/a.mov": 12, "v/b.mov": 12, "v/c.mov": 12 } }));
    assertValidPlan(plan.clips, 14);
    const press = shotsOf(plan, 1, 1)[0];
    assert.equal(press.evidence.level, "verified");
    assert.ok(press.sourceStartSeconds + press.durationSeconds <= 12 + 1e-6);
  });

  it("a fallback shot still stays inside its own window and is never called an action", () => {
    const plan = buildMomentPlan(baseInput());
    for (const c of plan.clips.filter((x) => x.evidence.basis !== "evidence")) {
      const m = moments.find((x) => x.id === c.evidence.momentId)!;
      assert.ok(c.sourceStartSeconds >= m.startSeconds - 1e-6 && c.sourceStartSeconds + c.durationSeconds <= m.startSeconds + m.durationSeconds + 1e-6);
      assert.ok(!/Confirmed|Verified|Possible match/.test(c.action));
    }
  });
});

describe("placing a shot", () => {
  const m: MomentRef = { id: 1, sourceVideo: "v/x.mov", startSeconds: 3, durationSeconds: 3, priority: 1, quiet: false, peakSeconds: 4.5 };

  it("covers a labelled stretch and may cross the edge of the window", () => {
    const start = placeShot(m, 2, { start: 5.4, end: 6.4 }, 12, undefined)!;
    assert.ok(start <= 5.4 && start + 2 >= 6.4);
    assert.ok(start < 6 && start + 2 > 6);
  });

  it("is clamped to the source video at both ends", () => {
    assert.equal(placeShot({ ...m, startSeconds: 0 }, 2, { center: 0.2 }, 12, undefined), 0);
    assert.ok((placeShot({ ...m, startSeconds: 9 }, 2, { center: 11.9 }, 12, undefined) as number) + 2 <= 12 + 1e-9);
  });

  it("without a known time it stays inside the window", () => {
    const start = placeShot(m, 2, undefined, 12, undefined)!;
    assert.ok(start >= 3 && start + 2 <= 6 + 1e-9);
  });

  it("keeps clear of footage already used, and gives up when no place is free", () => {
    const start = placeShot(m, 2, { center: 4.5 }, 12, [[3.5, 4.2]])!;
    assert.ok(start >= 4.2 - 0.05 - 1e-9, "starts after the used footage");
    assert.ok(start < 4.5 && start + 2 > 4.5, "and still shows the focus");
    assert.equal(placeShot(m, 2, { center: 4.5 }, 12, [[0, 12]]), undefined);
    assert.equal(placeShot(m, 2, { center: 4.5 }, 12, [[3.5, 5.5]]), undefined, "the focus itself is already used");
  });
});
