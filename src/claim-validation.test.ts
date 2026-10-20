import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { claimFactBase, findGuaranteeClaims, findInventedCauseAndEffect, findPreventionClaims, stem, validateProductClaims } from "./claim-validation.js";

const script = (sentences: string[], extra: Partial<Record<"coverTitle" | "description" | "cta", string>> = {}) => ({
  coverTitle: extra.coverTitle ?? "",
  description: extra.description ?? "",
  hook: sentences[0] ?? "",
  body: sentences.slice(1).join(" "),
  cta: extra.cta ?? "",
});
const issues = (sentences: string[], facts: string[]) => validateProductClaims(script(sentences), facts);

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

describe("claims that the product facts support are not rejected, in any category", () => {
  const cases: Array<[string, string[], string[]]> = [
    ["socks", SOCKS, ["They are designed to retain their shape after washing.", "Breathable and moisture-wicking, so they feel fresh.", "Everyday ankle socks for all seasons.", "Smooth toe, ribbed arch support and a reinforced heel.", "Get all 3 pairs in Black or White.", "Stop scrolling and tap the cart!"]],
    ["water bottle", BOTTLE, ["The double-wall insulation keeps drinks cold for up to 24 hours.", "The leak-proof lid stays on tight.", "It fits most cup holders."]],
    ["serum", SERUM, ["A lightweight serum with hyaluronic acid and vitamin C.", "It absorbs fast and is fragrance-free."]],
    ["headphones", HEADPHONES, ["Active noise cancellation and up to 30 hours of battery life.", "They fold up into the carrying case.", "Noise cancellation helps you focus."]],
    ["phone case", PHONE_CASE, ["The raised edges protect the screen and camera.", "It supports wireless charging.", "Choose from four colors."]],
    ["candle", CANDLE, ["It burns up to 40 hours.", "A cedar and amber scent in a glass jar."]],
    ["perfume", PERFUME, ["Top notes of rock salt and fig leaf, then orange flower and jasmine.", "A floral fragrance inspired by a Mediterranean dawn."]],
  ];
  for (const [name, facts, sentences] of cases) {
    for (const sentence of sentences) it(`${name}: "${sentence}"`, () => assert.deepEqual(issues([sentence], facts), []));
  }
});

describe("a. prevention and removal claims", () => {
  const flagged: Array<[string, string[], string]> = [
    ["socks", SOCKS, "The smooth toe prevents blisters."],
    ["socks", SOCKS, "Say goodbye to smelly feet."],
    ["serum", SERUM, "This serum prevents wrinkles."],
    ["serum", SERUM, "It eliminates breakouts overnight."],
    ["water bottle", BOTTLE, "The grip stops slipping and spills."],
    ["headphones", HEADPHONES, "They protect your ears from damage."],
    ["phone case", PHONE_CASE, "It keeps your phone from cracking."],
    ["candle", CANDLE, "It banishes odors from the room."],
  ];
  for (const [name, facts, sentence] of flagged) {
    it(`${name}: "${sentence}" is flagged`, () => {
      const found = issues([sentence], facts);
      assert.ok(found.some((issue) => /Prevention or removal claim/.test(issue)), found.join("; "));
    });
  }

  it("is allowed when the facts make the same claim", () => {
    assert.deepEqual(issues(["The leak-proof lid prevents leaks."], BOTTLE), []);
    assert.deepEqual(issues(["The raised edges protect the screen from scratches."], [...PHONE_CASE, "- Raised edges protect the screen from scratches"]), []);
    assert.deepEqual(issues(["It prevents blisters."], [...SOCKS, "- Seamless toe designed to help prevent blisters"]), []);
  });

  it("does not mistake everyday 'stop' for a claim", () => {
    for (const text of ["Stop scrolling, you need these.", "Don't stop at one pair.", "You will not want to stop wearing them."]) assert.deepEqual(issues([text], SOCKS), [], text);
  });
});

describe("b. guarantees stronger than the listing", () => {
  const flagged: Array<[string, string[], string, RegExp]> = [
    ["socks", SOCKS, "These socks never lose their shape.", /never/],
    ["socks", SOCKS, "Designed for all-day comfort!", /all-day/],
    ["socks", SOCKS, "Your feet stay comfy all day.", /all day/],
    ["serum", SERUM, "It instantly hydrates and always absorbs fast.", /instantly|always/],
    ["headphones", HEADPHONES, "You will never run out of battery.", /never/],
    ["headphones", HEADPHONES, "Noise cancellation that ensures total silence.", /ensures/],
    ["candle", CANDLE, "This candle burns forever.", /forever/],
    ["socks", SOCKS, "They will last forever.", /forever/],
    ["socks", SOCKS, "Comfort, guaranteed.", /guaranteed/],
    ["serum", SERUM, "Satisfaction guaranteed or your money back.", /guaranteed/],
    ["water bottle", BOTTLE, "The lid guarantees no leaks.", /guarantees/],
    ["phone case", PHONE_CASE, "The edges make sure your screen never breaks.", /make sure|never/],
  ];
  for (const [name, facts, sentence, matched] of flagged) {
    it(`${name}: "${sentence}" is flagged`, () => {
      const found = issues([sentence], facts);
      assert.ok(found.some((issue) => /Guarantee or duration claim/.test(issue) && matched.test(issue)), found.join("; "));
    });
  }

  it("is allowed when the facts use the same wording", () => {
    assert.deepEqual(issues(["Everyday socks for all seasons."], SOCKS), []);
    assert.deepEqual(issues(["It burns up to 40 hours."], CANDLE), []);
    assert.deepEqual(issues(["Up to 30 hours of battery life."], HEADPHONES), []);
    assert.deepEqual(issues(["It always stays cold."], [...BOTTLE, "- Always cold: keeps drinks cold for up to 24 hours"]), []);
  });

  it("ignores an everyday absolute in a sentence that is not about the product", () => {
    assert.deepEqual(issues(["I always wanted to share this."], SOCKS), []);
    assert.deepEqual(issues(["You will never see a deal like this."], SOCKS), []);
  });

  it("is allowed when the facts themselves promise it", () => {
    assert.deepEqual(issues(["Backed by a lifetime warranty."], [...SOCKS, "- Lifetime warranty"]), []);
    assert.deepEqual(issues(["Satisfaction guaranteed."], [...SOCKS, "- Satisfaction guaranteed"]), []);
  });
});

describe("c. cause and effect between separate features", () => {
  const flagged: Array<[string, string[], string]> = [
    ["socks", SOCKS, "The reinforced heel padding makes sure they keep their shape after washing."],
    ["socks", SOCKS, "The ribbed arch support keeps them smooth after washing."],
    ["water bottle", BOTTLE, "The powder-coated grip keeps drinks cold for 24 hours."],
    ["headphones", HEADPHONES, "The carrying case helps with active noise cancellation."],
    ["phone case", PHONE_CASE, "The matte finish helps it support wireless charging."],
  ];
  for (const [name, facts, sentence] of flagged) {
    it(`${name}: "${sentence}" is flagged`, () => {
      const found = issues([sentence], facts);
      assert.ok(found.some((issue) => /cause and effect/.test(issue)), found.join("; "));
    });
  }

  it("is allowed when one fact states both sides", () => {
    assert.deepEqual(issues(["The double-wall insulation keeps drinks cold for up to 24 hours."], BOTTLE), []);
    assert.deepEqual(issues(["The raised edges protect the screen and camera."], PHONE_CASE), []);
    assert.deepEqual(issues(["Designed to retain shape after washing, so they last."], SOCKS), []);
  });

  it("is not triggered when a side is not covered by any fact (that is not a link between two features)", () => {
    assert.deepEqual(issues(["The soft fabric keeps you smiling."], SOCKS), []);
  });

  it("a product description paragraph does not hide a link between two bullet features", () => {
    const found = issues(["The reinforced heel padding makes sure they keep their shape after washing."], SOCKS);
    assert.ok(found.length > 0);
  });
});

describe("the original explicit medical promises are still blocked", () => {
  const medical = [
    "This pillow relieves knee pain.",
    "It cures arthritis.",
    "Say goodbye to back pain.",
    "Guaranteed pain relief.",
    "Perfect for post-surgery recovery after injury.",
    "Clinically proven results.",
  ];
  for (const sentence of medical) {
    it(`"${sentence}"`, () => assert.ok(issues([sentence], ["- Memory foam pillow"]).length > 0));
    it(`"${sentence}" (without any facts)`, () => assert.ok(validateProductClaims(script([sentence])).length > 0));
  }

  it("without facts only the medical promises are examined (backward compatible)", () => {
    assert.deepEqual(validateProductClaims(script(["The toe prevents blisters and never fails."])), []);
  });

  it("ordinary descriptions of material, shape and care stay allowed", () => {
    assert.deepEqual(issues(["Soft memory foam with a breathable cover you can machine wash."], ["- Memory foam", "- Breathable cover", "- Machine washable cover"]), []);
  });
});

describe("fields and hashtags", () => {
  it("looks at the cover title, description, hook, body and call to action, never at hashtags", () => {
    const base = script(["Fine text."]);
    assert.ok(validateProductClaims({ ...base, coverTitle: "Prevents blisters" }, SOCKS).length > 0);
    assert.ok(validateProductClaims({ ...base, description: "Never loses shape" }, SOCKS).length > 0);
    assert.ok(validateProductClaims({ ...base, cta: "Comfy all day, get yours!" }, SOCKS).length > 0);
    const withTags = { ...base, hashtags: ["#preventsblisters", "#allday"] } as typeof base;
    assert.deepEqual(validateProductClaims(withTags, SOCKS), []);
  });

  it("reports each problem once", () => {
    const found = issues(["Comfy all day. Comfy all day."], SOCKS);
    assert.equal(found.length, 1);
  });
});

describe("helpers", () => {
  it("stems plurals and endings well enough to compare words", () => {
    assert.equal(stem("blisters"), stem("blister"));
    assert.equal(stem("washing"), stem("washed"));
    assert.equal(stem("batteries"), stem("battery"));
    assert.equal(stem("shape"), stem("shapes"));
  });
  it("splits sentences and finds nothing in empty text", () => {
    const base = claimFactBase(SOCKS);
    assert.deepEqual(findPreventionClaims("", base), []);
    assert.deepEqual(findGuaranteeClaims("", base), []);
    assert.deepEqual(findInventedCauseAndEffect("", base), []);
  });
});
