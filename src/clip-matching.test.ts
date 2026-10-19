import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildMatchReport,
  clipSignals,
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
    const box = clipSignals({ action: "showing the product in a box", actionType: "presentation" }, perfume);
    assert.ok(box.kinds.has("packaging") && box.kinds.has("product"));
    assert.equal(box.informative, true);

    const bottle = clipSignals({ action: "A hand holding a perfume bottle", actionType: "presentation" }, perfume);
    assert.deepEqual([...bottle.kinds], ["product"]);
    assert.equal(bottle.informative, false);

    const lying = clipSignals({ action: "A person is lying on a bed with a knee pillow between their knees.", actionType: "product_usage" }, pillow);
    assert.ok(lying.kinds.has("in_use"));
    assert.ok(lying.kinds.has("product"), "a product in use is also a product shot");
  });

  it("treats detail_reveal as informative and finds the product name as branding", () => {
    assert.equal(clipSignals({ action: "showing it", actionType: "detail_reveal" }).informative, true);
    assert.ok(clipSignals({ action: "A hand holding a Moroccanoil bottle" }, perfume).kinds.has("branding"));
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
