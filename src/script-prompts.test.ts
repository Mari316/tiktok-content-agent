import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  baseUserPrompt,
  lengthPlan,
  productClaimSources,
  relaxRange,
} from "./script-prompts.js";

type GoldenCase = {
  id: string;
  product: string;
  features: string[];
  duration: number;
  range: { min: number; max: number; midpoint: number };
  prompt: string;
  claimSources: { factualDetails: string[]; manufacturerBenefits: string[] };
  relaxed: { min: number; max: number; midpoint: number };
  lengthPlan: string[];
};

// Captured from generate-script.ts before the prompt builders were moved out of it.
// These prompts drive the working `new` script mode, so they must never change silently.
const golden = JSON.parse(
  readFileSync(path.resolve("src", "script-prompts.golden.json"), "utf8"),
) as GoldenCase[];

describe("script prompts (mode new) stay identical to the captured originals", () => {
  for (const c of golden) {
    it(`${c.id}, ${c.range.midpoint} words`, () => {
      assert.equal(baseUserPrompt(c.product, c.features, c.duration, c.range), c.prompt);
      assert.deepEqual(productClaimSources(c.features), c.claimSources);
      assert.deepEqual(relaxRange(c.range), c.relaxed);
      assert.deepEqual(lengthPlan(c.range.midpoint), c.lengthPlan);
    });
  }

  it("covers both products", () => {
    assert.equal(golden.length, 6);
    assert.deepEqual([...new Set(golden.map((c) => c.id))], ["kneepillow", "moroccanoil"]);
  });
});

describe("productClaimSources", () => {
  it("keeps manufacturer benefit claims out of the factual details", () => {
    const result = productClaimSources([
      "Verified product specifications:",
      "- Memory foam filling",
      "Manufacturer-reported benefits requiring careful claim review:",
      "- Pressure-relieving support",
    ]);
    assert.deepEqual(result.factualDetails, ["- Memory foam filling"]);
    assert.deepEqual(result.manufacturerBenefits, ["- Pressure-relieving support"]);
  });
});
