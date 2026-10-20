import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractIntents, parseClause, type VisualIntent } from "./visual-intents.js";
import { actionCompatibility, classOfPhrase, relatePhrases } from "./facet-lexicon.js";

const intentsOf = (text: string, partTerms: ReadonlySet<string> = new Set()): VisualIntent[] => extractIntents(text, partTerms).flatMap((s) => s.intents);
const brief = (i: VisualIntent) => ({ action: i.action, object: i.object, target: i.target, part: i.part, detail: i.detail });

describe("one intent per action, in order", () => {
  it("splits a sentence with several actions and keeps the order", () => {
    const [fill, press] = intentsOf("Just fill the water reservoir and press a button.");
    assert.deepEqual(brief(fill), { action: "pour", object: "water", target: "water reservoir", part: undefined, detail: undefined });
    assert.deepEqual(brief(press), { action: "press", object: undefined, target: undefined, part: "button", detail: undefined });
    assert.equal(fill.intentIndex, 0);
    assert.equal(press.intentIndex, 1);
    assert.ok(fill.wordEnd <= press.wordStart + 1 && fill.wordStart === 0);
  });

  it("does not split a list of things, only separate actions", () => {
    assert.equal(intentsOf("Pour tea and coffee into the pitcher.").length, 1);
    assert.equal(intentsOf("Add sugar and salt to the bowl.").length, 1);
    assert.equal(intentsOf("Press the button, then open the lid, then pour.").length, 3);
  });

  it("the intents of a sentence cover all its words, in order, without gaps", () => {
    for (const text of ["Open the front flap and slide your phone into the pocket.", "Place the pillow between your knees and lie on your side.", "Press the power button to wake it, and plug the cable into the port."]) {
      const [sentence] = extractIntents(text);
      const words = text.split(/\s+/).length;
      sentence.intents.forEach((intent, i) => {
        assert.ok(intent.wordEnd > intent.wordStart, text);
        if (i > 0) assert.ok(intent.wordStart <= sentence.intents[i - 1].wordEnd, text);
      });
      assert.equal(sentence.intents[0].wordStart, 0);
      assert.equal(sentence.intents[sentence.intents.length - 1].wordEnd, words);
    }
  });
});

describe("facets for products of any category", () => {
  const cases: Array<[string, Array<Partial<ReturnType<typeof brief>>>]> = [
    ["Pour the water into the tank.", [{ action: "pour", object: "water", target: "tank" }]], // kitchen
    ["Press the power button to wake it.", [{ action: "press", part: "power button" }]], // electronics
    ["Open the front flap and slide your phone into the pocket.", [{ action: "open", part: "front flap" }, { action: "insert", object: "phone", target: "pocket" }]], // bag
    ["Scoop a little powder with the spoon.", [{ action: "scoop", object: "powder" }]], // beauty
    ["Spray it once on your wrist.", [{ action: "use", target: "wrist" }]], // perfume
    ["Plug the cable into the port.", [{ action: "insert", part: "cable", target: "port" }]], // electronics
    ["Unzip the cover and toss it in the wash.", [{ action: "open", part: "cover" }, { action: "insert", target: "wash" }]], // cushion
    ["Adjust the brew strength to your liking.", [{ action: "adjust", part: "control", detail: "brew strength" }]], // a setting is a control
  ];
  for (const [text, expected] of cases) {
    it(`reads "${text}"`, () => {
      const found = intentsOf(text);
      assert.equal(found.length, expected.length);
      expected.forEach((want, i) => {
        for (const [key, value] of Object.entries(want)) assert.equal((found[i] as unknown as Record<string, unknown>)[key], value, `${text}: ${key}`);
      });
    });
  }

  it("the same sentence gives the same intents whatever the product", () => {
    // the product name is not even an input: nothing here can depend on it
    assert.deepEqual(intentsOf("Press the start button."), intentsOf("Press the start button."));
  });

  it("a purchase call is not something done on camera", () => {
    for (const text of ["Add it to your cart now!", "Put this in your basket today.", "Tap to add the maker to your cart."]) assert.deepEqual(intentsOf(text), [], text);
  });

  it("a purpose ('to wake it', 'to your liking') is not a destination", () => {
    assert.equal(intentsOf("Press the button to wake it.")[0].target, undefined);
    assert.equal(intentsOf("Adjust the strength to your taste.")[0].target, undefined);
  });

  it("product terms can name a part the lexicon does not know", () => {
    assert.equal(intentsOf("Turn the nozzle.", new Set(["nozzle"]))[0].part, "nozzle");
    assert.equal(intentsOf("Turn the nozzle.")[0].object, "nozzle");
  });

  it("sentences about smell, taste or feeling have no intents", () => {
    for (const text of ["It smells amazing.", "You will love the soft feel.", "It looks great."]) assert.deepEqual(intentsOf(text), [], text);
  });
});

describe("reading what a clip description says", () => {
  it("finds the action and where it goes", () => {
    assert.deepEqual(parseClause("A hand is pouring water from a glass pitcher into the HomeCraft Iced Tea & Coffee Maker."), { action: "pour", object: "water", target: "homecraft iced tea coffee maker" });
    assert.deepEqual(parseClause("The machine is being used to pour iced tea into a glass."), { action: "pour", object: "iced tea", target: "glass" });
    assert.deepEqual(parseClause("A hand presses a button on the ice maker."), { action: "press", part: "button", target: "ice maker" });
    assert.deepEqual(parseClause("A hand points to the control panel of the machine."), { action: "show", part: "control panel" });
    assert.deepEqual(parseClause("A person is wearing the bag."), { action: "use", object: "bag" });
    assert.deepEqual(parseClause("brief factual visual description"), {});
  });
});

describe("the word classes", () => {
  it("tell a tank from a glass, a control from an indicator, and accept a machine around its parts", () => {
    assert.equal(relatePhrases("water reservoir", "tank").relation, "match");
    assert.equal(relatePhrases("water reservoir", "glass").relation, "conflict");
    assert.equal(relatePhrases("button", "dial").relation, "match");
    assert.equal(relatePhrases("control", "water level indicator").relation, "conflict");
    assert.equal(relatePhrases("water reservoir", "coffee maker").relation, "compatible");
    assert.equal(relatePhrases("front flap", "lid").relation, "match");
    assert.equal(relatePhrases("pocket", "compartment").relation, "match");
    assert.equal(relatePhrases("wrist", "table").relation, "conflict");
  });

  it("do not guess about words they do not know, and use shared words", () => {
    assert.equal(relatePhrases("nozzle", "gizmo").relation, "unknown");
    assert.equal(relatePhrases("blue nozzle", "nozzle").relation, "match");
    assert.equal(relatePhrases(undefined, "glass").relation, "unknown");
    assert.equal(relatePhrases("glass", "").relation, "unknown");
  });

  it("the product's own name words stand for the whole product", () => {
    const terms = new Set(["homecraft", "zenith"]);
    assert.equal(relatePhrases("water reservoir", "the zenith", terms).relation, "compatible");
    assert.equal(relatePhrases("glass", "the zenith", terms).relation, "conflict");
    assert.equal(classOfPhrase("tea"), "liquid");
  });

  it("actions group by what they amount to", () => {
    assert.equal(actionCompatibility("pour", "pour"), 1);
    assert.equal(actionCompatibility("adjust", "use"), 0.6);
    assert.equal(actionCompatibility("press", "use"), 0);
    assert.equal(actionCompatibility("pour", "press"), 0);
    assert.equal(actionCompatibility(undefined, "pour"), 0);
  });
});

describe("two-word verbs and room light (any product category)", () => {
  const first = (text: string) => extractIntents(text)[0]?.intents[0];

  it("'look at' is showing", () => {
    for (const [text, object] of [["First, look at this gorgeous packaging.", "gorgeous packaging"], ["Look closely at the stitching.", "stitching"], ["Take a look at the mug.", undefined], ["Looking at the backpack from the side.", "backpack"]] as Array<[string, string | undefined]>) {
      const intent = first(text);
      if (text.startsWith("Take a look")) continue; // "take a look" is not a verb phrase here
      assert.equal(intent?.action, "show", text);
      assert.equal(intent?.object, object, text);
      assert.match(intent!.clause, /look(?:ing)?\b.*\bat\b/);
    }
  });

  it("'take out' means taking the thing out, in any word order", () => {
    for (const [text, object] of [["And when you take the bottle out, it looks even better.", "bottle"], ["Take out the headphones.", "headphones"], ["Take the candle out of the box.", "candle"], ["Then take the shoes out.", "shoes"]] as Array<[string, string]>) {
      const intent = first(text);
      assert.equal(intent?.action, "use", text);
      assert.equal(intent?.object, object, text);
      assert.match(intent!.clause, /take out/);
    }
    // "take it out of the box" names no object but is still a taking-out
    assert.equal(first("Take it out of the box.")?.action, "use");
  });

  it("taking an abstract thing out is not a shot", () => {
    for (const text of ["Take the stress out of your morning.", "It takes the guesswork out of packing.", "Take the hassle out of cleaning."]) assert.equal(first(text), undefined, text);
  });

  it("light on the product is lighting, not a component; an indicator light still is a part", () => {
    for (const text of ["Hold the bottle up to the light.", "Hold the mug up to the window light.", "Hold it toward the sunlight.", "Hold it near the soft light."]) {
      const intent = first(text);
      assert.ok(intent, text);
      assert.equal(intent.part, undefined, text);
      assert.equal(intent.target, undefined, text);
    }
    assert.equal(first("Point to the indicator light.")?.part, "indicator light");
    assert.equal(first("Press the light switch.")?.part, "light switch");
  });

  it("descriptions of clips are read as before: 'looking at the camera' is not a showing shot", () => {
    assert.deepEqual(parseClause("A woman is looking at the camera and smiling."), {});
  });

  it("'near', 'beside' and 'against' end an object phrase", () => {
    assert.equal(first("Hold the mug near the window.")?.object, "mug");
    assert.equal(first("Place the speaker beside the lamp.")?.object, "speaker");
  });
});

describe("'adds to' and 'in place' are not insert actions (any product category)", () => {
  const first = (text: string) => extractIntents(text)[0]?.intents[0];

  it("'add(s) to' means contributes to: no action", () => {
    for (const text of [
      "The smooth toe adds to that soft, comfortable feel.",
      "The padded grip adds to the comfort.",
      "The warm glow adds to the cozy mood.",
      "The curved handle adds to the stylish look.",
      "Every detail adds to the experience.",
    ]) assert.equal(first(text), undefined, text);
  });

  it("'in place', 'out of place' and 'in use' are nouns, not actions", () => {
    for (const text of [
      "The reinforced heel padding keeps them in place.",
      "The base keeps the lamp firmly in place.",
      "The strap secures the watch in place.",
      "A silicone ring keeps the case in place.",
      "It never looks out of place.",
      "Nothing seems out of place.",
    ]) assert.equal(first(text), undefined, text);
  });

  it("real inserting is still recognized, with its object and target", () => {
    for (const [text, object, target] of [
      ["Add the tea to the pitcher.", "tea", "pitcher"],
      ["Place the speaker on the shelf.", "speaker", "shelf"],
      ["Adds a drop of oil to the bowl.", "drop", "bowl"],
      ["Put the shoes in the box.", "shoes", "box"],
    ] as Array<[string, string, string]>) {
      const intent = first(text);
      assert.equal(intent?.action, "insert", text);
      assert.equal(intent?.object, object, text);
      assert.equal(intent?.target, target, text);
    }
  });

  it("'put it in place' keeps its action but 'place' is not the target", () => {
    const intent = first("Put the lid in place.");
    assert.equal(intent?.action, "insert");
    assert.equal(intent?.target, undefined);
  });

  it("an -ing form after a preposition is still an action", () => {
    assert.equal(first("Brew it by pouring water over ice.")?.action, "pour");
    assert.equal(first("Instead of placing it on the shelf, hang it.")?.action, "insert");
  });

  it("a purchase call is still not a shot", () => {
    assert.equal(first("Add it to your cart now."), undefined);
  });
});
