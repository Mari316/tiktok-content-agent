import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  INDEPENDENT_FRAME_GAP,
  LEVEL_WEIGHT,
  MOMENT_LABELS_FORMAT,
  MOMENT_TAGS_FORMAT,
  cueEvidence,
  emptyFile,
  isStale,
  makeTag,
  addedCoverage,
  appendFrame,
  matchRequirement,
  matchRequirements,
  selectSecondFrameTargets,
  MAX_CORROBORATE_PER_REQUIREMENT,
  momentKey,
  normalizeAnswers,
  normalizeFile,
  parseLabelsFile,
  parseTagsFile,
  pendingMoments,
  summarizeMatches,
  upsertTag,
  type FrameAnswers,
  type HumanLabel,
  type MomentRef,
  type MomentTagsFile,
} from "./moment-tags.js";
import { extractRequirements, type VisualRequirement } from "./visual-requirements.js";
import type { CueName } from "./visual-cues.js";
import { confirmationFrameSeconds } from "./moment-vision.js";

const moment = (id: number, start: number, priority: number, quiet = false, source = "videos/a.mov"): MomentRef => ({
  id, sourceVideo: source, startSeconds: start, durationSeconds: 3, priority, quiet, peakSeconds: start + 1,
});
const frame = (seconds: number, answers: Partial<Record<CueName, boolean | null>>, role: "primary" | "confirmation" = "primary"): FrameAnswers => ({
  seconds, role, answers,
});
const fileWith = (entries: Array<[MomentRef, FrameAnswers[]]>): MomentTagsFile =>
  entries.reduce((file, [m, frames]) => upsertTag(file, makeTag(m, frames)), emptyFile("test-model", 1, ["liquid_pouring", "button_pressed"]));

// Requirements of a real script (Iced Tea Maker fixture), so the tests use real shapes.
const fixture = JSON.parse(readFileSync(path.resolve("src", "fixtures", "matching-iceteamaker.json"), "utf8")) as { sentences: string[]; productName: string };
const requirements = extractRequirements(fixture.sentences.join(" "), fixture.productName);
const pick = (fragment: RegExp): VisualRequirement => requirements.find((r) => fragment.test(r.sentence)) as VisualRequirement;
const pouring = pick(/brews up to 3 quarts/);
const addTea = pick(/Just add tea or coffee/);
const button = pick(/push-button/);

describe("confidence levels for one cue", () => {
  const tagWith = (cue: CueName, ...frames: Array<[number, boolean | null]>) =>
    makeTag(moment(1, 0, 1), frames.map(([seconds, answer]) => frame(seconds, { [cue]: answer })));

  it("reliable yes is confirmed", () => {
    const evidence = cueEvidence("liquid_pouring", tagWith("liquid_pouring", [1, true]));
    assert.equal(evidence.level, "confirmed");
    assert.equal(evidence.source, "model");
  });

  it("a no is no evidence, never evidence against", () => {
    for (const cue of ["liquid_pouring", "item_placed_in_container", "button_pressed"] as const) {
      const evidence = cueEvidence(cue, tagWith(cue, [1, false]));
      assert.equal(evidence.level, "none", cue);
      assert.equal(evidence.weight, 0);
    }
  });

  it("a yes still counts when another frame said no (the model also misses things)", () => {
    assert.equal(cueEvidence("liquid_pouring", tagWith("liquid_pouring", [0.5, false], [1.5, true])).level, "confirmed");
  });

  it("an uncertain yes is only possible, even when repeated in the same frame time", () => {
    const cue = "item_placed_in_container";
    assert.equal(cueEvidence(cue, tagWith(cue, [1, true])).level, "possible");
    assert.equal(cueEvidence(cue, tagWith(cue, [1, true], [1.1, true])).level, "possible");
    assert.ok(1.1 - 1 < INDEPENDENT_FRAME_GAP);
  });

  it("frames closer than a second are not independent: two yes answers 0.5 s apart stay possible", () => {
    const cue = "loose_material_or_spoon";
    assert.equal(INDEPENDENT_FRAME_GAP, 1);
    assert.equal(cueEvidence(cue, tagWith(cue, [6.5, true], [7, true])).level, "possible");
    assert.equal(cueEvidence(cue, tagWith(cue, [6.5, true], [7.49, true])).level, "possible");
    assert.equal(cueEvidence(cue, tagWith(cue, [6.5, true], [7.5, true])).level, "likely");
    assert.equal(cueEvidence(cue, tagWith(cue, [6.5, true], [7, true], [7.5, true])).level, "likely");
    assert.equal(cueEvidence(cue, tagWith(cue, [6.5, true], [6.9, true], [7.3, true])).level, "possible");
  });

  it("an uncertain yes in two independent frames is likely, never confirmed", () => {
    const cue = "item_placed_in_container";
    const evidence = cueEvidence(cue, tagWith(cue, [1, true], [2, true]));
    assert.equal(evidence.level, "likely");
    assert.notEqual(evidence.level, "confirmed");
    assert.equal(cueEvidence(cue, tagWith(cue, [1, true], [2, true], [3, true])).level, "likely");
  });

  it("an uncertain yes next to a no stays possible", () => {
    const cue = "item_placed_in_container";
    assert.equal(cueEvidence(cue, tagWith(cue, [1, true], [2, false])).level, "possible");
  });

  it("an untrusted cue answered yes is unverified however often", () => {
    const evidence = cueEvidence("button_pressed", tagWith("button_pressed", [1, true], [2, true], [3, true], [4, true]));
    assert.equal(evidence.level, "unverified");
    assert.equal(evidence.weight, 0);
  });

  it("missing, invalid or unanalyzed answers are unknown, not false", () => {
    assert.equal(cueEvidence("liquid_pouring", undefined).level, "unknown");
    assert.equal(cueEvidence("liquid_pouring", tagWith("liquid_pouring")).level, "unknown");
    assert.equal(cueEvidence("liquid_pouring", tagWith("liquid_pouring", [1, null])).level, "unknown");
    assert.equal(cueEvidence("liquid_pouring", makeTag(moment(1, 0, 1), [frame(1, { button_pressed: true })])).level, "unknown");
    assert.equal(cueEvidence("liquid_pouring", tagWith("liquid_pouring", [1, null], [2, true])).level, "confirmed");
  });

  it("weights rank evidence in the intended order", () => {
    const order = ["verified", "confirmed", "likely", "possible"] as const;
    for (let i = 1; i < order.length; i++) assert.ok(LEVEL_WEIGHT[order[i - 1]] > LEVEL_WEIGHT[order[i]]);
    assert.ok(LEVEL_WEIGHT.possible > LEVEL_WEIGHT.unverified);
    assert.equal(LEVEL_WEIGHT.none, 0);
    assert.equal(LEVEL_WEIGHT.unknown, 0);
    assert.ok(LEVEL_WEIGHT.excluded < 0);
  });
});

describe("explicit human labels", () => {
  const tag = makeTag(moment(1, 0, 1), [frame(1, { button_pressed: true })]);
  const label = (present: boolean, cue: CueName = "button_pressed"): HumanLabel => ({ key: tag.key, cue, present });

  it("are the only way a button press is verified", () => {
    assert.equal(cueEvidence("button_pressed", tag).level, "unverified");
    const verified = cueEvidence("button_pressed", tag, [label(true)]);
    assert.equal(verified.level, "verified");
    assert.equal(verified.source, "human");
    assert.equal(verified.weight, 1);
  });

  it("verify even when the model never saw anything", () => {
    assert.equal(cueEvidence("button_pressed", undefined, [label(true)]).level, "verified");
  });

  it("a human 'not present' overrides a model yes", () => {
    assert.equal(cueEvidence("liquid_pouring", makeTag(moment(1, 0, 1), [frame(1, { liquid_pouring: true })]), [label(false, "liquid_pouring")]).level, "excluded");
  });

  it("the last label wins and other cues are not affected", () => {
    assert.equal(cueEvidence("button_pressed", tag, [label(false), label(true)]).level, "verified");
    assert.equal(cueEvidence("button_pressed", tag, [label(true), label(false)]).level, "excluded");
    assert.equal(cueEvidence("button_pressed", tag, [label(true, "liquid_pouring")]).level, "unverified");
  });

  it("are read from their own file, ignoring malformed entries", () => {
    const parsed = parseLabelsFile({
      format: MOMENT_LABELS_FORMAT,
      labels: [{ key: "k", cue: "button_pressed", present: true, note: "seen" }, { key: "k", cue: "nonsense", present: true }, { cue: "button_pressed" }, null],
    });
    assert.deepEqual(parsed.labels, [{ key: "k", cue: "button_pressed", present: true, note: "seen" }]);
    assert.equal(parsed.problems.length, 3);
    assert.equal(parseLabelsFile({ format: "other" }).labels.length, 0);
    assert.equal(parseLabelsFile(undefined).labels.length, 0);
  });
});

describe("versioned file and incremental caching", () => {
  const a = moment(1, 0, 3);
  const b = moment(2, 3, 1);
  const c = moment(3, 6, 2, true);

  it("round-trips through the tolerant reader without changing", () => {
    const file = fileWith([[a, [frame(1, { liquid_pouring: true })]], [b, [frame(4, { liquid_pouring: false })]]]);
    const parsed = parseTagsFile(JSON.parse(JSON.stringify(file)));
    assert.equal(parsed.status, "ok");
    if (parsed.status === "ok") {
      assert.deepEqual(parsed.file, file);
      assert.deepEqual(parsed.problems, []);
    }
    assert.equal(file.format, MOMENT_TAGS_FORMAT);
  });

  it("rejects other formats and drops bad entries instead of failing", () => {
    assert.equal(parseTagsFile({ format: "x", panelVersion: 1 }).status, "invalid");
    assert.equal(parseTagsFile(null).status, "invalid");
    assert.equal(parseTagsFile({ format: MOMENT_TAGS_FORMAT }).status, "invalid");
    const parsed = parseTagsFile({
      format: MOMENT_TAGS_FORMAT,
      panelVersion: 1,
      model: "m",
      cues: ["liquid_pouring", "bogus"],
      tags: {
        good: { sourceVideo: "v", startSeconds: 0, durationSeconds: 3, frames: [{ seconds: 1, answers: { liquid_pouring: "yes", bogus: true, button_pressed: false } }, { answers: {} }] },
        bad: { sourceVideo: "v" },
      },
    });
    assert.equal(parsed.status, "ok");
    if (parsed.status === "ok") {
      assert.deepEqual(parsed.file.cues, ["liquid_pouring"]);
      const tag = parsed.file.tags["v|0|3"];
      assert.deepEqual(tag.frames, [{ seconds: 1, role: "primary", answers: { liquid_pouring: null, button_pressed: false } }]);
      assert.equal(parsed.problems.length, 3);
    }
  });

  it("an invalid answer becomes unknown (null), never false", () => {
    assert.deepEqual(normalizeAnswers({ liquid_pouring: "true", button_pressed: 1, product_in_use: true }), {
      liquid_pouring: null,
      button_pressed: null,
      product_in_use: true,
    });
    assert.deepEqual(normalizeAnswers(undefined), {});
  });

  it("adds or replaces one moment at a time and never mutates the old file", () => {
    const first = fileWith([[a, [frame(1, { liquid_pouring: true })]]]);
    const snapshot = JSON.stringify(first);
    const second = upsertTag(first, makeTag(b, [frame(4, { liquid_pouring: false })]));
    assert.equal(JSON.stringify(first), snapshot);
    assert.equal(Object.keys(second.tags).length, 2);
    const replaced = upsertTag(second, makeTag(a, [frame(1, { liquid_pouring: false })]));
    assert.equal(replaced.tags[momentKey(a)].frames[0].answers.liquid_pouring, false);
    assert.equal(Object.keys(replaced.tags).length, 2);
  });

  it("writes the same bytes whatever order the moments were added in", () => {
    const one = fileWith([[a, [frame(1, { liquid_pouring: true })]], [b, [frame(4, { liquid_pouring: false })]], [c, [frame(7, {})]]]);
    const two = fileWith([[c, [frame(7, {})]], [b, [frame(4, { liquid_pouring: false })]], [a, [frame(1, { liquid_pouring: true })]]]);
    assert.equal(JSON.stringify(one), JSON.stringify(two));
    assert.equal(JSON.stringify(normalizeFile(one)), JSON.stringify(one));
  });

  it("tags are found by source and time, so renumbered moment ids do not matter", () => {
    const file = fileWith([[a, [frame(1, { liquid_pouring: true })]]]);
    const renumbered = { ...a, id: 99, priority: 7 };
    assert.equal(file.tags[momentKey(renumbered)].momentId, 1);
    assert.equal(matchRequirement(pouring, [renumbered], file).ranked[0].level, "confirmed");
  });

  it("pending moments: everything without an answer, in priority order, nothing dropped for low motion", () => {
    const file = fileWith([[b, [frame(4, { liquid_pouring: true, button_pressed: false })]]]);
    const pending = pendingMoments([a, b, c], file, { panelVersion: 1, cues: ["liquid_pouring", "button_pressed"] });
    assert.deepEqual(pending.map((m) => m.id), [3, 1]);
    assert.ok(pending.some((m) => m.quiet));
  });

  it("a stale panel version voids the cache; unknown answers are retried unless told otherwise", () => {
    const file = fileWith([[a, [frame(1, { liquid_pouring: null, button_pressed: false })]]]);
    assert.equal(isStale(file, 2), true);
    assert.equal(pendingMoments([a], file, { panelVersion: 2, cues: ["liquid_pouring"] }).length, 1);
    assert.equal(pendingMoments([a], file, { panelVersion: 1, cues: ["liquid_pouring"] }).length, 1);
    assert.equal(pendingMoments([a], file, { panelVersion: 1, cues: ["liquid_pouring"], retryUnknown: false }).length, 0);
    assert.equal(pendingMoments([a], file, { panelVersion: 1, cues: ["button_pressed"] }).length, 0);
    assert.equal(pendingMoments([a, b], undefined, { panelVersion: 1, cues: ["liquid_pouring"] }).length, 2);
  });
});

describe("ranking moments for a requirement", () => {
  const moments = [moment(1, 0, 5), moment(2, 3, 2), moment(3, 6, 4, true), moment(4, 9, 1)];

  it("puts confirmed evidence first and keeps every moment, quiet ones included", () => {
    const file = fileWith([
      [moments[0], [frame(1, { liquid_pouring: false })]],
      [moments[1], [frame(4, { liquid_pouring: false })]],
      [moments[2], [frame(7, { liquid_pouring: true })]],
      [moments[3], [frame(10, { liquid_pouring: false })]],
    ]);
    const match = matchRequirement(pouring, moments, file);
    assert.equal(match.status, "confirmed");
    assert.equal(match.ranked.length, 4);
    assert.equal(match.ranked[0].id, 3);
    assert.equal(match.ranked[0].quiet, true);
    assert.equal(match.best?.id, 3);
    assert.deepEqual(match.ranked.slice(1).map((r) => r.id), [4, 2, 1]);
  });

  it("keeps original ids, source times and peaks", () => {
    const match = matchRequirement(pouring, moments, fileWith([[moments[1], [frame(4, { liquid_pouring: true })]]]));
    const top = match.ranked[0];
    assert.deepEqual([top.id, top.sourceVideo, top.startSeconds, top.durationSeconds, top.peakSeconds, top.priority], [2, "videos/a.mov", 3, 3, 4, 2]);
  });

  it("without evidence the T0 priority order decides", () => {
    const match = matchRequirement(pouring, moments, undefined);
    assert.deepEqual(match.ranked.map((r) => r.id), [4, 2, 3, 1]);
    assert.equal(match.best, undefined);
  });

  it("not found only when every moment was analyzed; otherwise unknown", () => {
    const allNo = fileWith(moments.map((m) => [m, [frame(m.startSeconds + 1, { liquid_pouring: false })]] as [MomentRef, FrameAnswers[]]));
    assert.equal(matchRequirement(pouring, moments, allNo).status, "not_found");
    const partial = fileWith([[moments[0], [frame(1, { liquid_pouring: false })]]]);
    const match = matchRequirement(pouring, moments, partial);
    assert.equal(match.status, "unknown");
    assert.equal(match.analyzedMoments, 1);
    assert.equal(match.totalMoments, 4);
    assert.equal(matchRequirement(pouring, moments, undefined).status, "unknown");
  });

  it("supporting alternatives count for less than the primary cue", () => {
    const file = fileWith([
      [moments[0], [frame(1, { item_placed_in_container: true }), frame(2, { item_placed_in_container: true })]],
      [moments[1], [frame(4, { loose_material_or_spoon: true }), frame(5, { loose_material_or_spoon: true })]],
    ]);
    const match = matchRequirement(addTea, moments, file);
    assert.equal(match.status, "likely");
    assert.equal(match.ranked[0].id, 2);
    assert.equal(match.ranked[0].cue, "loose_material_or_spoon");
    assert.equal(match.ranked[1].id, 1);
    assert.equal(match.ranked[1].level, "likely");
    assert.ok(match.ranked[0].score > match.ranked[1].score);
  });

  it("a single loose-material yes is only possible, never confirmed", () => {
    const tag = makeTag(moments[1], [frame(4, { loose_material_or_spoon: true })]);
    assert.equal(cueEvidence("loose_material_or_spoon", tag).level, "possible");
    const match = matchRequirement(addTea, moments, fileWith([[moments[1], [frame(4, { loose_material_or_spoon: true })]]]));
    assert.equal(match.status, "possible");
    assert.notEqual(match.ranked[0].level, "confirmed");
  });

  it("a sentence that needs no literal shot is not matched at all", () => {
    for (const requirement of requirements.filter((r) => !r.needsLiteralShot)) {
      const match = matchRequirement(requirement, moments, undefined);
      assert.equal(match.status, "not_needed");
      assert.deepEqual(match.ranked, []);
    }
  });
});

describe("button presses are never verified automatically", () => {
  const moments = [moment(1, 0, 3), moment(2, 3, 1), moment(3, 6, 2)];
  const everythingYes = fileWith(moments.map((m) => [m, [frame(m.startSeconds + 1, { button_pressed: true }), frame(m.startSeconds + 2, { button_pressed: true })]] as [MomentRef, FrameAnswers[]]));

  it("stay unverified, rank by T0 priority, and ask for a human label", () => {
    const match = matchRequirement(button, moments, everythingYes);
    assert.equal(match.status, "unverified");
    assert.equal(match.needsHumanLabel, true);
    assert.equal(match.best, undefined);
    assert.deepEqual(match.ranked.map((r) => r.id), [2, 3, 1]);
    assert.ok(match.ranked.every((r) => r.level === "unverified"));
  });

  it("a human label verifies one moment and moves it to the top; an exclusion sinks one", () => {
    const labels: HumanLabel[] = [
      { key: momentKey(moments[0]), cue: "button_pressed", present: true },
      { key: momentKey(moments[1]), cue: "button_pressed", present: false },
    ];
    const match = matchRequirement(button, moments, everythingYes, labels);
    assert.equal(match.status, "verified");
    assert.equal(match.needsHumanLabel, false);
    assert.equal(match.ranked[0].id, 1);
    assert.equal(match.ranked[0].level, "verified");
    assert.equal(match.ranked[match.ranked.length - 1].id, 2);
    assert.equal(match.ranked[match.ranked.length - 1].level, "excluded");
  });

  it("the status of a requirement never exceeds what its cues allow", () => {
    const match = matchRequirement(button, moments, everythingYes);
    assert.ok(["unverified", "not_found", "unknown"].includes(match.status));
    assert.equal(button.ceiling, "unverified");
  });
});

describe("incomplete analysis and summary", () => {
  const moments = [moment(1, 0, 3), moment(2, 3, 1), moment(3, 6, 2, true), moment(4, 9, 4)];
  const file = fileWith([[moments[1], [frame(4, { liquid_pouring: true, button_pressed: true })]]]);
  const matches = matchRequirements(requirements, moments, file);

  it("counts what is analyzed and what is still open", () => {
    const summary = summarizeMatches(matches, moments, file);
    assert.equal(summary.analyzedMoments, 1);
    assert.equal(summary.totalMoments, 4);
    assert.equal(summary.requirements, requirements.length);
    assert.equal(summary.byStatus.confirmed, 1);
    assert.equal(summary.byStatus.unverified, 1);
    assert.deepEqual(summary.needingHumanLabel, [button.sentenceIndex]);
    assert.ok(summary.unknown.includes(addTea.sentenceIndex));
    assert.equal(summary.byStatus.not_needed, requirements.filter((r) => !r.needsLiteralShot).length);
  });

  it("works with no analysis at all", () => {
    const summary = summarizeMatches(matchRequirements(requirements, moments, undefined), moments, undefined);
    assert.equal(summary.analyzedMoments, 0);
    assert.equal(summary.byStatus.confirmed, 0);
    assert.ok(summary.unknown.length >= 3);
  });
});

describe("deterministic and independent of product names", () => {
  const moments = [moment(1, 0, 3), moment(2, 3, 1, true), moment(3, 6, 2), moment(4, 9, 4)];
  const file = fileWith([
    [moments[0], [frame(1, { liquid_pouring: true })]],
    [moments[1], [frame(4, { liquid_pouring: true })]],
    [moments[2], [frame(7, { liquid_pouring: false })]],
  ]);

  it("gives the same ranking whatever order the moments arrive in", () => {
    const forward = matchRequirement(pouring, moments, file);
    const reversed = matchRequirement(pouring, [...moments].reverse(), file);
    assert.deepEqual(forward, reversed);
  });

  it("requirements from different product names rank identically", () => {
    const text = "Pour it slowly. Press the button.";
    const alpha = matchRequirements(extractRequirements(text, "Alpha One"), moments, file);
    const zeta = matchRequirements(extractRequirements(text, "Zeta Nine Pro"), moments, file);
    assert.deepEqual(alpha, zeta);
  });

  it("repeated calls give identical results", () => {
    assert.deepEqual(matchRequirements(requirements, moments, file), matchRequirements(requirements, moments, file));
  });

  it("does not change its inputs", () => {
    const before = JSON.stringify([moments, file, requirements]);
    matchRequirements(requirements, moments, file, [{ key: momentKey(moments[0]), cue: "button_pressed", present: true }]);
    assert.equal(JSON.stringify([moments, file, requirements]), before);
  });
});


describe("adding a second frame", () => {
  const m = moment(1, 0, 1);
  const base = () => fileWith([[m, [frame(1, { item_placed_in_container: true, liquid_pouring: null })]]]);

  it("keeps the first frame exactly and does not change the old file", () => {
    const file = base();
    const snapshot = JSON.stringify(file);
    const next = appendFrame(file, momentKey(m), frame(2.2, { item_placed_in_container: true }, "confirmation"));
    assert.equal(JSON.stringify(file), snapshot);
    const frames = next.tags[momentKey(m)].frames;
    assert.deepEqual(frames[0], file.tags[momentKey(m)].frames[0]);
    assert.deepEqual(frames.map((f) => [f.seconds, f.role]), [[1, "primary"], [2.2, "confirmation"]]);
  });

  it("frames are kept in time order whatever order they arrive in", () => {
    const next = appendFrame(base(), momentKey(m), frame(0.3, { item_placed_in_container: false }, "confirmation"));
    assert.deepEqual(next.tags[momentKey(m)].frames.map((f) => f.seconds), [0.3, 1]);
  });

  it("a frame at the same second merges its answers instead of duplicating", () => {
    const next = appendFrame(base(), momentKey(m), frame(1, { loose_material_or_spoon: true }, "confirmation"));
    const frames = next.tags[momentKey(m)].frames;
    assert.equal(frames.length, 1);
    assert.deepEqual(frames[0].answers, { item_placed_in_container: true, liquid_pouring: null, loose_material_or_spoon: true });
    assert.equal(frames[0].role, "primary");
  });

  it("a moment without a first frame is left alone", () => {
    const file = base();
    assert.equal(appendFrame(file, "nope|0|3", frame(1, {}, "confirmation")), file);
  });

  it("two independent yes frames make an uncertain cue likely, never confirmed, however many follow", () => {
    let file = base();
    file = appendFrame(file, momentKey(m), frame(2.2, { item_placed_in_container: true }, "confirmation"));
    assert.equal(cueEvidence("item_placed_in_container", file.tags[momentKey(m)]).level, "likely");
    file = appendFrame(file, momentKey(m), frame(2.7, { item_placed_in_container: true }, "confirmation"));
    assert.equal(cueEvidence("item_placed_in_container", file.tags[momentKey(m)]).level, "likely");
  });

  it("extra frames never verify a button press", () => {
    let file = fileWith([[m, [frame(1, { button_pressed: true })]]]);
    for (const seconds of [1.6, 2.2, 2.8]) file = appendFrame(file, momentKey(m), frame(seconds, { button_pressed: true }, "confirmation"));
    assert.equal(cueEvidence("button_pressed", file.tags[momentKey(m)]).level, "unverified");
  });

  it("a frame that asked for fewer cues leaves the rest unknown, not false", () => {
    const file = appendFrame(base(), momentKey(m), frame(2.2, { item_placed_in_container: false }, "confirmation"));
    assert.equal(cueEvidence("liquid_pouring", file.tags[momentKey(m)]).level, "unknown");
    assert.equal(cueEvidence("item_placed_in_container", file.tags[momentKey(m)]).level, "possible");
  });

  it("measures how much unseen time a frame would show", () => {
    assert.equal(addedCoverage(m, [1], 1), 0);
    assert.equal(addedCoverage(m, [1], 2.5), 1);
    assert.equal(addedCoverage(m, [1], 1.5), 0.5);
    assert.equal(addedCoverage(m, [0.1], 2.9), 0.6); // both frames sit at the edges, where less than a second is visible
  });
});

describe("choosing second frames", () => {
  const many = (count: number) => Array.from({ length: count }, (_, i) => moment(i + 1, i * 3, i + 1, i % 3 === 2));
  const pick = { pickSecond: confirmationFrameSeconds };
  const none = (list: MomentRef[], answers: Partial<Record<CueName, boolean | null>> = { liquid_pouring: false }) =>
    list.map((m) => [m, [frame(m.startSeconds + 1, answers)]] as [MomentRef, FrameAnswers[]]);
  const withYes = (list: MomentRef[], yesIds: number[], cue: CueName = "item_placed_in_container") =>
    list.map((m) => [m, [frame(m.startSeconds + 1, { [cue]: yesIds.includes(m.id), liquid_pouring: true })]] as [MomentRef, FrameAnswers[]]);
  const pickTargets = (list: MomentRef[], file: MomentTagsFile, limit: number, labels: HumanLabel[] = [], reqs = requirements) =>
    selectSecondFrameTargets(reqs, list, file, labels, { limit, ...pick });

  it("serves the unmet 'add tea' sentence with a corroborating frame first-frame yes, and exploring ones", () => {
    const list = many(10);
    const targets = pickTargets(list, fileWith(withYes(list, [4])), 6);
    const corroborate = targets.filter((t) => t.reason === "corroborate");
    assert.deepEqual(corroborate.map((t) => t.momentId), [4]);
    assert.ok(targets.some((t) => t.reason === "explore"));
    assert.ok(targets.every((t) => t.sentenceIndexes.includes(addTea.sentenceIndex)));
    const four = targets.find((t) => t.momentId === 4)!;
    assert.ok(Math.abs(four.seconds - 10) >= INDEPENDENT_FRAME_GAP);
    assert.ok(four.seconds >= list[3].startSeconds && four.seconds < list[3].startSeconds + 3);
  });

  it("selects the moment of an action the first frame missed, from time and priority alone", () => {
    const list = many(10);
    // The best-priority moment saw nothing for the cue, as the scoop frame did in the real data.
    const file = fileWith(none(list));
    const targets = pickTargets(list, file, 3);
    assert.ok(targets.some((t) => t.momentId === 1), "the highest T0 priority moment is searched");
    assert.ok(targets.every((t) => t.reason === "explore"));
  });

  it("never asks about a button press, and does not serve a button-only sentence", () => {
    const list = many(6);
    const file = fileWith(withYes(list, [2]));
    for (const target of pickTargets(list, file, 8)) assert.ok(!target.cues.includes("button_pressed"));
    const buttonOnly = requirements.filter((r) => r.sentenceIndex === button.sentenceIndex);
    assert.deepEqual(pickTargets(list, fileWith(list.map((m) => [m, [frame(m.startSeconds + 1, { button_pressed: true })]] as [MomentRef, FrameAnswers[]])), 8, [], buttonOnly), []);
  });

  it("does nothing for met requirements, without a file, with no budget, or before the first pass", () => {
    const list = many(5);
    const met = fileWith(list.map((m) => [m, [frame(m.startSeconds + 1, { liquid_pouring: true, loose_material_or_spoon: true })]] as [MomentRef, FrameAnswers[]]));
    // 'brews' is confirmed; 'add tea' is only possible, so only it can be served
    assert.ok(pickTargets(list, met, 5).every((t) => t.sentenceIndexes.every((i) => i === addTea.sentenceIndex)));
    const reqPouring = requirements.filter((r) => r.sentenceIndex === pouring.sentenceIndex);
    assert.deepEqual(pickTargets(list, met, 5, [], reqPouring), []);
    assert.deepEqual(selectSecondFrameTargets(requirements, list, undefined, [], { limit: 5, ...pick }), []);
    assert.deepEqual(pickTargets(list, met, 0), []);
    assert.deepEqual(pickTargets(list, emptyFile("m", 1, []), 5), []);
  });

  it("false positives cannot use the whole budget", () => {
    const list = many(12);
    const file = fileWith(withYes(list, [1, 2, 3, 4, 5, 6]));
    const targets = pickTargets(list, file, 6);
    const corroborating = targets.filter((t) => t.reason === "corroborate").length;
    assert.ok(corroborating <= MAX_CORROBORATE_PER_REQUIREMENT);
    assert.ok(corroborating <= Math.ceil(6 / 2));
    assert.ok(targets.filter((t) => t.reason === "explore").length >= 4);
    assert.equal(pickTargets(list, file, 2).filter((t) => t.reason === "corroborate").length <= 1, true);
  });

  it("leaves alone moments a human labelled, that already have a second frame, or are already likely", () => {
    const list = many(6);
    let file = fileWith(withYes(list, [1, 2, 3]));
    file = appendFrame(file, momentKey(list[0]), frame(list[0].startSeconds + 2.2, { item_placed_in_container: false }, "confirmation"));
    file = appendFrame(file, momentKey(list[1]), frame(list[1].startSeconds + 0.2, { item_placed_in_container: true }, "confirmation"));
    const labels: HumanLabel[] = [{ key: momentKey(list[2]), cue: "item_placed_in_container", present: false }];
    const picked = pickTargets(list, file, 10, labels).map((t) => t.momentId);
    assert.ok(!picked.includes(1) && !picked.includes(2) && !picked.includes(3));
  });

  it("skips a window where the new frame would show almost nothing new", () => {
    const list = [moment(1, 0, 1)];
    const file = fileWith(none(list));
    const tiny = selectSecondFrameTargets(requirements, list, file, [], { limit: 3, pickSecond: (_, first) => first + 0.3 });
    assert.deepEqual(tiny, []);
    assert.equal(selectSecondFrameTargets(requirements, list, file, [], { limit: 3, pickSecond: () => null }).length, 0);
  });

  it("sentences take turns and a moment wanted by two is analysed once with both sets of cues", () => {
    const list = many(8);
    const sentences = "Just add tea or coffee. Then lift the lid.";
    const reqs = extractRequirements(sentences, "Anything");
    const file = fileWith(none(list, { liquid_pouring: false }));
    const targets = selectSecondFrameTargets(reqs, list, file, [], { limit: 4, ...pick });
    assert.equal(new Set(targets.map((t) => t.momentId)).size, targets.length);
    const served = new Set(targets.flatMap((t) => t.sentenceIndexes));
    assert.ok(served.has(0) && served.has(1));
    const both = targets.find((t) => t.sentenceIndexes.length === 2);
    if (both) assert.ok(both.cues.includes("lid_or_cover_handled") && both.cues.includes("loose_material_or_spoon"));
  });

  it("is independent of product names, ids and absolute times", () => {
    const list = many(9);
    const shifted = list.map((m) => ({ ...m, id: m.id + 500, sourceVideo: "other/clip.mov", startSeconds: m.startSeconds + 100 }));
    const a = pickTargets(list, fileWith(withYes(list, [3])), 6, [], extractRequirements("Just add tea or coffee.", "Alpha"));
    const b = pickTargets(shifted, fileWith(withYes(shifted, [503])), 6, [], extractRequirements("Just add tea or coffee.", "Omega Seven"));
    const offset = (t: (typeof a)[number], list: MomentRef[]) => +(t.seconds - list.find((m) => m.id === t.momentId)!.startSeconds).toFixed(3);
    assert.deepEqual(a.map((t) => [t.reason, t.momentId, offset(t, list)]), b.map((t) => [t.reason, t.momentId - 500, offset(t, shifted)]));
  });

  it("is deterministic and does not change its inputs", () => {
    const list = many(9);
    const file = fileWith(withYes(list, [2, 5]));
    const snapshot = JSON.stringify([list, file, requirements]);
    assert.deepEqual(pickTargets(list, file, 6), pickTargets([...list].reverse(), file, 6));
    assert.equal(JSON.stringify([list, file, requirements]), snapshot);
  });
});
