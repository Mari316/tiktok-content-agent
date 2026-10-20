import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FOOTAGE_LABELS_FORMAT, applyFootageLabels, parseFootageLabels } from "./footage-labels.js";
import { buildWindowIndex, rankWindowsForIntent, scoreIntent } from "./intent-matching.js";
import { featureIntents } from "./feature-mentions.js";
import { buildMomentPlan, type EditInput, type PlannedMomentClip } from "./moment-plan.js";
import { momentKey, type MomentRef } from "./moment-tags.js";

const LIMITS = { minDuration: 1, maxDuration: 4 };
const SOURCES = ["v/a.mov", "v/b.mov", "v/c.mov", "v/d.mov"];
const footage = (): MomentRef[] =>
  SOURCES.flatMap((source, s) =>
    [0, 3, 6, 9].map((start, i) => ({ id: s * 4 + i + 1, sourceVideo: source, startSeconds: start, durationSeconds: 3, priority: 1 + s * 4 + i, quiet: false, peakSeconds: start + 1.5 }))
  );
const MOMENTS = footage();
const idOf = (source: string, start: number) => MOMENTS.find((m) => m.sourceVideo === source && m.startSeconds === start)!.id;
type Label = { sourceVideo: string; startSeconds: number; endSeconds: number; facets: Record<string, string>; present?: boolean };
const labelsFor = (labels: Label[]) => {
  const applied = applyFootageLabels(parseFootageLabels({ format: FOOTAGE_LABELS_FORMAT, labels: labels.map((l) => ({ present: true, ...l })) }).labels, MOMENTS);
  return { labels: applied.humanLabels, labelFacts: applied.facts };
};
const NARRATION = "The padded strap feels soft. The zipper pocket is roomy. They are breathable and light. Tap the cart now.";
const SPANS = [{ start: 0, end: 4 }, { start: 4, end: 8 }, { start: 8, end: 12 }, { start: 12, end: 14 }];
const input = (extra: Partial<EditInput> = {}): EditInput => ({ narration: NARRATION, productName: "Trail Pack", audioDuration: 14, moments: MOMENTS, sentenceSpans: SPANS, limits: LIMITS, ...extra });
const LABELS: Label[] = [
  { sourceVideo: "v/b.mov", startSeconds: 3, endSeconds: 6, facets: { part: "shoulder strap", shot: "closeup" } },
  { sourceVideo: "v/c.mov", startSeconds: 6, endSeconds: 9, facets: { part: "zipper pocket", shot: "closeup" } },
  { sourceVideo: "v/a.mov", startSeconds: 9, endSeconds: 12, facets: { object: "packaging", part: "label", state: "printed breathable lightweight durable" } },
];
const shotsOf = (plan: ReturnType<typeof buildMomentPlan>, sentence: number) => plan.clips.filter((c) => c.evidence.sentenceIndex === sentence);
const assertValid = (clips: PlannedMomentClip[], audio: number) => {
  assert.ok(Math.abs(clips.reduce((sum, c) => sum + c.outputDurationSeconds, 0) - audio) < 1e-6, "the shots fill exactly the voice");
  assert.equal(new Set(clips.map((c) => c.evidence.momentId)).size, clips.length, "no window is used twice");
  for (const c of clips) assert.ok(c.sourceStartSeconds >= 0 && c.sourceStartSeconds + c.durationSeconds <= 12 + 1e-6);
};

describe("a part named in a sentence with no action is matched to the footage a person labelled", () => {
  const plan = buildMomentPlan(input(labelsFor(LABELS)));

  it("the strap sentence gets the strap window, verified by the label, and says so honestly", () => {
    const [shot] = shotsOf(plan, 0);
    assert.equal(shot.evidence.momentId, idOf("v/b.mov", 3));
    assert.equal(shot.evidence.basis, "evidence");
    assert.equal(shot.evidence.level, "verified");
    assert.match(shot.action, /Verified by a human label: shows the strap; what the listing claims about it is not verified/);
  });

  it("the pocket sentence gets the pocket window, not the strap window", () => {
    const [shot] = shotsOf(plan, 1);
    assert.equal(shot.evidence.momentId, idOf("v/c.mov", 6));
    assert.equal(shot.evidence.level, "verified");
  });

  it("the shot is centred on the labelled seconds", () => {
    const [shot] = shotsOf(plan, 0);
    assert.ok(shot.sourceStartSeconds >= 3 - 1e-6 && shot.sourceStartSeconds + shot.durationSeconds <= 6 + 1e-6, `${shot.sourceStartSeconds}+${shot.durationSeconds}`);
  });

  it("the report names what each sentence mentions", () => {
    assert.deepEqual(plan.sentences[0].intents.map((i) => [i.feature, i.featureTerm]), [["part", "strap"]]);
    assert.deepEqual(plan.sentences[1].intents.map((i) => [i.feature, i.featureTerm]), [["part", "pocket"]]);
  });

  it("the plan is valid: exact length, no repeated window, timings from the voice", () => {
    assertValid(plan.clips, 14);
    assert.equal(plan.timingSource, "voice-timings");
    assert.equal(plan.repeats.filter((r) => r.kind === "duplicate").length, 0);
  });
});

describe("a property printed on the packaging is matched only through the recorded text, and never above possible", () => {
  const plan = buildMomentPlan(input(labelsFor(LABELS)));
  const sentence = plan.sentences[2];

  it("'breathable' finds the label that records it as printed", () => {
    const claim = sentence.intents.find((i) => i.feature === "claim");
    assert.equal(claim?.featureTerm, "breathable");
    const shot = shotsOf(plan, 2).find((c) => c.evidence.intent?.index === 0 || c.evidence.basis === "evidence");
    assert.equal(shot?.evidence.momentId, idOf("v/a.mov", 9));
  });

  it("the confidence is possible and the note says the text proves nothing", () => {
    const shot = shotsOf(plan, 2).find((c) => c.evidence.basis === "evidence")!;
    assert.equal(shot.evidence.level, "possible");
    assert.match(shot.action, /Printed text only: the packaging says "breathable" \(a marketing claim, NOT verified by the footage\)/);
  });

  it("no shot of a printed claim is ever verified, confirmed or likely", () => {
    for (const clip of plan.clips) if (/Printed text only/.test(clip.action)) assert.equal(clip.evidence.level, "possible");
  });

  it("a word that is not recorded as printed finds nothing ('light' was never printed here)", () => {
    const terms = sentence.intents.map((i) => i.featureTerm);
    assert.ok(!terms.includes("light"));
    assert.deepEqual(plan.sentences[2].intents.filter((i) => i.feature === "claim").map((i) => i.featureTerm), ["breathable"]);
  });

  it("the claim is not matched to a window whose label has no printed text", () => {
    const without = buildMomentPlan(input(labelsFor(LABELS.map((l) => (l.facets.state ? { ...l, facets: { object: "packaging", part: "label" } } : l)))));
    assert.deepEqual(without.sentences[2].intents, []);
  });
});

describe("what must not match", () => {
  it("'ribbed arch support' does not take a 'ribbed cuff' label just because both say ribbed", () => {
    const plan = buildMomentPlan(input({ narration: "The ribbed arch support keeps its shape. Tap the cart now.", sentenceSpans: [{ start: 0, end: 10 }, { start: 10, end: 14 }], ...labelsFor([{ sourceVideo: "v/b.mov", startSeconds: 3, endSeconds: 6, facets: { part: "ribbed cuff", shot: "closeup" } }]) }));
    assert.deepEqual(plan.sentences[0].intents, []);
  });

  it("a 'not there' label for a part excludes that window for the part", () => {
    const labels = labelsFor([...LABELS.slice(0, 1), { sourceVideo: "v/a.mov", startSeconds: 0, endSeconds: 3, facets: { part: "shoulder strap" }, present: false }]);
    const index = buildWindowIndex(MOMENTS, labels);
    const [intent] = featureIntents("The padded strap feels soft.", 0, [{ part: "shoulder strap" }]);
    const ranks = new Map(rankWindowsForIntent(intent, MOMENTS, index, labels).map((r) => [r.momentId, r]));
    assert.equal(ranks.get(idOf("v/a.mov", 0))?.level, "excluded");
    assert.equal(ranks.get(idOf("v/b.mov", 3))?.level, "verified");
  });

  it("cues and descriptions never show a part", () => {
    const [intent] = featureIntents("The padded strap feels soft.", 0, [{ part: "strap" }]);
    const window = buildWindowIndex(MOMENTS, { clips: [{ sourceVideo: "v/a.mov", startSeconds: 0, durationSeconds: 3, action: "A hand holds the strap." }] }).get(momentKey(MOMENTS[0]))!;
    assert.equal(scoreIntent(intent, window).score, 0);
  });

  it("a sentence with an action keeps its action intent and gets no feature intent", () => {
    const plan = buildMomentPlan(input({ narration: "Pour water into the pitcher. The strap is padded. Tap the cart now.", sentenceSpans: [{ start: 0, end: 5 }, { start: 5, end: 10 }, { start: 10, end: 14 }], ...labelsFor(LABELS) }));
    assert.equal(plan.sentences[0].intents[0].action, "pour");
    assert.equal(plan.sentences[0].intents[0].feature, undefined);
    assert.equal(plan.sentences[1].intents[0].featureTerm, "strap");
  });
});

describe("without labels that speak to the sentences, planning is as before", () => {
  it("no labels: no sentence has an intent and every shot is generic or cue-based", () => {
    const plan = buildMomentPlan(input());
    for (const sentence of plan.sentences) assert.deepEqual(sentence.intents, [], `sentence ${sentence.sentenceIndex + 1}`);
    assert.ok(plan.clips.every((c) => c.evidence.intent === undefined));
    assertValid(plan.clips, 14);
  });

  it("labels about other parts leave the sentences without intents", () => {
    const plan = buildMomentPlan(input(labelsFor([{ sourceVideo: "v/d.mov", startSeconds: 0, endSeconds: 3, facets: { part: "buckle", shot: "closeup" } }])));
    for (const sentence of plan.sentences) assert.deepEqual(sentence.intents, []);
  });

  it("a mention with no matching window is dropped, not turned into a fallback with warnings", () => {
    const plan = buildMomentPlan(input({ moments: MOMENTS.filter((m) => m.sourceVideo !== "v/b.mov"), ...labelsFor(LABELS) }));
    assert.deepEqual(plan.sentences[0].intents, []);
    assert.ok(!plan.warnings.some((w) => /Sentence 1.*strap/.test(w)));
  });
});

describe("a sentence needing more shots than it has labelled windows", () => {
  it("the extra shots are plain product shots and the plan stays valid", () => {
    const plan = buildMomentPlan(input({ narration: "The padded strap feels soft and strong and flexible and light. Tap the cart now.", sentenceSpans: [{ start: 0, end: 10 }, { start: 10, end: 14 }], ...labelsFor(LABELS.slice(0, 1)) }));
    const mine = shotsOf(plan, 0);
    assert.ok(mine.length >= 3);
    assert.equal(mine.filter((c) => c.evidence.level === "verified").length, 1, "only the labelled window is described as evidence");
    assert.ok(mine.filter((c) => c.evidence.basis !== "evidence").every((c) => /Product shot: no more labelled footage of the strap/.test(c.action)));
    assertValid(plan.clips, 14);
  });
});

describe("a general shot does not take the window labelled for a part that a later sentence names", () => {
  const narration = "Check out these bags; they're so smooth and comfy! The padded strap feels soft. Tap the cart now.";
  const spans = [{ start: 0, end: 5 }, { start: 5, end: 10 }, { start: 10, end: 14 }];
  const strap = labelsFor([{ sourceVideo: "v/b.mov", startSeconds: 3, endSeconds: 6, facets: { part: "shoulder strap", shot: "closeup" } }]);

  it("the strap window goes to the strap sentence, not to the general opening", () => {
    const plan = buildMomentPlan(input({ narration, sentenceSpans: spans, ...strap }));
    const strapWindow = idOf("v/b.mov", 3);
    assert.ok(shotsOf(plan, 0).every((c) => c.evidence.momentId !== strapWindow), "the opening leaves it alone");
    assert.equal(shotsOf(plan, 1)[0].evidence.momentId, strapWindow);
    assert.equal(shotsOf(plan, 1)[0].evidence.level, "verified");
  });

  it("without a later sentence that names the part, the general opening may use the labelled window as before", () => {
    const plan = buildMomentPlan(input({ narration: "Check out these bags; they're so smooth and comfy! They are great. Tap the cart now.", sentenceSpans: spans, ...strap }));
    assert.ok(shotsOf(plan, 0).some((c) => c.evidence.momentId === idOf("v/b.mov", 3)));
  });
});
