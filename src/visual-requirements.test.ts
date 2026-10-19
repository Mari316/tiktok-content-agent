import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { extractRequirements, splitScript, summarizeRequirements, type VisualRequirement } from "./visual-requirements.js";
import { CUE_NAMES, isCueName } from "./visual-cues.js";

type Fixture = { productName: string; sentences: string[] };
const load = (product: string): Fixture =>
  JSON.parse(readFileSync(path.resolve("src", "fixtures", `matching-${product}.json`), "utf8")) as Fixture;

const requirementsOf = (product: string): VisualRequirement[] => {
  const fixture = load(product);
  return extractRequirements(fixture.sentences.join(" "), fixture.productName);
};
const cuesOf = (requirement: VisualRequirement) => requirement.cues.map((cue) => cue.cue);
const find = (requirements: VisualRequirement[], fragment: RegExp) => {
  const found = requirements.find((r) => fragment.test(r.sentence));
  assert.ok(found, String(fragment));
  return found as VisualRequirement;
};
const one = (sentence: string, name = "Some Product") => extractRequirements(sentence, name)[0];

describe("splitScript", () => {
  it("cuts the narration the way the planner does", () => {
    for (const product of ["kneepillow", "moroccanoil", "iceteamaker"]) {
      const { sentences } = load(product);
      assert.deepEqual(splitScript(sentences.join(" ")), sentences, product);
    }
  });

  it("copes with empty and invalid input", () => {
    assert.deepEqual(splitScript(""), []);
    assert.deepEqual(splitScript(undefined), []);
    assert.deepEqual(splitScript(42), []);
    assert.deepEqual(splitScript("  Hello there  "), ["Hello there"]);
  });
});

describe("Iced Tea Maker script", () => {
  const requirements = requirementsOf("iceteamaker");

  it("turns adding tea or coffee into loose material, with tea bags as an alternative", () => {
    const add = find(requirements, /Just add tea or coffee/);
    assert.equal(add.kind, "visual");
    assert.equal(add.needsLiteralShot, true);
    assert.deepEqual(cuesOf(add), ["loose_material_or_spoon", "item_placed_in_container"]);
    assert.deepEqual(add.cues.map((c) => c.role), ["primary", "supporting"]);
    // Neither cue is reliable any more, so a single frame can never confirm this sentence.
    assert.equal(add.ceiling, "likely");
  });

  it("never lets the system confirm the push-button sentence", () => {
    const button = find(requirements, /push-button/);
    assert.deepEqual(cuesOf(button), ["button_pressed"]);
    assert.equal(button.needsLiteralShot, true);
    assert.equal(button.ceiling, "unverified");
    assert.equal(button.cues[0].tier, "untrusted");
    assert.equal(button.cues[0].confirmation, "human");
    assert.match(button.note, /human label/);
  });

  it("brewing asks for liquid; a vague sentence only asks for the product", () => {
    assert.ok(cuesOf(find(requirements, /brews up to 3 quarts/)).includes("liquid_pouring"));
    const vague = find(requirements, /convenient to have a full pitcher/);
    assert.equal(vague.kind, "generic");
    assert.equal(vague.needsLiteralShot, false);
  });

  it("the closing call to action does not need a literal shot", () => {
    const cta = find(requirements, /Grab yours now/);
    assert.equal(cta.needsLiteralShot, false);
    assert.equal(cta.kind, "generic");
    assert.deepEqual(cuesOf(cta), ["label_or_text_visible"]);
    assert.equal(cta.cues[0].role, "supporting");
  });
});

describe("Moroccanoil script", () => {
  const requirements = requirementsOf("moroccanoil");

  it("treats fragrance notes as non-visual: no literal matching shot", () => {
    for (const fragment of [/It combines fig leaf/, /Top notes include/, /Base notes are/]) {
      const requirement = find(requirements, fragment);
      assert.equal(requirement.kind, "nonvisual", requirement.sentence);
      assert.equal(requirement.needsLiteralShot, false);
      assert.deepEqual(requirement.cues, []);
      assert.equal(requirement.ceiling, null);
      assert.match(requirement.note, /cannot show/);
    }
  });

  it("asks for nothing specific elsewhere", () => {
    assert.ok(requirements.filter((r) => r.kind === "visual").length === 0);
    assert.equal(find(requirements, /Have you ever smelled/).kind, "generic");
    assert.equal(find(requirements, /floral eau de parfum/).kind, "generic");
  });
});

describe("KneePillow script", () => {
  const requirements = requirementsOf("kneepillow");

  it("maps use, material and care sentences to generic cues", () => {
    assert.deepEqual(cuesOf(find(requirements, /Watch how this pillow fits/)), ["product_in_use"]);
    assert.deepEqual(cuesOf(find(requirements, /memory foam/)), ["product_closeup"]);
    assert.deepEqual(cuesOf(find(requirements, /ice silk cover/)), ["product_closeup"]);
    assert.deepEqual(cuesOf(find(requirements, /Easy to wash/)), ["product_in_use"]);
  });

  it("those cues were never measured, so the system can only reach 'likely'", () => {
    const needing = requirements.filter((r) => r.needsLiteralShot);
    assert.ok(needing.length >= 4);
    for (const requirement of needing) assert.equal(requirement.ceiling, "likely", requirement.sentence);
  });

  it("a vague design sentence only asks for the product", () => {
    const vague = find(requirements, /heart-shaped design/);
    assert.equal(vague.kind, "generic");
    assert.deepEqual(vague.cues, []);
  });
});

describe("generic behaviour (other products)", () => {
  it("recognizes common actions for any product", () => {
    assert.deepEqual(cuesOf(one("Pour it over ice and enjoy.")), ["liquid_pouring"]);
    assert.deepEqual(cuesOf(one("Scoop the powder into the shaker.")), ["loose_material_or_spoon", "item_placed_in_container"]);
    assert.deepEqual(cuesOf(one("Open the lid and drop in two tea bags.")), ["item_placed_in_container", "lid_or_cover_handled"]);
    assert.ok(cuesOf(one("Press the power button to start.")).includes("button_pressed"));
    assert.ok(cuesOf(one("Unbox it in seconds.")).includes("packaging_visible"));
    assert.ok(cuesOf(one("The label shows the full ingredient list.")).includes("label_or_text_visible"));
  });

  it("'add tea bags' is not read as loose tea", () => {
    const requirement = one("Just add two tea bags.");
    assert.deepEqual(cuesOf(requirement), ["item_placed_in_container"]);
    assert.equal(requirement.ceiling, "likely");
  });

  it("does not depend on the product name", () => {
    const a = extractRequirements("Pour it slowly. Press the button.", "Alpha One");
    const b = extractRequirements("Pour it slowly. Press the button.", "Zeta Nine Pro");
    assert.deepEqual(a, b);
  });

  it("a sentence about sound or taste needs no shot", () => {
    for (const sentence of ["It sounds very quiet.", "The aroma is warm and sweet."]) {
      const requirement = extractRequirements(`Look here. ${sentence}`, "X")[1];
      assert.equal(requirement.kind, "nonvisual", sentence);
      assert.equal(requirement.needsLiteralShot, false);
    }
  });

  it("returns nothing for an empty script", () => {
    assert.deepEqual(extractRequirements("", "X"), []);
    assert.deepEqual(extractRequirements(undefined, "X"), []);
  });
});

describe("invariants over all three products", () => {
  const all = ["kneepillow", "moroccanoil", "iceteamaker"].flatMap(requirementsOf);

  it("only registry cues are used, in a stable order, without duplicates", () => {
    for (const requirement of all) {
      const names = cuesOf(requirement);
      assert.ok(names.every(isCueName), requirement.sentence);
      assert.equal(new Set(names).size, names.length);
      const positions = names.map((name) => CUE_NAMES.indexOf(name));
      assert.ok(positions.slice(0, names.filter((_, i) => requirement.cues[i].role === "primary").length).every((p, i, a) => i === 0 || a[i - 1] < p));
    }
  });

  it("non-visual or generic sentences never demand a literal shot", () => {
    for (const requirement of all) {
      if (requirement.kind !== "visual") assert.equal(requirement.needsLiteralShot, false, requirement.sentence);
      if (requirement.kind === "visual") assert.ok(requirement.cues.some((c) => c.role === "primary"));
    }
  });

  it("nothing resting only on untrusted cues ever gets a confirmed or likely ceiling", () => {
    for (const requirement of all) {
      if (requirement.cues.length > 0 && requirement.cues.every((c) => c.tier === "untrusted")) {
        assert.equal(requirement.ceiling, "unverified", requirement.sentence);
      }
      if (requirement.cues.some((c) => c.cue === "button_pressed") && requirement.cues.length === 1) {
        assert.notEqual(requirement.ceiling, "confirmed");
        assert.notEqual(requirement.ceiling, "likely");
      }
    }
  });

  it("is deterministic", () => {
    assert.deepEqual(requirementsOf("iceteamaker"), requirementsOf("iceteamaker"));
  });
});

describe("summarizeRequirements", () => {
  it("counts the kinds and the requirements only a human can confirm", () => {
    assert.deepEqual(summarizeRequirements(requirementsOf("iceteamaker")), {
      sentences: 6,
      needingShot: 3,
      generic: 3,
      nonvisual: 0,
      humanOnly: 1,
    });
    assert.deepEqual(summarizeRequirements(requirementsOf("moroccanoil")), {
      sentences: 6,
      needingShot: 0,
      generic: 3,
      nonvisual: 3,
      humanOnly: 0,
    });
  });
});

describe("wording that looks like an action but is not (found on the second Iced Tea Maker script)", () => {
  const NAME = "HomeCraft Iced Tea & Coffee Maker";

  it("'add ... to your cart' is a purchase call, not adding material", () => {
    for (const text of [
      "Add the HomeCraft Iced Tea & Coffee Maker to your cart now!",
      "Add this tea kettle to your basket today.",
      "Put the sugar grinder in your cart before it is gone.",
    ]) {
      const requirement = one(text, NAME);
      assert.ok(!cuesOf(requirement).includes("loose_material_or_spoon"), text);
      assert.ok(!cuesOf(requirement).includes("item_placed_in_container"), text);
      assert.equal(requirement.needsLiteralShot, false, text);
    }
  });

  it("a real 'add' action is still found, and the purchase rule does not leak into it", () => {
    assert.ok(cuesOf(one("Just add tea or coffee, and let it do the work.", NAME)).includes("loose_material_or_spoon"));
    assert.ok(cuesOf(one("Add a spoonful of sugar.", NAME)).includes("loose_material_or_spoon"));
    // a sentence that does both keeps the action only when it is not a purchase call
    assert.ok(!cuesOf(one("Add tea, then add it to your cart.", NAME)).includes("loose_material_or_spoon"));
  });

  it("filling a reservoir, tank or jug is liquid being poured", () => {
    for (const text of ["Just fill the water reservoir and press a button.", "Fill the tank to the line.", "Fill up the jug first.", "Fill your kettle."]) {
      assert.ok(cuesOf(one(text, NAME)).includes("liquid_pouring"), text);
    }
    assert.ok(cuesOf(one("Fill your glass with ice.", NAME)).includes("liquid_pouring"), "the old wording still works");
  });

  it("'fill the water reservoir and press a button' wants both the pour and the press", () => {
    const requirement = one("Just fill the water reservoir and press a button.", NAME);
    assert.deepEqual(cuesOf(requirement), ["liquid_pouring", "button_pressed"]);
    assert.equal(requirement.ceiling, "confirmed");
  });

  it("a brew setting is not liquid being poured, but brewing still is", () => {
    for (const text of ["Adjust the brew strength to your liking.", "Change the brewing time as you like.", "Pick a brew setting."]) {
      assert.ok(!cuesOf(one(text, NAME)).includes("liquid_pouring"), text);
    }
    for (const text of ["It brews up to 3 quarts.", "Picture brewing iced tea in your kitchen.", "Brew a full pitcher."]) {
      assert.ok(cuesOf(one(text, NAME)).includes("liquid_pouring"), text);
    }
  });

  it("does not depend on the product name", () => {
    for (const name of ["Alpha One", "Zeta Nine Pro"]) {
      assert.deepEqual(cuesOf(one("Add it to your cart now!", name)), []);
      assert.deepEqual(cuesOf(one("Just fill the water reservoir and press a button.", name)), ["liquid_pouring", "button_pressed"]);
    }
  });
});
