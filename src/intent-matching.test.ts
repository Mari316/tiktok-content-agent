import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { actionCompatibility } from "./facet-lexicon.js";
import { FOOTAGE_LABELS_FORMAT, applyFootageLabels, parseFootageLabels } from "./footage-labels.js";
import { buildWindowIndex, factsForWindow, rankWindowsForIntent, scoreIntent, type DescribedClip, type MatchContext } from "./intent-matching.js";
import { emptyFile, makeTag, momentKey, upsertTag, type MomentRef } from "./moment-tags.js";
import { extractIntents, type VisualIntent } from "./visual-intents.js";
import type { CueName } from "./visual-cues.js";

const win = (id: number, source: string, start: number, priority = id): MomentRef => ({ id, sourceVideo: source, startSeconds: start, durationSeconds: 3, priority, quiet: false, peakSeconds: start + 1.5 });
const tagsFor = (entries: Array<[MomentRef, Partial<Record<CueName, boolean>>]>) =>
  entries.reduce((file, [m, answers]) => upsertTag(file, makeTag(m, [{ seconds: m.startSeconds + 1.5, role: "primary", answers }])), emptyFile("m", 1, []));
const intent = (text: string): VisualIntent => extractIntents(text)[0].intents[0];
const described = (m: MomentRef, action: string): DescribedClip => ({ sourceVideo: m.sourceVideo, startSeconds: m.startSeconds, durationSeconds: m.durationSeconds, action });
const labelContext = (labels: unknown[], moments: MomentRef[]): Pick<MatchContext, "labels" | "labelFacts"> => {
  const applied = applyFootageLabels(parseFootageLabels({ format: FOOTAGE_LABELS_FORMAT, labels }).labels, moments);
  return { labels: applied.humanLabels, labelFacts: applied.facts };
};
const scoreOf = (it: VisualIntent, moments: MomentRef[], context: MatchContext) => {
  const index = buildWindowIndex(moments, context);
  return Object.fromEntries(rankWindowsForIntent(it, moments, index, context).map((r) => [r.momentId, r]));
};

describe("facts about a window", () => {
  const w = win(1, "v/a.mov", 0);

  it("come from the Vision panel, from labels and from descriptions, each with its own trust", () => {
    const tags = tagsFor([[w, { liquid_pouring: true, button_pressed: true }]]);
    const { facts } = factsForWindow(w, { tags, clips: [described(w, "A hand is pouring water into the machine.")], ...labelContext([{ sourceVideo: "v/a.mov", startSeconds: 0, endSeconds: 2, facets: { action: "open", part: "lid" }, present: true }], [w]) });
    assert.deepEqual(facts.map((f) => [f.source, f.level, f.facets.action]).sort(), [["cue", "confirmed", "pour"], ["description", "possible", "pour"], ["label", "verified", "open"]].sort());
    // the untrusted button answer is not a fact at all
    assert.ok(!facts.some((f) => f.cue === "button_pressed"));
  });

  it("a described press is never believed, however it is worded", () => {
    const facts = factsForWindow(w, { clips: [described(w, "A hand presses a button on the machine.")] }).facts;
    assert.equal(facts[0].level, "unverified");
    const it = intent("Press the start button.");
    assert.equal(scoreIntent(it, factsForWindow(w, { clips: [described(w, "A hand presses a button on the machine.")] })).score, 0);
  });

  it("descriptions count only for windows that really share footage with the clip", () => {
    const far = win(2, "v/a.mov", 30);
    assert.equal(factsForWindow(far, { clips: [described(w, "A hand is pouring water into the machine.")] }).facts.length, 0);
    const other = win(3, "v/b.mov", 0);
    assert.equal(factsForWindow(other, { clips: [described(w, "A hand is pouring water into the machine.")] }).facts.length, 0);
  });
});

describe("a conflicting destination, part or object lowers the score", () => {
  const a = win(1, "v/a.mov", 0, 3);
  const b = win(2, "v/b.mov", 0, 1); // best T0 priority
  const c = win(3, "v/c.mov", 0, 2);
  const moments = [a, b, c];
  const tags = tagsFor(moments.map((m) => [m, { liquid_pouring: true }] as [MomentRef, Partial<Record<CueName, boolean>>]));
  const clips = [described(a, "A hand is pouring water from a glass pitcher into the Zenith Brewer."), described(b, "The machine is pouring iced tea into a glass.")];

  it("matching destination > unknown destination > conflicting destination, whatever the T0 priority", () => {
    const result = scoreOf(intent("Fill the water reservoir."), moments, { tags, clips, productTerms: new Set(["zenith", "brewer"]) });
    assert.ok(result[1].score > result[3].score && result[3].score > result[2].score, JSON.stringify([result[1].score, result[3].score, result[2].score]));
    assert.equal(result[1].slots.target, "compatible");
    assert.equal(result[3].slots.target, "unknown");
    assert.equal(result[2].slots.target, "conflict");
    assert.equal(result[1].level, "confirmed", "the trust in the pour itself is unchanged");
  });

  it("without any destination information the order is the T0 priority, so the facets are what decide", () => {
    const result = scoreOf(intent("Fill the water reservoir."), moments, { tags });
    assert.equal(result[1].score, result[2].score);
    assert.equal(result[2].score, result[3].score);
  });

  it("an intent without a destination is not penalised for what goes where", () => {
    const result = scoreOf(intent("Pour the water."), moments, { tags, clips });
    assert.equal(result[1].score, result[3].score);
    assert.ok(result[2].score >= result[3].score - 1e-9 || result[2].slots.object === "match");
  });

  it("a different kind of part conflicts: pressing a button is not touching a display", () => {
    const x = win(10, "v/x.mov", 0);
    const y = win(11, "v/y.mov", 0);
    const context: MatchContext = {
      ...labelContext([
        { sourceVideo: "v/x.mov", startSeconds: 0, endSeconds: 2, facets: { action: "press", part: "start button" }, present: true },
        { sourceVideo: "v/y.mov", startSeconds: 0, endSeconds: 2, facets: { action: "press", part: "touch screen display" }, present: true },
      ], [x, y]),
    };
    const result = scoreOf(intent("Press the power button."), [x, y], context);
    assert.equal(result[10].slots.part, "match");
    assert.equal(result[11].slots.part, "conflict");
    assert.ok(result[10].score > result[11].score);
    assert.equal(result[10].level, "verified");
  });

  it("a label wins over a description when they disagree", () => {
    const m = win(20, "v/m.mov", 0);
    const context: MatchContext = {
      tags: tagsFor([[m, { liquid_pouring: true }]]),
      clips: [described(m, "The machine is pouring tea into a glass.")],
      ...labelContext([{ sourceVideo: "v/m.mov", startSeconds: 0, endSeconds: 3, facets: { action: "pour", object: "water", target: "reservoir" }, present: true }], [m]),
    };
    const result = scoreOf(intent("Fill the water reservoir."), [m], context);
    assert.equal(result[20].slots.target, "match");
    assert.equal(result[20].level, "verified");
    assert.equal(result[20].score, 1);
  });
});

describe("a person's 'not there' and exclusions", () => {
  const m = win(1, "v/a.mov", 0);
  const other = win(2, "v/a.mov", 3);
  it("exclude a window only when the label says the same thing as the intent", () => {
    const context = { tags: tagsFor([[m, { liquid_pouring: true }], [other, { liquid_pouring: true }]]), ...labelContext([{ sourceVideo: "v/a.mov", startSeconds: 0, endSeconds: 3, facets: { action: "pour", target: "glass" }, present: false }], [m, other]) };
    assert.equal(scoreOf(intent("Pour the tea into a glass."), [m, other], context)[1].level, "excluded");
    assert.equal(scoreOf(intent("Fill the water reservoir."), [m, other], context)[1].level, "confirmed", "a different destination is not excluded");
    assert.notEqual(scoreOf(intent("Pour the tea into a glass."), [m, other], context)[2].level, "excluded");
  });

  it("a cue-level 'not there' sinks the window for intents that rely on that cue", () => {
    const context = { tags: tagsFor([[m, { liquid_pouring: true }]]), ...labelContext([{ sourceVideo: "v/a.mov", startSeconds: 0, endSeconds: 3, cue: "liquid_pouring", present: false }], [m]) };
    assert.equal(scoreOf(intent("Pour the water."), [m], context)[1].level, "excluded");
  });
});

describe("matching is plain, deterministic and product independent", () => {
  it("any cue that can show an intent counts, the best one most", () => {
    const a = win(1, "v/a.mov", 0);
    const b = win(2, "v/b.mov", 0);
    const tags = tagsFor([[a, { loose_material_or_spoon: true }], [b, { item_placed_in_container: true }]]);
    const result = scoreOf(intent("Add the powder."), [a, b], { tags });
    assert.ok(result[1].score > result[2].score, "loose material shows 'add powder' better than a placed item");
    assert.ok(result[2].score > 0, "but the other cue is still a hint");
  });

  it("is the same for any input order and does not change its input", () => {
    const moments = [win(1, "v/a.mov", 0, 2), win(2, "v/b.mov", 0, 1), win(3, "v/c.mov", 0, 3)];
    const tags = tagsFor(moments.map((m) => [m, { liquid_pouring: true }] as [MomentRef, Partial<Record<CueName, boolean>>]));
    const snapshot = JSON.stringify([moments, tags]);
    const it = intent("Pour the water into the tank.");
    const forward = rankWindowsForIntent(it, moments, buildWindowIndex(moments, { tags }), { tags });
    const reversed = rankWindowsForIntent(it, [...moments].reverse(), buildWindowIndex(moments, { tags }), { tags });
    assert.deepEqual(forward.map((r) => r.momentId), reversed.map((r) => r.momentId));
    assert.equal(JSON.stringify([moments, tags]), snapshot);
    assert.equal(momentKey(moments[0]).includes("|"), true);
  });

  it("works the same for unrelated categories", () => {
    const flap = win(1, "v/bag.mov", 0);
    const power = win(2, "v/gadget.mov", 0);
    const spray = win(3, "v/perfume.mov", 0);
    const context = labelContext([
      { sourceVideo: "v/bag.mov", startSeconds: 0, endSeconds: 2, facets: { action: "open", part: "front flap" }, present: true },
      { sourceVideo: "v/gadget.mov", startSeconds: 0, endSeconds: 2, facets: { action: "press", part: "power button" }, present: true },
      { sourceVideo: "v/perfume.mov", startSeconds: 0, endSeconds: 2, facets: { action: "spray", target: "wrist" }, present: true },
    ], [flap, power, spray]);
    const all = [flap, power, spray];
    assert.equal(scoreOf(intent("Open the flap."), all, context)[1].level, "verified");
    assert.equal(scoreOf(intent("Open the flap."), all, context)[2].score, 0, "pressing is not opening");
    assert.equal(scoreOf(intent("Press the power button."), all, context)[2].score, 1);
    assert.equal(scoreOf(intent("Spray it on your wrist."), all, context)[3].score, 1);
    assert.equal(scoreOf(intent("Spray it on your table."), all, context)[3].slots.target, "conflict");
    assert.equal(actionCompatibility("adjust", "press"), 0.6);
  });
});
