import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HEALTH_ISSUE, PROMISE_ISSUE, SPEC_ISSUE, checkClaims, claimFactBase, claimNotes, claimRepairPrompt, findHealthStatements, findInventedCauseAndEffect, findInventedSpecs, findMildExaggeration, findPreventionClaims, repairGuidance, stem, validateProductClaims } from "./claim-validation.js";

const script = (sentences: string[], extra: Partial<Record<"coverTitle" | "description" | "cta", string>> = {}) => ({
  coverTitle: extra.coverTitle ?? "",
  description: extra.description ?? "",
  hook: sentences[0] ?? "",
  body: sentences.slice(1).join(" "),
  cta: extra.cta ?? "",
});
const issues = (sentences: string[], facts: string[]) => validateProductClaims(script(sentences), facts);
const notes = (sentences: string[], facts: string[]) => claimNotes(script(sentences), facts);

// Product facts of unrelated categories, written like the lines of product.txt.
const SOCKS = [
  "Everyday cotton-blend ankle socks sold as a set of 3 pairs, available in Black or White. The product shown in the video is the Black pair.",
  "- Set of 3 pairs of socks",
  "- Cloud-soft cotton-blend fabric, smooth and plush",
  "- Breathable and moisture-wicking",
  "- Ribbed arch support",
  "- Smooth toe",
  "- Reinforced heel padding",
  "- Designed to retain shape after washing",
  "- Cold-wash compatible",
  "- Everyday ankle socks for all seasons",
];
const BOTTLE = [
  "- Insulated stainless steel water bottle, 24 oz",
  "- Double-wall vacuum insulation keeps drinks cold for up to 24 hours",
  "- Leak-proof screw lid",
  "- Powder-coated grip",
  "- Fits most cup holders",
];
const SERUM = [
  "- Face serum with hyaluronic acid and vitamin C",
  "- Lightweight, fast-absorbing texture",
  "- Fragrance-free",
  "- Dropper bottle, 1 fl oz",
];
const HEADPHONES = [
  "- Wireless over-ear headphones",
  "- Active noise cancellation",
  "- Up to 30 hours of battery life",
  "- Foldable design with a carrying case",
  "- Bluetooth 5.3",
];
const PHONE_CASE = [
  "- Slim phone case with raised edges that protect the screen and camera",
  "- Soft-touch matte finish",
  "- Supports wireless charging",
  "- Available in four colors",
];
const CANDLE = [
  "- Soy wax candle in a glass jar",
  "- Burns up to 40 hours",
  "- Cotton wick",
  "- Scent: cedar and amber",
];
const PERFUME = [
  "Lumière du Jour is a floral fragrance from the Signature Collection, inspired by a Mediterranean dawn.",
  "Fragrance notes:",
  "Top: Rock salt, fig leaf, juniper",
  "Middle: Orange flower, jasmine buds, tuberose",
  "Base: White amber, luminous musks, blonde woods",
];
const ALL: Array<[string, string[]]> = [["socks", SOCKS], ["water bottle", BOTTLE], ["serum", SERUM], ["headphones", HEADPHONES], ["phone case", PHONE_CASE], ["candle", CANDLE], ["perfume", PERFUME]];

describe("ordinary promotional language is not examined, in any category", () => {
  const promo = [
    "So soft, so comfy, you'll love them!",
    "Gorgeous, premium quality that feels amazing.",
    "The smooth toe adds to that soft, comfortable feel.",
    "It feels great on your skin.",
    "A must-have for your everyday routine.",
    "Perfect for gifting, tap the cart now!",
    "Stop scrolling and check this out.",
  ];
  for (const [name, facts] of ALL) {
    for (const sentence of promo) it(`${name}: "${sentence}"`, () => {
      const report = checkClaims(script([sentence]), facts);
      assert.deepEqual(report.issues, []);
      assert.deepEqual(report.notes, []);
    });
  }
});

describe("claims that the product facts make are allowed", () => {
  const cases: Array<[string, string[], string[]]> = [
    ["socks", SOCKS, ["They are designed to retain their shape after washing.", "Breathable and moisture-wicking, so they feel fresh.", "Everyday ankle socks for all seasons.", "Smooth toe, ribbed arch support and a reinforced heel.", "Get all 3 pairs in Black or White."]],
    ["water bottle", BOTTLE, ["The double-wall insulation keeps drinks cold for up to 24 hours.", "The leak-proof lid stays on tight.", "A 24 oz bottle that fits most cup holders."]],
    ["serum", SERUM, ["A lightweight serum with hyaluronic acid and vitamin C.", "Fragrance-free in a 1 fl oz dropper bottle."]],
    ["headphones", HEADPHONES, ["Active noise cancellation and up to 30 hours of battery life.", "They fold up into the carrying case.", "Bluetooth 5.3 wireless."]],
    ["phone case", PHONE_CASE, ["The raised edges protect the screen and camera.", "It supports wireless charging.", "Choose from four colors."]],
    ["candle", CANDLE, ["It burns up to 40 hours.", "A cedar and amber scent in a glass jar."]],
    ["perfume", PERFUME, ["Top notes of rock salt and fig leaf, then orange flower and jasmine.", "A floral fragrance inspired by a Mediterranean dawn."]],
  ];
  for (const [name, facts, sentences] of cases) {
    for (const sentence of sentences) it(`${name}: "${sentence}"`, () => {
      const report = checkClaims(script([sentence]), facts);
      assert.deepEqual(report.issues, []);
      assert.deepEqual(report.notes, [], "a claim the facts make needs no note either");
    });
  }

  it("a health or safety claim is allowed when the listing makes it", () => {
    assert.deepEqual(issues(["Seamless toe that helps prevent blisters."], [...SOCKS, "- Seamless toe designed to help prevent blisters"]), []);
    assert.deepEqual(issues(["Hypoallergenic and fragrance-free."], [...SERUM, "- Hypoallergenic formula"]), []);
    assert.deepEqual(issues(["Waterproof design."], [...PHONE_CASE, "- Waterproof up to 2 meters"]), []);
    assert.deepEqual(issues(["Backed by a lifetime warranty."], [...SOCKS, "- Lifetime warranty"]), []);
  });
});

describe("BLOCKING: health, skin and safety claims the facts do not make", () => {
  const blocked: Array<[string, string[], string]> = [
    ["socks", SOCKS, "The toe is smooth, so it doesn't irritate your skin."],
    ["socks", SOCKS, "The smooth toe prevents blisters."],
    ["socks", SOCKS, "No more chafing or rubbing."],
    ["socks", SOCKS, "Your feet stay free from blisters."],
    ["socks", SOCKS, "Reduces foot fatigue and improves circulation."],
    ["socks", SOCKS, "Arch support that helps with foot pain."],
    ["serum", SERUM, "This serum prevents wrinkles."],
    ["serum", SERUM, "Hypoallergenic and dermatologist-tested."],
    ["serum", SERUM, "Safe for sensitive skin."],
    ["serum", SERUM, "It reduces redness and soothes irritation."],
    ["headphones", HEADPHONES, "They protect your hearing from loud noise."],
    ["headphones", HEADPHONES, "Won't hurt your ears, even after hours."],
    ["water bottle", BOTTLE, "BPA-free and non-toxic."],
    ["candle", CANDLE, "A candle that is safe for kids and pets."],
    ["phone case", PHONE_CASE, "It supports your wrist and joints."],
  ];
  for (const [name, facts, sentence] of blocked) {
    it(`${name}: "${sentence}"`, () => {
      const found = issues([sentence], facts);
      assert.ok(found.some((issue) => issue.startsWith(HEALTH_ISSUE)), found.join("; "));
    });
  }

  it("the original explicit medical promises are still blocked, with and without facts", () => {
    for (const sentence of ["This pillow relieves knee pain.", "It cures arthritis.", "Say goodbye to back pain.", "Guaranteed pain relief.", "Perfect for post-surgery recovery after injury.", "Clinically proven results."]) {
      assert.ok(issues([sentence], ["- Memory foam pillow"]).length > 0, sentence);
      assert.ok(validateProductClaims(script([sentence])).length > 0, `${sentence} (no facts)`);
    }
  });

  it("everyday phrases with a similar shape are not mistaken for health claims", () => {
    for (const text of ["Stop scrolling, you need these.", "Don't stop at one pair.", "No more boring socks.", "Never settle for less.", "It helps you stay stylish.", "It supports wireless charging.", "Reduces clutter on your desk."]) {
      assert.deepEqual(issues([text], SOCKS), [], text);
    }
  });
});

describe("BLOCKING: invented specifications, certifications, measurements", () => {
  const blocked: Array<[string, string[], string, RegExp]> = [
    ["candle", CANDLE, "It burns up to 48 hours.", /48/],
    ["socks", SOCKS, "Made of 100% cotton.", /100/],
    ["socks", SOCKS, "A 5-star favorite!", /5/],
    ["headphones", HEADPHONES, "Rated #1 in sound.", /#1/],
    ["bottle", BOTTLE, "Keeps drinks ice cold for 48 hours.", /48/],
    ["serum", SERUM, "Contains 20% vitamin C.", /20/],
    ["phone case", PHONE_CASE, "Waterproof and shockproof.", /waterproof|shockproof/],
    ["headphones", HEADPHONES, "Certified for studio use.", /certified/],
    ["serum", SERUM, "A vegan, organic formula.", /vegan|organic/],
    ["socks", SOCKS, "Anti-slip grip on the sole.", /anti-slip/],
  ];
  for (const [name, facts, sentence, matched] of blocked) {
    it(`${name}: "${sentence}"`, () => {
      const found = issues([sentence], facts);
      assert.ok(found.some((issue) => issue.startsWith(SPEC_ISSUE) && matched.test(issue)), found.join("; "));
    });
  }

  it("a number the facts contain is fine, and so is 24/7 as a way of speaking (a note, not a block)", () => {
    assert.deepEqual(issues(["Get all 3 pairs."], SOCKS), []);
    assert.deepEqual(issues(["Up to 30 hours of battery life."], HEADPHONES), []);
    assert.deepEqual(issues(["Ready for you 24/7."], SOCKS), []);
  });
});

describe("BLOCKING: high-risk promises", () => {
  const blocked = [
    "Satisfaction guaranteed or your money back.",
    "Comes with a lifetime warranty.",
    "Easy refund if you don't love them.",
    "A money-back promise.",
    "Yours for life.",
  ];
  for (const sentence of blocked) it(`"${sentence}"`, () => assert.ok(issues([sentence], SOCKS).some((i) => i.startsWith(PROMISE_ISSUE)), sentence));
});

describe("WARN ONLY: mild exaggeration, causal wording and durability", () => {
  const warned: Array<[string, string[], string, RegExp]> = [
    ["socks", SOCKS, "The reinforced heel padding ensures these socks last longer.", /ensures|last longer|Links/],
    ["socks", SOCKS, "The reinforced heel padding makes sure they keep their shape after washing.", /makes sure|Links/],
    ["socks", SOCKS, "Designed for all-day comfort!", /all-day/],
    ["socks", SOCKS, "The reinforced heel padding keeps them in place.", /in place/],
    ["socks", SOCKS, "The ribbed arch support retains shape after washing, making them last longer.", /last longer|Links/],
    ["socks", SOCKS, "These socks never lose their shape.", /never/],
    ["candle", CANDLE, "This candle burns forever.", /forever/],
    ["headphones", HEADPHONES, "You will never run out of battery.", /never/],
    ["phone case", PHONE_CASE, "It keeps your phone from cracking.", /Prevention/],
    ["bottle", BOTTLE, "The lid stops spills and drips.", /Prevention/],
    ["candle", CANDLE, "It banishes odors from the room.", /Odor|Prevention/],
  ];
  for (const [name, facts, sentence, matched] of warned) {
    it(`${name}: "${sentence}" is a note, not a block`, () => {
      const report = checkClaims(script([sentence]), facts);
      assert.deepEqual(report.issues, [], report.issues.join("; "));
      assert.ok(report.notes.some((note) => matched.test(note)), report.notes.join("; "));
    });
  }

  it("a note never says a claim is verified", () => {
    for (const note of notes(["The reinforced heel padding ensures these socks last longer."], SOCKS)) {
      assert.doesNotMatch(note, /verified|confirmed|approved/i);
    }
  });

  it("is quiet when the facts use the same wording", () => {
    assert.deepEqual(notes(["Everyday socks for all seasons."], SOCKS), []);
    assert.deepEqual(notes(["The double-wall insulation keeps drinks cold for up to 24 hours."], BOTTLE), []);
    assert.deepEqual(notes(["It always stays cold."], [...BOTTLE, "- Always cold: keeps drinks cold for up to 24 hours"]), []);
  });

  it("ignores an everyday absolute in a sentence that is not about the product", () => {
    assert.deepEqual(notes(["I always wanted to share this."], SOCKS), []);
    assert.deepEqual(notes(["You will never see a deal like this."], SOCKS), []);
  });

  it("stays quiet when one fact states both sides of a link", () => {
    assert.deepEqual(notes(["The double-wall insulation keeps drinks cold for up to 24 hours."], BOTTLE), []);
    assert.deepEqual(notes(["The raised edges protect the screen and camera."], PHONE_CASE), []);
  });
});

describe("the socks scripts of the feedback rounds", () => {
  const first = ["Check out these classic ankle socks, designed for all-day comfort!", "The ribbed arch support keeps your feet comfy all day. The smooth toe seam prevents blisters. The reinforced heel padding makes sure they stay in shape after washing. And they're breathable and moisture-wicking, keeping your feet dry."];
  const edited = [
    "Check out these classic ankle socks; they're so smooth and comfy!",
    "The smooth toe adds to that soft, comfortable feel. The reinforced heel padding keeps them in place. They are breathable and moisture-wicking, perfect for all seasons. The ribbed arch support retains shape after washing, making them last longer. These socks are made of a soft, smooth fabric that feels great on your skin.",
  ];

  it("the first script is blocked for the invented blister claim and only that", () => {
    const found = issues(first, SOCKS);
    assert.equal(found.length, 1);
    assert.match(found[0], /prevents blisters/);
  });

  it("the edited script passes, with notes about its mild wording", () => {
    const report = checkClaims(script(edited, { cta: "Get your pair in Black or White and shop now!" }), SOCKS);
    assert.deepEqual(report.issues, []);
    assert.ok(report.notes.length >= 2, report.notes.join("; "));
    assert.ok(report.notes.some((note) => /in place/.test(note)));
    assert.ok(report.notes.some((note) => /last longer/.test(note)));
  });

  it("the sentence the owner replaced would have been blocked", () => {
    const found = issues(["The toe is smooth, so it doesn't irritate your skin."], SOCKS);
    assert.ok(found.some((issue) => issue.startsWith(HEALTH_ISSUE) && /irritate/.test(issue)));
  });
});

describe("fields, hashtags and facts", () => {
  it("looks at the cover title, description, hook, body and call to action, never at hashtags", () => {
    const base = script(["Fine text."]);
    assert.ok(validateProductClaims({ ...base, coverTitle: "Prevents blisters" }, SOCKS).length > 0);
    assert.ok(validateProductClaims({ ...base, description: "Waterproof socks" }, SOCKS).length > 0);
    assert.ok(validateProductClaims({ ...base, cta: "Satisfaction guaranteed!" }, SOCKS).length > 0);
    const withTags = { ...base, hashtags: ["#preventsblisters", "#waterproof", "#guaranteed"] } as typeof base;
    assert.deepEqual(validateProductClaims(withTags, SOCKS), []);
  });

  it("without facts only the explicit medical promises are examined (backward compatible)", () => {
    assert.deepEqual(validateProductClaims(script(["The toe prevents blisters, is waterproof and guaranteed."])), []);
    assert.deepEqual(claimNotes(script(["Never loses shape."])), []);
    assert.ok(validateProductClaims(script(["It relieves knee pain."])).length > 0);
  });

  it("reports each problem once", () => {
    assert.equal(issues(["It prevents blisters. It prevents blisters."], SOCKS).length, 1);
  });

  it("ordinary descriptions of material, shape and care stay allowed", () => {
    assert.deepEqual(issues(["Soft memory foam with a breathable cover you can machine wash."], ["- Memory foam", "- Breathable cover", "- Machine washable cover"]), []);
  });
});

describe("telling the model why a claim was rejected (the targeted repair prompt)", () => {
  const bad = { coverTitle: "", description: "", cta: "", hook: "Classic socks.", body: "The toe doesn't irritate your skin. It is waterproof for 48 hours with a lifetime warranty." };
  const found = validateProductClaims(bad, SOCKS);
  const prompt = claimRepairPrompt({ issues: found, script: bad, facts: SOCKS, midpoint: 64, relaxedMin: 56, relaxedMax: 72 });

  it("keeps every line of the earlier repair prompt", () => {
    for (const line of [
      "You are editing one TikTok Shop ad. Return the FULL corrected JSON with the same fields.",
      "Make the SMALLEST changes needed to fix the listed issues. Keep the original structure and safe text.",
      "If a hook relies on pain or a medical problem, REPLACE it with a hook about an actual product feature.",
      "Never replace a prohibited benefit with a new benefit or invent a characteristic.",
      "Only these physical facts and uses may support new product statements:",
      "No treatment, pain, soreness, medical use, alignment correction, nerve pressure, recovery or promised better sleep.",
      "Keep hook + body + CTA at about 64 words (56-72 is acceptable).",
      "ISSUES TO FIX:", "SCRIPT TO EDIT:",
    ]) assert.ok(prompt.includes(line), line);
    for (const fact of SOCKS) assert.ok(prompt.includes(`- ${fact}`));
    assert.ok(prompt.includes(JSON.stringify(bad)));
    assert.ok(prompt.indexOf("ISSUES TO FIX:") < prompt.indexOf("WHY THESE WERE REJECTED") && prompt.indexOf("WHY THESE WERE REJECTED") < prompt.indexOf("SCRIPT TO EDIT:"));
  });

  it("explains each kind of blocking problem and says to remove the claim, not to reword it", () => {
    assert.match(prompt, /do not say that this product protects the skin or body/);
    assert.match(prompt, /remove the claim, including any reworded version of it/);
    assert.match(prompt, /contain no such number, measurement, rating, certification or property/);
    assert.match(prompt, /make no guarantee, warranty, refund or lifetime promise/);
    assert.match(prompt, /a removed claim is fixed by removing it, not by rewording it/);
    assert.match(prompt, /Do not add any benefit, guarantee, number or effect that is not written in the product facts/);
  });

  it("only explains the kinds of problem that were found", () => {
    const onlyHealth = validateProductClaims({ ...bad, body: "The toe doesn't irritate your skin." }, SOCKS);
    const lines = repairGuidance(onlyHealth).join(" ");
    assert.match(lines, /protects the skin/);
    assert.doesNotMatch(lines, /warranty/);
    assert.doesNotMatch(lines, /no such number/);
  });

  it("explicit medical issues are still reported and reach the prompt", () => {
    const medical = validateProductClaims(script(["This relieves knee pain."]), SOCKS);
    assert.ok(medical.some((issue) => issue.startsWith("Explicit pain or symptom relief promise")));
    const plain = claimRepairPrompt({ issues: medical, script: {}, facts: SOCKS, midpoint: 64, relaxedMin: 56, relaxedMax: 72 });
    assert.ok(plain.includes("Explicit pain or symptom relief promise"));
  });

  it("is the same for any product", () => {
    const headphones = validateProductClaims(script(["Hypoallergenic and certified.", "Good for 99 hours with a lifetime warranty."]), HEADPHONES);
    const lines = repairGuidance(headphones).join(" ");
    assert.match(lines, /protects the skin/);
    assert.match(lines, /no such number/);
    assert.match(lines, /warranty/);
    assert.ok(!/sock|headphone|battery/i.test(lines), "the guidance names no product or feature");
  });
});

describe("helpers", () => {
  it("stems plurals and endings well enough to compare words", () => {
    assert.equal(stem("blisters"), stem("blister"));
    assert.equal(stem("washing"), stem("washed"));
    assert.equal(stem("batteries"), stem("battery"));
    assert.equal(stem("shape"), stem("shapes"));
  });
  it("finds nothing in empty text", () => {
    const base = claimFactBase(SOCKS);
    assert.deepEqual(findPreventionClaims("", base), []);
    assert.deepEqual(findHealthStatements("", base), []);
    assert.deepEqual(findInventedSpecs("", base), []);
    assert.deepEqual(findMildExaggeration("", base), []);
    assert.deepEqual(findInventedCauseAndEffect("", base), []);
  });
});
