import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CHECK_PROMPT_VERSION, INTENT_CHECKS_FORMAT, addAnswer, describeVerificationPlan, dropChangedSources, emptyChecks, entryKey, isStaleChecks, needsVerification, normalizeChecks, parseChecksFile, selectVerifications, summarizePlan, verdictOf, windowChecks } from "./intent-checks.js";
import type { IntentRank } from "./intent-matching.js";
import { CONTACT_QUESTION, HELD_QUESTION } from "./intent-questions.js";
import { emptyFile, makeTag, momentKey, upsertTag, type MomentRef } from "./moment-tags.js";
import { extractIntents } from "./visual-intents.js";

const moments: MomentRef[] = ["v/a.mov", "v/b.mov", "v/c.mov"].flatMap((source, s) =>
  [0, 3, 6].map((start, i) => ({ id: s * 3 + i + 1, sourceVideo: source, startSeconds: start, durationSeconds: 3, priority: s * 3 + i + 1, quiet: false, peakSeconds: start + 1.5 }))
);
const keyOf = (id: number) => momentKey(moments.find((m) => m.id === id)!);
const rank = (id: number, score: number, level: IntentRank["level"], extra: Partial<IntentRank> = {}): IntentRank => ({ key: keyOf(id), momentId: id, score, level, slots: {}, matchedSlots: 0, supporting: 1, source: "cue", ...extra });
const sentence = (text: string) => extractIntents(text);
const holdIntent = () => sentence("Hold the bottle in your hand.")[0].intents[0];
const buttonIntent = () => sentence("Press the power button.")[0].intents[0];

describe("the cache of answers", () => {
  const q = CONTACT_QUESTION;
  const window = { key: keyOf(2), id: 2 };

  it("keeps answers per window and question, frame by frame, and never changes the old file", () => {
    const empty = emptyChecks("m");
    const snapshot = JSON.stringify(empty);
    const one = addAnswer(empty, window, q, { seconds: 4, answer: "A" });
    const two = addAnswer(one, window, q, { seconds: 5.5, answer: "A" });
    assert.equal(JSON.stringify(empty), snapshot);
    const entry = two.entries[entryKey(window.key, q.id)];
    assert.deepEqual(entry.frames.map((f) => f.seconds), [4, 5.5]);
    assert.equal(entry.momentId, 2);
    assert.equal(addAnswer(two, window, q, { seconds: 4, answer: "C" }).entries[entryKey(window.key, q.id)].frames.find((f) => f.seconds === 4)?.answer, "C");
  });

  it("the same content gives the same bytes whatever order it was added in", () => {
    const a = addAnswer(addAnswer(emptyChecks("m"), { key: keyOf(1) }, q, { seconds: 1, answer: "A" }), { key: keyOf(5) }, q, { seconds: 2, answer: "B" });
    const b = addAnswer(addAnswer(emptyChecks("m"), { key: keyOf(5) }, q, { seconds: 2, answer: "B" }), { key: keyOf(1) }, q, { seconds: 1, answer: "A" });
    assert.equal(JSON.stringify(a), JSON.stringify(b));
    assert.equal(JSON.stringify(normalizeChecks(a)), JSON.stringify(a));
  });

  it("round-trips through the tolerant reader, which drops bad entries instead of failing", () => {
    const file = addAnswer(emptyChecks("m", "tight"), window, q, { seconds: 4, answer: "A" });
    const parsed = parseChecksFile(JSON.parse(JSON.stringify(file)));
    assert.equal(parsed.status, "ok");
    if (parsed.status === "ok") assert.deepEqual(parsed.file, file);
    const raw = JSON.parse(JSON.stringify(file));
    const messy = parseChecksFile({ ...raw, entries: { bad: { windowKey: "x" }, ...raw.entries } });
    assert.equal(messy.status === "ok" ? messy.problems.length : -1, 1);
    for (const bad of [null, 3, { format: "other" }, { format: "intent-checks/1", model: "m", promptVersion: 1 }, { format: INTENT_CHECKS_FORMAT }]) assert.equal(parseChecksFile(bad).status, "invalid");
    raw.entries[Object.keys(raw.entries)[0]].frames[0].answer = 7;
    const again = parseChecksFile(raw);
    assert.equal(again.status === "ok" ? Object.values(again.file.entries)[0].frames[0].answer : "x", null);
  });

  it("answers made with other settings are stale (model, wording, crop)", () => {
    const file = emptyChecks("m", "off");
    assert.equal(isStaleChecks(file, "m", "off", CHECK_PROMPT_VERSION), false);
    assert.equal(isStaleChecks(file, "other", "off"), true);
    assert.equal(isStaleChecks(file, "m", "tight"), true);
    assert.equal(isStaleChecks(file, "m", "off", CHECK_PROMPT_VERSION + 1), true);
  });

  it("a changed source video loses its answers, the others keep theirs", () => {
    let file = addAnswer(emptyChecks("m"), { key: keyOf(1) }, q, { seconds: 1, answer: "A" });
    file = addAnswer(file, { key: keyOf(4) }, q, { seconds: 1, answer: "A" });
    file = { ...file, sources: { "v/a.mov": "1", "v/b.mov": "1" } };
    const result = dropChangedSources(file, { "v/a.mov": "2", "v/b.mov": "1" });
    assert.deepEqual(result.dropped, ["v/a.mov"]);
    assert.deepEqual(Object.values(result.file.entries).map((e) => e.windowKey), [keyOf(4)]);
  });

  it("windowChecks reads verdicts per question and skips unknown ones", () => {
    let file = addAnswer(emptyChecks("m"), { key: keyOf(1) }, CONTACT_QUESTION, { seconds: 1, answer: "A" });
    file = addAnswer(file, { key: keyOf(1) }, CONTACT_QUESTION, { seconds: 2.5, answer: "A" });
    file = addAnswer(file, { key: keyOf(1) }, HELD_QUESTION, { seconds: 1, answer: "A" });
    file = addAnswer(file, { key: keyOf(1) }, HELD_QUESTION, { seconds: 2.5, answer: "B" });
    const checks = windowChecks(file, keyOf(1));
    assert.deepEqual([checks.contact?.kind, checks.contact?.level], ["touching", "likely"]);
    assert.equal(checks.held, undefined);
    assert.deepEqual(windowChecks(undefined, keyOf(1)), {});
    assert.equal(verdictOf(undefined), undefined);
  });
});

describe("what is worth checking", () => {
  it("only intents about holding, showing, picking up or unboxing, and only when evidence is weak", () => {
    assert.equal(needsVerification(buttonIntent(), []), undefined);
    assert.ok(needsVerification(holdIntent(), []));
    assert.ok(needsVerification(holdIntent(), [rank(1, 0.4, "possible")]));
    assert.equal(needsVerification(holdIntent(), [rank(1, 1, "verified")]), undefined);
    assert.equal(needsVerification(holdIntent(), [rank(1, 0.9, "verification" as never, { source: "verification", level: "likely" })]), undefined);
  });
});

describe("the selection", () => {
  const intents = sentence("Hold the bottle in your hand. Press the power button.");
  const ranks = intents.map((s) => s.intents.map(() => [rank(2, 0.4, "possible"), rank(5, 0.3, "possible")]));
  const tags = upsertTag(emptyFile("m", 1, []), makeTag(moments[7], [{ seconds: 22.5, role: "primary", answers: { product_in_use: true } }]));

  it("asks both questions for holding, none for the button, and includes in-use windows", () => {
    const requests = selectVerifications({ intents, ranks, moments, tags, top: 3 });
    assert.deepEqual([...new Set(requests.map((r) => r.question.kind))].sort(), ["contact", "held"]);
    assert.ok(requests.every((r) => r.intents.every((i) => i.sentenceIndex === 0)));
    assert.ok(requests.some((r) => r.momentId === 8), "a window the panel saw in use is a candidate");
    assert.ok(requests.every((r) => r.frames.length >= 2));
  });

  it("counts cached frames and does not ask them again", () => {
    const first = selectVerifications({ intents, ranks, moments, top: 1 });
    let checks = emptyChecks("m");
    for (const r of first) for (const t of r.frames) checks = addAnswer(checks, { key: r.windowKey, id: r.momentId }, r.question, { seconds: t, answer: "A" });
    const again = selectVerifications({ intents, ranks, moments, top: 1, checks });
    const summary = summarizePlan(again);
    assert.equal(summary.callsNeeded, 0);
    assert.equal(summary.estimatedSeconds, 0);
  });

  it("prints a plan that names only the two generic questions", () => {
    const text = describeVerificationPlan(selectVerifications({ intents, ranks, moments, top: 1 }));
    assert.match(text, /hand is touching or holding the product/);
    assert.match(text, /Questions about small parts are never asked/);
  });
});
