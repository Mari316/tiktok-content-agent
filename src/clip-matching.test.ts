import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  INTENT_BONUS_MAX,
  INTENT_MISMATCH_MAX,
  UNRELIABLE_PENALTY,
  buildMatchReport,
  clipSignals,
  descriptionConfidence,
  intentBonus,
  intentMatch,
  sentenceIntent,
  verdict,
} from "./clip-matching.js";

const pillow = "TranquilMoments Knee Pillow";
const perfume = "Moroccanoil Lumière du Jour Eau de Parfum";

describe("sentenceIntent", () => {
  it("asks the product itself for the first and the last sentence", () => {
    const first = sentenceIntent("Watch how this pillow fits perfectly between your thighs and calves.", 0, 6, pillow);
    assert.ok(first.kinds.includes("product") && first.kinds.includes("in_use"));
    const last = sentenceIntent("Get your TranquilMoments Knee Pillow now!", 5, 6, pillow);
    assert.deepEqual(last.kinds.sort(), ["branding", "product"]);
    assert.equal(last.visualizable, true);
  });

  it("recognizes materials and details from the words of the sentence", () => {
    assert.deepEqual(sentenceIntent("The ice silk cover is smooth and breathable, keeping you cool.", 3, 6, pillow).kinds, ["material"]);
    assert.ok(sentenceIntent("It has a removable cover with a hidden zipper.", 2, 6, pillow).kinds.includes("detail"));
  });

  it("falls back to the product for sentences with no visual cue", () => {
    assert.deepEqual(sentenceIntent("The heart-shaped design is so comfortable.", 1, 6, pillow).kinds, ["product"]);
  });

  it("marks sentences about scent and notes as not visualizable, except first and last", () => {
    assert.equal(sentenceIntent("Top notes include rock salt and juniper, middle notes orange flower.", 3, 6, perfume).visualizable, false);
    assert.equal(sentenceIntent("Have you ever smelled a Mediterranean dawn?", 0, 6, perfume).visualizable, true);
    assert.equal(sentenceIntent("Try this fragrance for a morning of luxury, in the orange cart below!", 5, 6, perfume).visualizable, true);
  });

  it("works for other products without special cases", () => {
    const tea = "Iced Tea Maker";
    assert.ok(sentenceIntent("The lid snaps shut with a leak-proof seal.", 2, 5, tea).kinds.includes("detail"));
    assert.ok(sentenceIntent("It ships in a compact gift box.", 3, 5, tea).kinds.includes("packaging"));
  });
});

describe("clipSignals", () => {
  it("reads real analysis texts", () => {
    const box = clipSignals({ action: "showing the product in a box", actionType: "presentation" });
    assert.ok(box.kinds.has("packaging") && box.kinds.has("product"));
    assert.equal(box.informative, true);

    const bottle = clipSignals({ action: "A hand holding a perfume bottle", actionType: "presentation" });
    assert.deepEqual([...bottle.kinds], ["product"]);
    assert.equal(bottle.informative, false);

    const lying = clipSignals({ action: "A person is lying on a bed with a knee pillow between their knees.", actionType: "product_usage" });
    assert.ok(lying.kinds.has("in_use"));
    assert.ok(lying.kinds.has("product"), "a product in use is also a product shot");
  });

  it("treats detail_reveal as informative", () => {
    assert.equal(clipSignals({ action: "showing it", actionType: "detail_reveal" }).informative, true);
  });

  it("does not take the product name in a description as proof that a brand is visible", () => {
    // The Vision prompt contains the product name, so descriptions repeat it.
    const named = clipSignals({ action: "A hand holding a Moroccanoil Lumiere du Jour bottle", actionType: "presentation" });
    assert.equal(named.kinds.has("branding"), false);
    assert.equal(clipSignals({ action: "A hand points at the HomeCraft Iced Tea & Coffee Maker." }).kinds.has("branding"), false);
  });

  it("recognizes a visible brand only from label-like words", () => {
    assert.ok(clipSignals({ action: "Close view of the label with the brand logo", actionType: "detail_reveal" }).kinds.has("branding"));
    assert.ok(clipSignals({ action: "The box shows printed lettering on the front", actionType: "presentation" }).kinds.has("branding"));
  });
});

describe("intentMatch and verdict", () => {
  const material = { kinds: ["material" as const], visualizable: true };

  it("is 1 for a fit, 0 for no overlap and neutral when the sentence cannot be shown", () => {
    assert.equal(intentMatch(material, clipSignals({ action: "close view of the fabric cover" })), 1);
    assert.equal(intentMatch(material, clipSignals({ action: "a person lying down", actionType: "product_usage" })), 0);
    assert.equal(intentMatch({ kinds: ["product"], visualizable: false }, clipSignals({ action: "x" })), 0.5);
  });

  it("weights the first wish more than the others", () => {
    const intent = { kinds: ["material" as const, "product" as const], visualizable: true };
    const onlyProduct = intentMatch(intent, { kinds: new Set(["product" as const]), informative: false });
    const onlyMaterial = intentMatch(intent, { kinds: new Set(["material" as const]), informative: true });
    assert.ok(onlyMaterial > onlyProduct);
  });

  it("labels results", () => {
    assert.equal(verdict(1, true), "good");
    assert.equal(verdict(0.3, true), "weak");
    assert.equal(verdict(0, true), "none");
    assert.equal(verdict(0.5, false), "n/a");
  });
});

describe("buildMatchReport", () => {
  const analysis = [
    { sourceVideo: "a.mov", startSeconds: 0, durationSeconds: 3.5, action: "A person is lying on a bed with a pillow.", actionType: "product_usage" },
    { sourceVideo: "a.mov", startSeconds: 4, durationSeconds: 3.5, action: "A person is lying on a bed with a pillow.", actionType: "product_usage" },
  ];
  const shots = [
    { sourceVideo: "a.mov", sourceStartSeconds: 0.7, durationSeconds: 2, narration: "Watch how this pillow fits between your knees." },
    { sourceVideo: "a.mov", sourceStartSeconds: 4.5, durationSeconds: 2, narration: "The ice silk cover is smooth and breathable." },
    { sourceVideo: "a.mov", sourceStartSeconds: 9, durationSeconds: 2, narration: "Get your pillow now!" },
  ];

  it("maps shots to clips by source and time and reports the footage gap", () => {
    const report = buildMatchReport(shots, analysis, "Knee Pillow");
    assert.equal(report.rows.length, 3);
    assert.equal(report.rows[0].verdict, "good");
    assert.equal(report.rows[1].verdict, "none");
    assert.equal(report.rows[2].clipAction, "(clip not found in analysis)");
    assert.equal(report.gaps.some((gap) => gap.suggestion.includes("material")), true);
    assert.deepEqual(report.distinctKinds, ["product", "in_use"]);
    assert.equal(report.totalClips, 2);
  });

  it("reports no gap when some clip fits every sentence", () => {
    const rich = [...analysis, { sourceVideo: "b.mov", startSeconds: 0, durationSeconds: 3.5, action: "close-up of the silk cover fabric", actionType: "detail_reveal" }];
    const report = buildMatchReport(shots.slice(0, 2), rich, "Knee Pillow");
    assert.equal(report.gaps.length, 0);
  });
});

describe("descriptionConfidence", () => {
  it("treats missing, empty, echoed or tiny descriptions as none", () => {
    for (const action of [undefined, "", "   ", "N/A", "unknown", "unclear", "string", "x y", "ok", "brief factual visual description", "Brief Factual Visual Description."]) {
      assert.equal(descriptionConfidence({ action }), "none", String(action));
    }
    assert.equal(descriptionConfidence({} as never), "none");
    assert.equal(descriptionConfidence({ action: 42 as never }), "none");
  });

  it("treats generic product shots and unspecific action types as low", () => {
    assert.equal(descriptionConfidence({ action: "A hand holding a perfume bottle", actionType: "presentation" }), "low");
    assert.equal(descriptionConfidence({ action: "A person walks across the room quickly", actionType: "transition" }), "low");
    assert.equal(descriptionConfidence({ action: "A person walks across the room quickly", actionType: "other" }), "low");
  });

  it("treats a description with a specific cue as ok", () => {
    assert.equal(descriptionConfidence({ action: "A hand is pressing a button on the machine", actionType: "product_usage" }), "ok");
    assert.equal(descriptionConfidence({ action: "showing the product in a box", actionType: "presentation" }), "ok");
  });
});

describe("intentBonus", () => {
  const buttonIntent = { kinds: ["detail" as const], visualizable: true, strict: true };
  const good = { action: "A hand is pressing a button on the machine", actionType: "product_usage" };
  const miss = { action: "A hand is pouring water from a pitcher into the maker", actionType: "product_usage" };

  it("rewards a fit and mildly penalizes a miss, within the limits", () => {
    assert.equal(intentBonus(buttonIntent, good), INTENT_BONUS_MAX);
    assert.equal(intentBonus(buttonIntent, miss), -INTENT_MISMATCH_MAX);
    assert.ok(INTENT_BONUS_MAX <= 2 && INTENT_MISMATCH_MAX < INTENT_BONUS_MAX);
  });

  it("an unusable description is always rated below a clip that is known not to fit", () => {
    assert.ok(UNRELIABLE_PENALTY > INTENT_MISMATCH_MAX);
    assert.ok(intentBonus(buttonIntent, { action: "brief factual visual description" }) < intentBonus(buttonIntent, miss));
  });

  it("only rates a miss down when the sentence itself names something visible", () => {
    const soft = { kinds: ["branding" as const, "product" as const], visualizable: true, strict: false };
    assert.equal(intentBonus(soft, miss), 0);
    assert.equal(intentBonus(soft, { action: "Close view of the label with the brand logo", actionType: "detail_reveal" }), INTENT_BONUS_MAX);
  });

  it("asking only for the product prefers no clip", () => {
    const onlyProduct = { kinds: ["product" as const], visualizable: true, strict: false };
    assert.equal(intentBonus(onlyProduct, good), 0);
    assert.equal(intentBonus(onlyProduct, miss), 0);
  });

  it("never gives a positive bonus to invalid or generic descriptions", () => {
    const intent = { kinds: ["product" as const], visualizable: true };
    for (const clip of [{}, { action: "" }, { action: "brief factual visual description" }, { action: "unknown" }]) {
      assert.ok(intentBonus(intent, clip as never) <= 0);
      assert.equal(intentBonus(intent, clip as never), -UNRELIABLE_PENALTY);
    }
    assert.equal(intentBonus(intent, { action: "A hand holding a perfume bottle", actionType: "presentation" }), 0);
  });

  it("does not favor any clip for sentences a camera cannot show", () => {
    assert.equal(intentBonus({ kinds: ["product"], visualizable: false }, good), 0);
  });
});
