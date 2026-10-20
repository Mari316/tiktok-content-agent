import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { featureIntents, featureStem, headWordOf, printedWords } from "./feature-mentions.js";
import type { Facets } from "./footage-labels.js";

const terms = (intents: ReturnType<typeof featureIntents>) => intents.map((i) => `${i.feature}:${i.featureTerm}`);

describe("stems and head words", () => {
  it("matches plurals", () => {
    for (const [a, b] of [["toes", "toe"], ["straps", "strap"], ["pockets", "pocket"], ["batteries", "battery"], ["boxes", "box"], ["cushions", "cushion"]]) assert.equal(featureStem(a), featureStem(b), a);
    assert.equal(featureStem("glass"), "glass");
  });

  it("the head word is the last word of the part, or of the object when there is no part", () => {
    assert.equal(headWordOf({ part: "ribbed cuff" }), "cuff");
    assert.equal(headWordOf({ part: "padded shoulder straps" }), "strap");
    assert.equal(headWordOf({ object: "packaging" }), "packaging");
    assert.equal(headWordOf({ part: "heel", object: "sock" }), "heel", "the part wins over the object");
    assert.equal(headWordOf({}), undefined);
  });

  it("a word that stands for the whole product is not a part", () => {
    assert.equal(headWordOf({ object: "sock" }, new Set(["socks"])), undefined);
    assert.equal(headWordOf({ object: "mug" }, new Set(["mug", "ceramic"])), undefined);
  });

  it("reads the words recorded as printed on the packaging", () => {
    assert.deepEqual(printedWords({ state: "printed breathable stay dry cloud cotton durable" }), ["breathable", "stay", "dry", "cloud", "cotton", "durable"]);
    assert.deepEqual(printedWords({ state: "worn" }), []);
    assert.deepEqual(printedWords({}), []);
  });
});

describe("a sentence that names a part a label speaks to (unrelated products)", () => {
  const cases: Array<[string, Facets[], string, string]> = [
    ["backpack", [{ part: "shoulder strap" }, { part: "zipper pocket" }], "The padded shoulder strap feels great.", "part:strap"],
    ["backpack", [{ part: "shoulder strap" }, { part: "zipper pocket" }], "Two big pockets hold everything.", "part:pocket"],
    ["mug", [{ part: "handle" }, { part: "lid" }], "A comfortable handle for every hand.", "part:handle"],
    ["headphones", [{ part: "ear cushions" }], "Soft ear cushions around your ears.", "part:cushion"],
    ["candle", [{ part: "wick" }], "The cotton wick burns evenly.", "part:wick"],
    ["lotion", [{ part: "pump" }], "A smooth pump on the bottle.", "part:pump"],
    ["socks", [{ part: "toe" }, { part: "heel" }], "The smooth toe feels soft.", "part:toe"],
    ["socks", [{ part: "ribbed fabric" }], "These are made of a soft, smooth fabric.", "part:fabric"],
  ];
  for (const [name, labels, sentence, expected] of cases) it(`${name}: "${sentence}"`, () => assert.deepEqual(terms(featureIntents(sentence, 0, labels)), [expected]));

  it("no labels, no mentions", () => {
    assert.deepEqual(featureIntents("The smooth toe feels soft.", 0, []), []);
  });

  it("a shared adjective is not enough: 'ribbed arch support' is not 'ribbed cuff'", () => {
    assert.deepEqual(featureIntents("The ribbed arch support retains shape.", 0, [{ part: "ribbed cuff" }, { part: "ribbed shaft" }, { part: "ribbed fabric" }]), []);
  });

  it("a sentence about the product as a whole names no part", () => {
    assert.deepEqual(featureIntents("These socks are so soft.", 0, [{ object: "sock", part: undefined }], new Set(["socks"])), []);
  });

  it("two mentions in one sentence get consecutive spans that cover the sentence", () => {
    const found = featureIntents("The strap and the pocket are padded.", 2, [{ part: "strap" }, { part: "pocket" }]);
    assert.deepEqual(terms(found), ["part:strap", "part:pocket"]);
    assert.deepEqual([found[0].wordStart, found[0].wordEnd, found[1].wordStart, found[1].wordEnd], [0, 4, 4, 7]);
    assert.ok(found.every((i) => i.sentenceIndex === 2 && i.action === "show"));
  });
});

describe("a sentence that repeats a property printed on the packaging", () => {
  const tag: Facets = { object: "packaging", part: "label", state: "printed breathable stay dry cloud cotton durable" };

  it("matches only words recorded as printed", () => {
    assert.deepEqual(terms(featureIntents("They are breathable and moisture-wicking.", 0, [tag])), ["claim:breathable"]);
    assert.deepEqual(terms(featureIntents("Built to be durable.", 0, [tag])), ["claim:durable"]);
    assert.deepEqual(terms(featureIntents("They are waterproof.", 0, [tag])), []);
  });

  it("without recorded printed text there is no claim mention", () => {
    assert.deepEqual(featureIntents("They are breathable.", 0, [{ object: "packaging", part: "label" }]), []);
    assert.deepEqual(featureIntents("They are breathable.", 0, [{ object: "packaging", part: "label", state: "held up" }]), []);
  });

  it("a claim mention carries the word, not an action or a part", () => {
    const [claim] = featureIntents("They are breathable.", 0, [tag]);
    assert.equal(claim.feature, "claim");
    assert.equal(claim.detail, "breathable");
    assert.equal(claim.part, undefined);
  });

  it("works for other products and other printed words", () => {
    const box: Facets = { object: "packaging", state: "printed waterproof bpa free" };
    assert.deepEqual(terms(featureIntents("A waterproof case for your phone.", 0, [box])), ["claim:waterproof"]);
  });
});
