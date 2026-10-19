import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildMomentPlan,
  fallbackScore,
  mergeSupplementalTags,
  sentenceTimings,
  shotStart,
  validateClips,
  validateInsideSources,
  type EditInput,
  type PlannedMomentClip,
} from "./moment-plan.js";
import {
  emptyFile,
  makeTag,
  momentKey,
  upsertTag,
  type FrameAnswers,
  type HumanLabel,
  type MomentRef,
  type MomentTagsFile,
} from "./moment-tags.js";
import type { CueName } from "./visual-cues.js";

const NARRATION = "Pour water slowly. Just add tea or coffee. Then push the button. Tap the cart now.";
const LIMITS = { minDuration: 1, maxDuration: 4 };

// 3 sources x 8 windows of 2.8 s; ids in (source, start) order; priority is a permutation 1..24.
function footage(): MomentRef[] {
  const out: MomentRef[] = [];
  let id = 1;
  for (const source of ["videos/a.mov", "videos/b.mov", "videos/c.mov"]) {
    for (let i = 0; i < 8; i++) {
      out.push({ id, sourceVideo: source, startSeconds: +(i * 2.8).toFixed(3), durationSeconds: 2.8, priority: ((id * 7) % 24) + 1, quiet: id % 5 === 0, peakSeconds: +(i * 2.8 + 1.1).toFixed(3) });
      id++;
    }
  }
  return out;
}
const frame = (seconds: number, answers: Partial<Record<CueName, boolean | null>>, role: "primary" | "confirmation" = "primary"): FrameAnswers => ({ seconds, role, answers });
const tagsOf = (moments: MomentRef[], entries: Array<[number, FrameAnswers[]]>): MomentTagsFile =>
  entries.reduce((file, [id, frames]) => upsertTag(file, makeTag(moments.find((m) => m.id === id)!, frames)), emptyFile("test", 1, []));
const input = (extra: Partial<EditInput> = {}): EditInput => ({
  narration: NARRATION,
  productName: "Anything",
  audioDuration: 20,
  moments: footage(),
  limits: LIMITS,
  ...extra,
});
const midpointSentence = (plan: ReturnType<typeof buildMomentPlan>) => plan.clips.map((clip) => clip.evidence.sentenceIndex);
const shotFor = (plan: ReturnType<typeof buildMomentPlan>, sentence: number) => plan.clips.filter((clip) => clip.evidence.sentenceIndex === sentence);

describe("shape, durations and speed", () => {
  const plan = buildMomentPlan(input());

  it("fills the voice exactly at normal speed, in the renderer's format", () => {
    assert.ok(plan.clips.length >= 6);
    assert.ok(Math.abs(plan.clips.reduce((sum, clip) => sum + clip.outputDurationSeconds, 0) - 20) < 1e-6);
    for (const clip of plan.clips) {
      assert.equal(clip.playbackSpeed, 1);
      assert.equal(clip.durationSeconds, clip.outputDurationSeconds);
      assert.equal(typeof clip.sourceVideo, "string");
      assert.equal(typeof clip.action, "string");
      assert.equal(typeof clip.narration, "string");
      assert.ok(clip.outputDurationSeconds >= 0.9 && clip.outputDurationSeconds <= LIMITS.maxDuration);
    }
  });

  it("every shot lies inside its own moment and moments are used once", () => {
    const byId = new Map(footage().map((m) => [m.id, m]));
    const ids = plan.clips.map((clip) => clip.evidence.momentId);
    assert.equal(new Set(ids).size, ids.length);
    for (const clip of plan.clips) {
      const m = byId.get(clip.evidence.momentId)!;
      assert.equal(clip.sourceVideo, m.sourceVideo);
      assert.ok(clip.sourceStartSeconds >= m.startSeconds - 1e-9);
      assert.ok(clip.sourceStartSeconds + clip.durationSeconds <= m.startSeconds + m.durationSeconds + 1e-9);
    }
  });

  it("shots follow the sentences in order and every sentence is reported", () => {
    const order = midpointSentence(plan);
    assert.deepEqual(order, [...order].sort((a, b) => a - b));
    assert.equal(plan.sentences.length, 4);
    assert.equal(plan.sentences.reduce((sum, s) => sum + s.shots, 0), plan.clips.length);
  });

  it("sentence timing is the word-count estimate of the existing planner", () => {
    const t = sentenceTimings(["a b", "c d e f", "g h"], 8);
    assert.deepEqual(t.map((x) => [x.start, x.end]), [[0, 2], [2, 6], [6, 8]]);
  });

  it("centres a shot on the evidence second and keeps it inside the moment", () => {
    const m: MomentRef = { id: 1, sourceVideo: "v", startSeconds: 5.723, durationSeconds: 2.862, priority: 1, quiet: false };
    assert.equal(shotStart(m, 2.4, 8.085), 6.185);
    assert.equal(shotStart(m, 2.4, 6), 5.723);
    assert.equal(shotStart(m, 1, 7), 6.5);
  });
});

describe("confidence ranking", () => {
  const moments = footage();
  const pourShot = (tags: MomentTagsFile, labels: HumanLabel[] = []) => shotFor(buildMomentPlan(input({ tags, labels })), 0)[0];

  it("uses a confirmed pouring moment even when it has the worst T0 priority", () => {
    const worst = moments.reduce((a, b) => (b.priority > a.priority ? b : a));
    const clip = pourShot(tagsOf(moments, [[worst.id, [frame(worst.peakSeconds!, { liquid_pouring: true })]]]));
    assert.equal(clip.evidence.momentId, worst.id);
    assert.equal(clip.evidence.basis, "evidence");
    assert.equal(clip.evidence.level, "confirmed");
    assert.match(clip.action, /^Confirmed by Vision: liquid pouring/);
    assert.ok(clip.sourceStartSeconds <= worst.peakSeconds! && worst.peakSeconds! <= clip.sourceStartSeconds + clip.durationSeconds);
  });

  it("a human-verified moment beats a confirmed one", () => {
    const a = moments[3];
    const b = moments[10];
    const tags = tagsOf(moments, [[a.id, [frame(a.peakSeconds!, { liquid_pouring: true })]], [b.id, [frame(b.peakSeconds!, { liquid_pouring: true })]]]);
    const clip = pourShot(tags, [{ key: momentKey(b), cue: "liquid_pouring", present: true }]);
    assert.equal(clip.evidence.momentId, b.id);
    assert.equal(clip.evidence.level, "verified");
    assert.match(clip.action, /^Verified by a human label/);
  });

  it("a possible match is described as unconfirmed, and still beats a plain fallback", () => {
    const m = moments[14];
    const clip = shotFor(buildMomentPlan(input({ tags: tagsOf(moments, [[m.id, [frame(m.peakSeconds!, { loose_material_or_spoon: true })]]]) })), 1)[0];
    assert.equal(clip.evidence.momentId, m.id);
    assert.equal(clip.evidence.level, "possible");
    assert.match(clip.action, /^Possible match, not confirmed/);
  });

  it("two independent yes frames are 'likely', never confirmed", () => {
    const m = moments[14];
    const tags = tagsOf(moments, [[m.id, [frame(m.startSeconds + 0.5, { loose_material_or_spoon: true }), frame(m.startSeconds + 1.9, { loose_material_or_spoon: true }, "confirmation")]]]);
    const clip = shotFor(buildMomentPlan(input({ tags })), 1)[0];
    assert.equal(clip.evidence.level, "likely");
    assert.ok(!/Confirmed by Vision/.test(clip.action));
  });

  it("a moment a human excluded is never used for that sentence", () => {
    const m = moments[3];
    const tags = tagsOf(moments, [[m.id, [frame(m.peakSeconds!, { liquid_pouring: true })]]]);
    const clip = pourShot(tags, [{ key: momentKey(m), cue: "liquid_pouring", present: false }]);
    assert.notEqual(clip.evidence.momentId, m.id);
    assert.equal(clip.evidence.basis, "fallback");
  });

  it("answers of 'no' and 'unknown' count for nothing", () => {
    const m = moments[3];
    const tags = tagsOf(moments, [[m.id, [frame(m.peakSeconds!, { liquid_pouring: false })]], [moments[4].id, [frame(moments[4].peakSeconds!, { liquid_pouring: null })]]]);
    assert.equal(pourShot(tags).evidence.basis, "fallback");
  });
});

describe("button presses and fallbacks are never presented as the action", () => {
  const moments = footage();
  const everyButtonYes = tagsOf(moments, moments.map((m) => [m.id, [frame(m.peakSeconds!, { button_pressed: true })]] as [number, FrameAnswers[]]));

  it("an untrusted button 'yes' gives a fallback shot that says so", () => {
    const plan = buildMomentPlan(input({ tags: everyButtonYes }));
    for (const clip of shotFor(plan, 2)) {
      assert.equal(clip.evidence.basis, "fallback");
      assert.equal(clip.evidence.level, undefined);
      assert.match(clip.action, /^Fallback product shot: no confirmed footage of button pressed/);
      assert.match(clip.action, /cannot be verified without a human label/);
    }
    assert.equal(plan.sentences[2].needsHumanLabel, true);
    assert.ok(plan.warnings.some((w) => /Sentence 3/.test(w) && /human label/.test(w)));
  });

  it("only an explicit human label turns it into evidence", () => {
    const target = moments[6];
    const labels: HumanLabel[] = [{ key: momentKey(target), cue: "button_pressed", present: true }];
    const clip = shotFor(buildMomentPlan(input({ tags: everyButtonYes, labels })), 2)[0];
    assert.equal(clip.evidence.momentId, target.id);
    assert.equal(clip.evidence.level, "verified");
  });

  it("without any tags every requirement shot is a fallback and no action text claims an action", () => {
    const plan = buildMomentPlan(input());
    for (const clip of plan.clips) {
      assert.notEqual(clip.evidence.basis, "evidence");
      assert.ok(!/Confirmed|Verified|Likely|Possible match/.test(clip.action), clip.action);
    }
    for (const clip of [...shotFor(plan, 0), ...shotFor(plan, 1), ...shotFor(plan, 2)]) assert.match(clip.action, /^Fallback product shot/);
    for (const clip of shotFor(plan, 3)) assert.match(clip.action, /^Product shot/);
  });
});

describe("fallback selection", () => {
  const moments = footage();

  it("prefers T0 priority, a person using the product, and a good analysed clip nearby", () => {
    const m = moments[0];
    const base = fallbackScore(m, 5, 24, undefined, []);
    assert.ok(fallbackScore(m, 0, 24, undefined, []) > base);
    const inUse = tagsOf(moments, [[m.id, [frame(1, { product_in_use: true })]]]);
    assert.ok(fallbackScore(m, 5, 24, inUse, []) > base);
    const good = [{ sourceVideo: m.sourceVideo, startSeconds: 0, durationSeconds: 3.5, productVisibility: "high", editingValue: "high" }];
    const poor = [{ sourceVideo: m.sourceVideo, startSeconds: 0, durationSeconds: 3.5, productVisibility: "low", editingValue: "low" }];
    assert.ok(fallbackScore(m, 5, 24, undefined, good) > base);
    assert.ok(fallbackScore(m, 5, 24, undefined, poor) < base);
    assert.equal(fallbackScore(m, 5, 24, undefined, [{ ...good[0], sourceVideo: "other.mov" }]), base);
  });

  it("the hook picks the best-looking product shot when nothing is asked of it", () => {
    const plan = buildMomentPlan(input({ narration: "Meet the maker. Tap the cart now.", audioDuration: 8 }));
    const first = plan.clips[0];
    const top = [...moments].sort((a, b) => a.priority - b.priority)[0];
    assert.equal(first.evidence.basis, "generic");
    assert.ok(first.evidence.momentId === top.id || moments.find((m) => m.id === first.evidence.momentId)!.priority <= 6);
  });
});

describe("keeping scarce evidence for the sentence that needs it", () => {
  it("does not spend the only good moment on an earlier sentence", () => {
    const moments = footage();
    const best = [...moments].sort((a, b) => a.priority - b.priority)[0]; // the most attractive fallback shot
    const tags = tagsOf(moments, [[best.id, [frame(best.peakSeconds!, { loose_material_or_spoon: true }), frame(best.startSeconds + 2.3, { loose_material_or_spoon: true }, "confirmation")]]]);
    const plan = buildMomentPlan(input({ tags }));
    const clip = plan.clips.find((c) => c.evidence.momentId === best.id)!;
    assert.equal(clip.evidence.sentenceIndex, 1);
    assert.equal(clip.evidence.level, "likely");
  });
});

describe("supplemental tags (the isolated 8.085 s diagnostic)", () => {
  const moments = footage();
  const a = moments[2]; // plays the part of the moment with the real action
  const b = moments[12]; // plays the part of the false loose-tea moment (a stream of water)
  const baseEntries: Array<[number, FrameAnswers[]]> = [
    [a.id, [frame(a.startSeconds + 0.4, { item_placed_in_container: true })]],
    [b.id, [frame(b.startSeconds + 0.5, { loose_material_or_spoon: true }), frame(b.startSeconds + 1.0, { loose_material_or_spoon: true }, "confirmation")]],
  ];
  const base = () => tagsOf(moments, baseEntries);
  const extra = (): MomentTagsFile => ({ ...emptyFile("test", 1, []), tags: { [momentKey(a)]: makeTag(a, [frame(a.startSeconds + 2.3, { loose_material_or_spoon: true, item_placed_in_container: null }, "confirmation")]) } });

  it("merges in memory, adds the frame to the right moment and leaves the base untouched", () => {
    const original = base();
    const snapshot = JSON.stringify(original);
    const { merged, warnings } = mergeSupplementalTags(original, extra());
    assert.equal(JSON.stringify(original), snapshot);
    assert.deepEqual(warnings, []);
    assert.equal(merged!.tags[momentKey(a)].frames.length, 2);
    assert.equal(merged!.tags[momentKey(b)].frames.length, 2);
  });

  it("ignores a supplement made with another cue panel version", () => {
    const { merged, warnings } = mergeSupplementalTags(base(), { ...extra(), panelVersion: 2 });
    assert.equal(merged!.tags[momentKey(a)].frames.length, 1);
    assert.match(warnings[0], /ignored/);
  });

  it("adds a moment that the base has never seen and works without a base or a supplement", () => {
    const unseen = moments[20];
    const only: MomentTagsFile = { ...emptyFile("test", 1, []), tags: { [momentKey(unseen)]: makeTag(unseen, [frame(unseen.startSeconds + 1, { liquid_pouring: true })]) } };
    assert.ok(mergeSupplementalTags(base(), only).merged!.tags[momentKey(unseen)]);
    assert.equal(mergeSupplementalTags(undefined, only).merged, only);
    assert.equal(mergeSupplementalTags(base(), undefined).merged!.tags[momentKey(a)].frames.length, 1);
  });

  it("the real action moment wins 'add tea' over the water stream and the shot covers the new frame", () => {
    const without = buildMomentPlan(input({ tags: base() }));
    const chosenWithout = shotFor(without, 1).map((c) => c.evidence.momentId);
    assert.ok(chosenWithout.includes(b.id), "without the supplement the false moment is preferred");
    const plan = buildMomentPlan(input({ tags: mergeSupplementalTags(base(), extra()).merged }));
    const clip = shotFor(plan, 1)[0];
    assert.equal(clip.evidence.momentId, a.id);
    assert.equal(clip.evidence.level, "possible");
    assert.equal(clip.evidence.cue, "loose_material_or_spoon");
    const seen = a.startSeconds + 2.3;
    assert.ok(clip.sourceStartSeconds <= seen && seen <= clip.sourceStartSeconds + clip.durationSeconds);
  });
});

describe("repetition and source overlaps", () => {
  it("neighbouring shots avoid the same source when equally good moments exist", () => {
    const plan = buildMomentPlan(input());
    let same = 0;
    plan.clips.forEach((clip, index) => {
      if (index > 0 && clip.sourceVideo === plan.clips[index - 1].sourceVideo) same++;
    });
    assert.ok(same <= Math.floor(plan.clips.length / 3), `${same} consecutive same-source pairs`);
  });

  it("validation rejects overlaps, repeats, wrong speed, wrong length and leaving the moment", () => {
    const moments = footage();
    const good = buildMomentPlan(input()).clips;
    const clone = (): PlannedMomentClip[] => JSON.parse(JSON.stringify(good));
    validateClips(clone(), 20, moments);

    const overlap = clone();
    const m0 = moments.find((m) => m.id === overlap[0].evidence.momentId)!;
    const other = moments.find((m) => m.sourceVideo === m0.sourceVideo && m.id !== m0.id)!;
    overlap[1] = { ...overlap[1], sourceVideo: m0.sourceVideo, sourceStartSeconds: overlap[0].sourceStartSeconds + 0.3, evidence: { ...overlap[1].evidence, momentId: other.id } };
    assert.throws(() => validateClips(overlap, 20, moments), /does not touch|overlap/);

    const twice = clone();
    twice[1] = { ...twice[1], sourceVideo: twice[0].sourceVideo, sourceStartSeconds: twice[0].sourceStartSeconds, evidence: { ...twice[1].evidence, momentId: twice[0].evidence.momentId } };
    assert.throws(() => validateClips(twice, 20, moments), /used twice/);

    const fast = clone();
    fast[0].playbackSpeed = 1.2;
    assert.throws(() => validateClips(fast, 20, moments), /not 1\.0/);

    const long = clone();
    long[0].outputDurationSeconds += 0.5;
    assert.throws(() => validateClips(long, 20, moments), /voice lasts|source length/);

    const outside = clone();
    outside[0].sourceStartSeconds += 5;
    assert.throws(() => validateClips(outside, 20, moments), /does not touch moment/);

    const unknown = clone();
    unknown[0].evidence.momentId = 999;
    assert.throws(() => validateClips(unknown, 20, moments), /unknown moment/);
  });

  it("validates against the real length of the source video", () => {
    const clips = buildMomentPlan(input()).clips;
    const lengths = new Map([["videos/a.mov", 22.4], ["videos/b.mov", 22.4], ["videos/c.mov", 22.4]]);
    validateInsideSources(clips, lengths);
    assert.throws(() => validateInsideSources(clips, new Map([["videos/a.mov", 1], ["videos/b.mov", 1], ["videos/c.mov", 1]])), /outside/);
    assert.throws(() => validateInsideSources(clips, new Map()), /unknown/);
  });
});

describe("deterministic and independent of names and input order", () => {
  const moments = footage();
  const tags = tagsOf(moments, [[4, [frame(5, { liquid_pouring: true })]], [12, [frame(30, { loose_material_or_spoon: true })]]]);

  it("same plan whatever order the moments arrive in", () => {
    assert.deepEqual(buildMomentPlan(input({ tags })), buildMomentPlan(input({ tags, moments: [...moments].reverse() })));
  });

  it("repeated calls match and inputs are not changed", () => {
    const snapshot = JSON.stringify([moments, tags]);
    assert.deepEqual(buildMomentPlan(input({ tags })), buildMomentPlan(input({ tags })));
    assert.equal(JSON.stringify([moments, tags]), snapshot);
  });

  it("the product name does not change the plan", () => {
    assert.deepEqual(buildMomentPlan(input({ tags, productName: "Alpha One" })).clips, buildMomentPlan(input({ tags, productName: "Zeta Nine Pro" })).clips);
  });

  it("fails clearly without sentences or usable moments", () => {
    assert.throws(() => buildMomentPlan(input({ narration: "   " })), /no sentences/);
    assert.throws(() => buildMomentPlan(input({ moments: [] })), /No usable moments/);
    assert.throws(() => buildMomentPlan(input({ moments: moments.map((m) => ({ ...m, usable: false })) })), /No usable moments/);
  });
});


describe("exact sentence times", () => {
  const countOf = (plan: ReturnType<typeof buildMomentPlan>, sentence: number) => plan.clips.filter((clip) => clip.evidence.sentenceIndex === sentence).length;
  // The estimate gives these sentences 3.75, 6.25, 5, 5 s; these exact times are very different.
  const spans = [
    { start: 0, end: 9 },
    { start: 9, end: 12 },
    { start: 12, end: 14 },
    { start: 14, end: 20 },
  ];

  it("assigns shots to the sentences by the exact times and says so", () => {
    const exact = buildMomentPlan(input({ sentenceSpans: spans }));
    const estimate = buildMomentPlan(input());
    assert.equal(exact.timingSource, "voice-timings");
    assert.equal(estimate.timingSource, "word-estimate");
    assert.ok(countOf(exact, 0) > countOf(estimate, 0), "the 9 s first sentence gets more shots than the estimated 3.75 s");
    for (const clip of exact.clips) {
      let cursor = 0;
      for (const other of exact.clips) {
        if (other === clip) break;
        cursor += other.outputDurationSeconds;
      }
      const mid = cursor + clip.outputDurationSeconds / 2;
      const span = spans[clip.evidence.sentenceIndex];
      assert.ok(mid >= span.start - 1e-9 && mid < span.end + 1e-9, "the shot's middle lies inside its sentence");
    }
    assert.deepEqual(exact.sentences.map((s) => [s.start, s.end]), spans.map((s) => [s.start, s.end]));
  });

  it("keeps duration, speed and one use per moment", () => {
    const plan = buildMomentPlan(input({ sentenceSpans: spans }));
    assert.ok(Math.abs(plan.clips.reduce((sum, clip) => sum + clip.outputDurationSeconds, 0) - 20) < 1e-6);
    assert.ok(plan.clips.every((clip) => clip.playbackSpeed === 1));
    assert.equal(new Set(plan.clips.map((clip) => clip.evidence.momentId)).size, plan.clips.length);
  });

  it("falls back to the estimate, with a warning, when the times do not fit", () => {
    const wrongCount = buildMomentPlan(input({ sentenceSpans: spans.slice(0, 3) }));
    const wrongEnd = buildMomentPlan(input({ sentenceSpans: spans.map((s, i) => (i === 3 ? { start: 14, end: 25 } : s)) }));
    const backwards = buildMomentPlan(input({ sentenceSpans: [spans[1], spans[0], spans[2], spans[3]] }));
    for (const plan of [wrongCount, wrongEnd, backwards]) {
      assert.equal(plan.timingSource, "word-estimate");
      assert.ok(plan.warnings.some((w) => /word-count estimate is used/.test(w)));
      assert.deepEqual(plan.clips, buildMomentPlan(input()).clips);
    }
  });

  it("matching is unchanged: only the timing moves shots between sentences", () => {
    const moments = footage();
    const best = moments[5];
    const tags = tagsOf(moments, [[best.id, [frame(best.peakSeconds!, { liquid_pouring: true })]]]);
    const plan = buildMomentPlan(input({ tags, sentenceSpans: spans }));
    assert.equal(plan.clips.find((c) => c.evidence.momentId === best.id)?.evidence.level, "confirmed");
  });
});
