import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CONTACT_QUESTION, HELD_QUESTION, VERIFICATION_QUESTIONS, aggregateAnswers, buildQuestions, buildVerificationPrompt, parseVerificationAnswer, verificationFrames, verificationWish } from "./intent-questions.js";
import { extractIntents } from "./visual-intents.js";

const intent = (text: string) => extractIntents(text)[0].intents[0];
const frames = (...pairs: Array<[number, string | null]>) => pairs.map(([seconds, answer]) => ({ seconds, answer }));

describe("the two generic questions", () => {
  it("are fixed, product-free and have stable ids", () => {
    assert.equal(VERIFICATION_QUESTIONS.length, 2);
    for (const q of VERIFICATION_QUESTIONS) {
      assert.match(q.id, /^[0-9a-f]{16}$/);
      assert.ok(!/button|dial|knob|selector|display|indicator|window|lid/i.test(`${q.text} ${q.options.map((o) => o.text).join(" ")}`), "no question about small parts");
    }
    assert.notEqual(CONTACT_QUESTION.id, HELD_QUESTION.id);
    assert.deepEqual(CONTACT_QUESTION.options.map((o) => o.kind), ["touching", "near", "no_hand"]);
    assert.deepEqual(HELD_QUESTION.options.map((o) => o.kind), ["product", "box", "nothing"]);
  });

  it("the prompt is neutral: it never says what the script wants", () => {
    const prompt = buildVerificationPrompt(CONTACT_QUESTION);
    assert.match(prompt, /A\. a hand is touching or holding the product/);
    assert.match(prompt, /Use "unclear"/);
  });
});

describe("answers", () => {
  it("accept a letter, unclear, or tolerate noise; anything else is unusable (never a 'no')", () => {
    assert.equal(parseVerificationAnswer('{"answer":"A"}', CONTACT_QUESTION), "A");
    assert.equal(parseVerificationAnswer('{"answer":" b "}', CONTACT_QUESTION), "B");
    assert.equal(parseVerificationAnswer('Sure! {"answer":"C"} done', CONTACT_QUESTION), "C");
    assert.equal(parseVerificationAnswer('{"answer":"Unclear"}', CONTACT_QUESTION), "unclear");
    for (const bad of ['{"answer":"D"}', '{"answer":3}', "{}", "yes", "", '{"answer":"button"}']) assert.equal(parseVerificationAnswer(bad, CONTACT_QUESTION), null, bad);
  });
});

describe("what several frames amount to", () => {
  it("one frame is only possible", () => {
    const v = aggregateAnswers(CONTACT_QUESTION, frames([1, "A"]));
    assert.deepEqual([v.kind, v.level], ["touching", "possible"]);
  });
  it("two agreeing frames at least 1 s apart are likely, never more", () => {
    const v = aggregateAnswers(CONTACT_QUESTION, frames([1, "A"], [2, "A"], [3, "A"]));
    assert.deepEqual([v.kind, v.level, v.votes], ["touching", "likely", 3]);
  });
  it("frames closer than 1 s are the same moment and count once", () => {
    const v = aggregateAnswers(CONTACT_QUESTION, frames([1, "A"], [1.4, "A"]));
    assert.deepEqual([v.kind, v.level, v.votes], ["touching", "possible", 1]);
  });
  it("conflicting answers or a tie are unknown", () => {
    for (const set of [frames([1, "A"], [2, "C"]), frames([1, "A"], [2, "C"], [3, "A"], [4, "C"])]) {
      const v = aggregateAnswers(CONTACT_QUESTION, set);
      assert.deepEqual([v.kind, v.level], ["unknown", "unknown"]);
    }
  });
  it("a clear majority wins but stays at likely", () => {
    const v = aggregateAnswers(HELD_QUESTION, frames([1, "B"], [2, "B"], [3, "A"]));
    assert.deepEqual([v.kind, v.level], ["box", "likely"]);
  });
  it("unclear and unusable replies say nothing", () => {
    assert.equal(aggregateAnswers(CONTACT_QUESTION, frames([1, "unclear"], [2, null])).level, "unknown");
    assert.equal(aggregateAnswers(CONTACT_QUESTION, []).level, "unknown");
    assert.equal(aggregateAnswers(CONTACT_QUESTION, frames([1, "unclear"], [2, "C"])).level, "possible");
  });
  it("never produces confirmed or verified", () => {
    for (let n = 1; n < 8; n++) {
      const v = aggregateAnswers(CONTACT_QUESTION, frames(...Array.from({ length: n }, (_, i): [number, string] => [i * 2, "A"])));
      assert.ok(["possible", "likely"].includes(v.level));
    }
  });
});

describe("which intents these checks can say something about (any product category)", () => {
  const wishes: Array<[string, unknown]> = [
    ["Hold the bottle in your hand.", { contact: true, held: "product" }],
    ["Grab the backpack and go.", { contact: true, held: "product" }],
    ["Pick up the mug and feel the weight.", { contact: true, held: "product" }],
    ["Unbox it with me.", { contact: true, held: "box" }],
    ["Unwrap the candle.", { contact: true, held: "box" }],
    ["Show the front of the box.", { contact: false, held: "box" }],
  ];
  for (const [text, wish] of wishes) it(`"${text}" -> ${JSON.stringify(wish)}`, () => assert.deepEqual(verificationWish(intent(text)), wish));

  it("small parts and controls are never asked about", () => {
    for (const text of ["Open the lid.", "Adjust the brew strength.", "Press the power button.", "Show the display.", "Pour the water in.", "Tap the cart now."]) {
      const found = extractIntents(text)[0]?.intents[0];
      assert.equal(found ? verificationWish(found) : undefined, undefined, text);
      assert.deepEqual(found ? buildQuestions(found) : [], [], text);
    }
  });

  it("holding needs both questions, showing only what is held", () => {
    assert.deepEqual(buildQuestions(intent("Hold the bottle in your hand.")).map((q) => q.question.kind), ["contact", "held"]);
    assert.deepEqual(buildQuestions(intent("Show the front of the box.")).map((q) => q.question.kind), ["held"]);
  });
});

describe("frames", () => {
  it("are spread inside the window, at least a second apart", () => {
    const list = verificationFrames({ startSeconds: 10, durationSeconds: 3 }, undefined);
    assert.ok(list.length >= 2 && list.every((t) => t >= 10 && t < 13));
    for (let i = 1; i < list.length; i++) assert.ok(list[i] - list[i - 1] >= 1 - 1e-9);
  });
});

describe("the two-word verbs reach the verification (different product categories)", () => {
  const wishOf = (text: string) => { const found = extractIntents(text)[0]?.intents[0]; return found ? verificationWish(found) : undefined; };
  it("look at the packaging -> what is shown is the box; take the product out -> the product is held", () => {
    assert.deepEqual(wishOf("First, look at this gorgeous packaging."), { contact: false, held: "box" });
    assert.deepEqual(wishOf("Look closely at the box."), { contact: false, held: "box" });
    assert.deepEqual(wishOf("Take the headphones out."), { contact: true, held: "product" });
    assert.deepEqual(wishOf("Take it out of the box."), { contact: true, held: "product" });
    assert.deepEqual(wishOf("Take the box out."), { contact: true, held: "box" });
    assert.deepEqual(wishOf("Hold the serum up to the light."), { contact: true, held: "product" });
  });
  it("things that are not about the product in the hand get no check", () => {
    for (const text of ["Take the stress out of your morning.", "Point to the indicator light.", "Look at how the handle folds.", "Check it out in the TikTok Shop!"]) assert.equal(wishOf(text), undefined, text);
  });
});
