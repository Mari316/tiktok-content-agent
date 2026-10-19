import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildFullNarration,
  countWords,
  findUnsupportedPraise,
  hasEllipsis,
  mentionsProduct,
  ngramOverlap,
  parseAndValidateScript,
  revisionInstructions,
  spokenTextMatches,
  wordAdjustmentFromMidpoint,
  wordRange,
} from "./script-validation.js";

function words(count: number, prefix = "word"): string {
  return Array.from({ length: count }, (_, index) => `${prefix}${index + 1}`).join(
    " ",
  );
}

function validParts(rangeMin: number) {
  const hook = `${words(8, "hook")} wait until you see this mug`;
  const body = words(Math.max(rangeMin - countWords(hook) - 6, 8), "body");
  const cta = "tap the shop bag if you want one";
  return { hook, body, cta };
}

describe("wordRange", () => {
  it("uses 154–173 WPM for a 20 second video", () => {
    assert.deepEqual(wordRange(20), { min: 51, max: 58, midpoint: 55 });
  });

  it("uses a 68-word midpoint for a 25 second video", () => {
    assert.deepEqual(wordRange(25), { min: 64, max: 72, midpoint: 68 });
  });
});

describe("wordAdjustmentFromMidpoint", () => {
  it("asks to add words when the draft is short of the midpoint", () => {
    assert.deepEqual(wordAdjustmentFromMidpoint(44, 70), { add: 26, remove: 0 });
  });

  it("asks to remove words when the draft is over the midpoint", () => {
    assert.deepEqual(wordAdjustmentFromMidpoint(79, 70), { add: 0, remove: 9 });
  });
});

describe("revisionInstructions", () => {
  const range = wordRange(25);

  it("tells the model exactly how many words to add to reach the midpoint", () => {
    const text = revisionInstructions(
      [`Narration is too short: 44 words. Required range is ${range.min}–${range.max} words.`],
      { hook: words(10, "hook"), body: words(24, "body"), cta: words(10, "cta") },
      range,
    );
    assert.match(
      text,
      new RegExp(
        `Add exactly ${range.midpoint - 44} words across hook, body, and cta so the assembled narration has ${range.midpoint} words`,
      ),
    );
    assert.match(text, new RegExp(`${range.min}–${range.max}`));
    assert.match(text, /Previous script:/);
  });

  it("tells the model exactly how many words to remove to reach the midpoint", () => {
    const text = revisionInstructions(
      [`Narration is too long: 79 words. Required range is ${range.min}–${range.max} words.`],
      { hook: words(20, "hook"), body: words(39, "body"), cta: words(20, "cta") },
      range,
    );
    assert.match(
      text,
      new RegExp(
        `Remove exactly ${79 - range.midpoint} words from hook, body, and cta so the assembled narration has ${range.midpoint} words`,
      ),
    );
  });
});

describe("buildFullNarration", () => {
  it("joins hook, body, and cta with single spaces", () => {
    assert.equal(
      buildFullNarration("  Wait this mug. ", "Leak-proof lid.", " Tap the shop bag. "),
      "Wait this mug. Leak-proof lid. Tap the shop bag.",
    );
  });
});

describe("spokenTextMatches", () => {
  it("ignores insignificant punctuation and whitespace", () => {
    assert.equal(
      spokenTextMatches(
        "Wait, this mug? Leak-proof lid. Tap the shop bag!",
        "Wait this mug leak-proof lid tap the shop bag",
      ),
      true,
    );
  });

  it("ignores extra commas, quotes, and line breaks without changing words", () => {
    assert.equal(
      spokenTextMatches(
        "Don't skip this.\n\"Keeps drinks hot 6 hours,\" she said.",
        "don't skip this keeps drinks hot 6 hours she said",
      ),
      true,
    );
  });

  it("rejects different wording", () => {
    assert.equal(
      spokenTextMatches("wait until you see this mug", "check out this bottle"),
      false,
    );
  });

  it("rejects different word order", () => {
    assert.equal(
      spokenTextMatches("leak-proof lid keeps drinks hot", "keeps drinks hot leak-proof lid"),
      false,
    );
  });
});

describe("parseAndValidateScript", () => {
  const range = wordRange(20);

  it("fails when narration is too short", () => {
    const hook = "wait this mug";
    const body = "leak-proof lid";
    const cta = "tap the shop bag";
    const result = parseAndValidateScript(
      {
        coverTitle: "Travel mug",
        description: "Leak-proof lid.",
        hashtags: ["#mug", "#tiktokshop", "#travel", "#home", "#daily"],
        hook,
        body,
        cta,
      },
      range,
    );
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.ok(result.issues.some((issue) => issue.includes("too short")));
      assert.ok(
        result.issues.some((issue) => issue.includes(`${range.min}–${range.max}`)),
      );
    }
  });

  it("fails when narration is too long", () => {
    const hook = words(20, "hook");
    const body = words(40, "body");
    const cta = words(20, "cta");
    const result = parseAndValidateScript(
      {
        coverTitle: "Travel mug",
        description: "Leak-proof lid.",
        hashtags: ["#mug", "#tiktokshop", "#travel", "#home", "#daily"],
        hook,
        body,
        cta,
      },
      range,
    );
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.ok(result.issues.some((issue) => issue.includes("too long")));
      assert.ok(
        result.issues.some((issue) => issue.includes(`${range.min}–${range.max}`)),
      );
    }
  });

  it("fails when required fields are missing", () => {
    const result = parseAndValidateScript({}, range);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.ok(result.issues.some((issue) => issue.includes("coverTitle")));
      assert.ok(result.issues.some((issue) => issue.includes("description")));
      assert.ok(result.issues.some((issue) => issue.includes("hook")));
      assert.ok(result.issues.some((issue) => issue.includes("body")));
      assert.ok(result.issues.some((issue) => issue.includes("cta")));
      assert.ok(!result.issues.some((issue) => issue.includes("fullNarration")));
      assert.ok(result.issues.some((issue) => issue.includes("hashtags")));
    }
  });

  it("fails when hashtag count is not 5", () => {
    const parts = validParts(range.min);
    const result = parseAndValidateScript(
      {
        coverTitle: "Travel mug",
        description: "Leak-proof lid.",
        hashtags: ["#mug", "#tiktokshop"],
        ...parts,
      },
      range,
    );
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.ok(result.issues.some((issue) => issue.includes("exactly 5")));
    }
  });

  it("constructs fullNarration from hook, body, and cta when the model omits it", () => {
    const parts = validParts(range.min);
    const result = parseAndValidateScript(
      {
        coverTitle: "Travel mug",
        description: "Leak-proof lid.",
        hashtags: ["#mug", "#tiktokshop", "#travel", "#home", "#daily"],
        hook: parts.hook,
        body: parts.body,
        cta: parts.cta,
      },
      range,
    );
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(
        result.script.fullNarration,
        buildFullNarration(parts.hook, parts.body, parts.cta),
      );
      assert.equal(
        result.wordCount,
        countWords(result.script.fullNarration),
      );
    }
  });

  it("ignores a model-supplied fullNarration and uses the constructed text", () => {
    const parts = validParts(range.min);
    const result = parseAndValidateScript(
      {
        coverTitle: "Travel mug",
        description: "Leak-proof lid.",
        hashtags: ["#mug", "#tiktokshop", "#travel", "#home", "#daily"],
        hook: parts.hook,
        body: parts.body,
        cta: parts.cta,
        fullNarration: "this should be ignored completely",
      },
      range,
    );
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(
        result.script.fullNarration,
        buildFullNarration(parts.hook, parts.body, parts.cta),
      );
      assert.notEqual(result.script.fullNarration, "this should be ignored completely");
    }
  });

  it("accepts a successful in-range script", () => {
    const parts = validParts(range.min);
    const result = parseAndValidateScript(
      {
        coverTitle: "Travel mug",
        description: "Leak-proof lid, keeps drinks hot 6 hours.",
        hashtags: ["#mug", "#tiktokshop", "#travel", "#home", "#daily"],
        ...parts,
      },
      range,
    );
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.ok(result.wordCount >= range.min && result.wordCount <= range.max);
      assert.equal(result.script.hashtags.length, 5);
    }
  });
});

describe("ngramOverlap", () => {
  it("is 1 for identical text and 0 for unrelated text", () => {
    const text = "the heart shaped design molds to your body";
    assert.equal(ngramOverlap(text, text), 1);
    assert.equal(ngramOverlap(text, "completely different words appear in this sentence"), 0);
  });

  it("ignores punctuation and case and measures only shared phrases", () => {
    const value = ngramOverlap(
      "Memory foam keeps its shape, all night long.",
      "The memory foam keeps its shape and stays comfy.",
    );
    assert.ok(value > 0.3 && value < 0.8, String(value));
  });

  it("is 0 for text shorter than one n-gram", () => {
    assert.equal(ngramOverlap("two words", "two words here"), 0);
  });
});

describe("hasEllipsis", () => {
  it("detects three dots, longer runs and the ellipsis character", () => {
    assert.equal(hasEllipsis("morning of luxury... in the cart"), true);
    assert.equal(hasEllipsis("wait.... what"), true);
    assert.equal(hasEllipsis("wait\u2026 what"), true);
  });

  it("ignores ordinary punctuation", () => {
    assert.equal(hasEllipsis("Watch this. It is soft, light, and warm!"), false);
    assert.equal(hasEllipsis("Two dots.. are not an ellipsis"), false);
    assert.equal(hasEllipsis(""), false);
  });
});

describe("mentionsProduct", () => {
  const tea = "Iced Tea Maker";

  it("is not satisfied by one short word of the name", () => {
    assert.equal(mentionsProduct("This iced drink is so refreshing.", tea), false);
    assert.equal(mentionsProduct("Your maker of mornings.", tea), false);
    assert.equal(mentionsProduct("Make some tea today.", tea), false);
  });

  it("accepts a two-word piece of the name, in any case", () => {
    assert.equal(mentionsProduct("Make iced tea at home, fast.", tea), true);
    assert.equal(mentionsProduct("This TEA MAKER is simple.", tea), true);
  });

  it("accepts a brand or distinctive product word", () => {
    const name = "Moroccanoil Lumi\u00e8re du Jour Eau de Parfum";
    assert.equal(mentionsProduct("Moroccanoil nailed it.", name), true);
    assert.equal(mentionsProduct("Lumi\u00e8re du Jour is a floral eau de parfum.", name), true);
    assert.equal(mentionsProduct("The Lumiere du Jour scent.", name), true);
    assert.equal(mentionsProduct("Try this fragrance for a morning of luxury.", name), false);
    assert.equal(mentionsProduct("Get your TranquilMoments Knee Pillow now!", "TranquilMoments Knee Pillow"), true);
  });

  it("does not accept generic marketing words or an empty name", () => {
    assert.equal(mentionsProduct("A professional premium experience.", "Professional Premium Set"), false);
    assert.equal(mentionsProduct("Anything.", ""), true);
  });
});

describe("findUnsupportedPraise", () => {
  const facts = "Floral eau de parfum\nSoft blonde woods";

  it("reports unsupported superlatives and comparisons", () => {
    const found = findUnsupportedPraise("A UNIQUE scent, unlike typical floral perfumes. It fits perfectly.", facts);
    assert.deepEqual(found, ["unique", "perfect", "unlike other products"]);
  });

  it("allows ordinary emotional and selling language", () => {
    const text = "You will love this lush, warm, luxurious scent. Honestly stunning, so soft! Grab it today.";
    assert.deepEqual(findUnsupportedPraise(text, facts), []);
  });

  it("does not report words the product facts themselves contain", () => {
    assert.deepEqual(findUnsupportedPraise("The best size for travel.", "Best-selling travel size"), []);
  });

  it("matches whole words only", () => {
    assert.deepEqual(findUnsupportedPraise("A uniquely soft pillow, best-in-class? no, bestow joy.", facts), ["best"]);
  });

  it("reports absolute promises", () => {
    assert.deepEqual(findUnsupportedPraise("Guaranteed to work, 100% of the time.", facts), ["guaranteed", "100%"]);
  });
});
