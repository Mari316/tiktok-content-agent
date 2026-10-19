// E3-d regression: the two generic Vision checks (hand contact, what is held) across different product categories.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FOOTAGE_LABELS_FORMAT, applyFootageLabels, parseFootageLabels } from "./footage-labels.js";
import { addAnswer, emptyChecks, type IntentChecksFile } from "./intent-checks.js";
import { buildWindowIndex, rankWindowsForIntent, type MatchContext } from "./intent-matching.js";
import { CONTACT_QUESTION, HELD_QUESTION } from "./intent-questions.js";
import { buildMomentPlan } from "./moment-plan.js";
import { momentKey, type MomentRef } from "./moment-tags.js";
import { extractIntents } from "./visual-intents.js";

const win = (id: number, source = "v/a.mov", start = (id - 1) * 3): MomentRef => ({ id, sourceVideo: source, startSeconds: start, durationSeconds: 3, priority: id, quiet: false, peakSeconds: start + 1.5 });
const MOMENTS = [1, 2, 3, 4].map((id) => win(id));
type Answers = { contact?: string[]; held?: string[] };
// answers per window: letters from the menus in the order of frames, spaced 1.5 s apart
const checksFor = (entries: Array<[number, Answers]>): IntentChecksFile =>
  entries.reduce((file, [id, answers]) => {
    const m = MOMENTS.find((x) => x.id === id)!;
    const add = (f: IntentChecksFile, q: typeof CONTACT_QUESTION, list?: string[]) => (list ?? []).reduce((acc, answer, i) => addAnswer(acc, { key: momentKey(m), id }, q, { seconds: m.startSeconds + i * 1.5, answer }), f);
    return add(add(file, CONTACT_QUESTION, answers.contact), HELD_QUESTION, answers.held);
  }, emptyChecks("m"));
const rank = (text: string, checks: IntentChecksFile | undefined, extra: Partial<MatchContext> = {}) => {
  const intent = extractIntents(text)[0].intents[0];
  const context: MatchContext = { checks, ...extra };
  return rankWindowsForIntent(intent, MOMENTS, buildWindowIndex(MOMENTS, context), context);
};
const byId = (ranks: ReturnType<typeof rank>) => Object.fromEntries(ranks.map((r) => [r.momentId, r]));

// holding, showing, unboxing in unrelated product categories
const CATEGORIES: Array<[string, string, string]> = [
  ["perfume", "Hold the perfume bottle in your hand.", "product"],
  ["backpack", "Grab the backpack and go.", "product"],
  ["mug", "Pick up the mug and feel the weight.", "product"],
  ["skincare", "Hold the serum in your hand.", "product"],
  ["headphones", "Unbox the headphones with me.", "box"],
  ["candle", "Unwrap the candle slowly.", "box"],
];

describe("holding, picking up and unboxing use the two generic checks, in any category", () => {
  for (const [category, sentence, held] of CATEGORIES) {
    const kind = held === "product" ? ["A"] : ["B"];
    it(`${category}: "${sentence}"`, () => {
      const ranked = byId(rank(sentence, checksFor([[2, { contact: ["A", "A"], held: held === "product" ? ["A", "A"] : ["B", "B"] }], [3, { contact: ["C", "C"], held: ["C", "C"] }]])));
      assert.ok(ranked[2].score > 0, "a window where the hand holds the right thing gets evidence");
      assert.equal(ranked[2].source, "verification");
      assert.equal(ranked[2].level, "likely");
      assert.ok(ranked[2].score > ranked[3].score);
      assert.ok(ranked[2].score > ranked[1].score);
      void kind;
    });
  }

  it("one frame is only possible", () => {
    const ranked = byId(rank("Hold the bottle in your hand.", checksFor([[2, { contact: ["A"], held: ["A"] }]])));
    assert.equal(ranked[2].level, "possible");
    assert.ok(ranked[2].score > 0);
  });

  it("frames that disagree give no evidence at all", () => {
    const ranked = byId(rank("Hold the bottle in your hand.", checksFor([[2, { contact: ["A", "C"], held: ["A", "C"] }]])));
    assert.equal(ranked[2].score, 0);
  });

  it("likely is stronger than possible, and neither reaches the level of a person's label", () => {
    const labelled = applyFootageLabels(parseFootageLabels({ format: FOOTAGE_LABELS_FORMAT, labels: [{ sourceVideo: "v/a.mov", startSeconds: 0, endSeconds: 2, facets: { action: "use", object: "bottle" }, present: true }] }).labels, MOMENTS);
    const ranked = byId(rank("Hold the bottle in your hand.", checksFor([[2, { contact: ["A", "A"], held: ["A", "A"] }], [3, { contact: ["A"], held: ["A"] }]]), { labels: labelled.humanLabels, labelFacts: labelled.facts }));
    assert.equal(ranked[1].level, "verified");
    assert.ok(ranked[1].score > ranked[2].score && ranked[2].score > ranked[3].score);
    for (const r of Object.values(ranked)) assert.ok(!["confirmed"].includes(r.level) || r.source !== "verification");
  });

  it("a box where the product is wanted (and the reverse) lowers the score", () => {
    const wantProduct = byId(rank("Hold the bottle in your hand.", checksFor([[2, { contact: ["A", "A"], held: ["A", "A"] }], [3, { contact: ["A", "A"], held: ["B", "B"] }]])));
    assert.ok(wantProduct[2].score > wantProduct[3].score);
    const wantBox = byId(rank("Unbox it with me.", checksFor([[2, { contact: ["A", "A"], held: ["B", "B"] }], [3, { contact: ["A", "A"], held: ["A", "A"] }]])));
    assert.ok(wantBox[2].score > wantBox[3].score);
  });

  it("no hand at all (two agreeing frames) is worse than a hand that touches", () => {
    const ranked = byId(rank("Hold the bottle in your hand.", checksFor([[2, { contact: ["A", "A"], held: ["A", "A"] }], [3, { contact: ["C", "C"], held: ["A", "A"] }]])));
    assert.ok(ranked[2].score > ranked[3].score);
  });
});

describe("a sentence that mentions a real part is left to other evidence, but room light is not a part", () => {
  it("a part gets no verification question", () => {
    const ranked = byId(rank("Hold the lid up to the camera.", checksFor([[2, { contact: ["A", "A"], held: ["A", "A"] }]])));
    assert.ok(extractIntents("Hold the lid up to the camera.")[0].intents[0].part);
    assert.equal(ranked[2].score, 0);
  });
  it("'up to the light' is lighting, so the holding is checked", () => {
    const text = "Hold the perfume bottle up to the light.";
    const intent = extractIntents(text)[0].intents[0];
    assert.equal(intent.part, undefined);
    assert.ok(byId(rank(text, checksFor([[2, { contact: ["A", "A"], held: ["A", "A"] }]])))[2].score > 0);
  });
});

describe("small controls are never influenced by these checks", () => {
  const strange = checksFor([[2, { contact: ["A", "A"], held: ["A", "A"] }], [3, { contact: ["A", "A"], held: ["B", "B"] }]]);
  for (const sentence of ["Press the power button.", "Adjust the brew strength.", "Open the lid.", "Show the display.", "Rotate the dial to your setting."]) {
    it(`"${sentence}" scores the same with or without the checks`, () => {
      const without = rank(sentence, undefined);
      const withChecks = rank(sentence, strange);
      assert.deepEqual(withChecks.map((r) => [r.momentId, r.score, r.level, r.source]), without.map((r) => [r.momentId, r.score, r.level, r.source]));
    });
  }
});

describe("the planner", () => {
  const LIMITS = { minDuration: 1, maxDuration: 4 };
  const input = (checks?: IntentChecksFile) => ({
    narration: "Hold the bottle in your hand. Tap the cart now.",
    productName: "Rose Mist",
    audioDuration: 8,
    moments: MOMENTS,
    sentenceSpans: [{ start: 0, end: 5 }, { start: 5, end: 8 }],
    limits: LIMITS,
    checks,
  });

  it("uses the check for the holding sentence, honestly described as not confirmed", () => {
    const plan = buildMomentPlan(input(checksFor([[3, { contact: ["A", "A"], held: ["A", "A"] }]])));
    const first = plan.clips.find((c) => c.evidence.sentenceIndex === 0)!;
    assert.equal(first.evidence.momentId, 3);
    assert.equal(first.evidence.level, "likely");
    assert.match(first.action, /Likely match from a Vision check, not confirmed/);
  });

  it("is unchanged without checks", () => {
    const plain = buildMomentPlan(input());
    const empty = buildMomentPlan(input(emptyChecks("m")));
    assert.deepEqual(empty.clips, plain.clips);
  });
});
