import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CUES,
  CUE_NAMES,
  bestCeiling,
  confirmationFor,
  getCue,
  isCueName,
  maxAutomaticConfidence,
} from "./visual-cues.js";

describe("visual cue registry", () => {
  it("has unique names, a neutral question and a tier for every cue", () => {
    assert.equal(new Set(CUE_NAMES).size, CUES.length);
    for (const cue of CUES) {
      assert.ok(cue.question.length > 20, cue.name);
      assert.ok(["reliable", "uncertain", "untrusted"].includes(cue.tier), cue.name);
      assert.ok(!/script|ad |advert/i.test(cue.question), `${cue.name} must not lead the model`);
    }
  });

  it("is generic: no cue is tied to one product", () => {
    for (const cue of CUES) {
      assert.ok(!/tea|coffee|pillow|perfume|knee|maker/i.test(cue.name), cue.name);
    }
  });

  it("is read-only", () => {
    assert.ok(Object.isFrozen(CUES));
    assert.ok(Object.isFrozen(CUE_NAMES));
  });

  it("knows the names it accepts", () => {
    assert.equal(isCueName("liquid_pouring"), true);
    assert.equal(isCueName("teleport"), false);
    assert.equal(isCueName(3), false);
    assert.throws(() => getCue("teleport" as never), /Unknown visual cue/);
  });
});

describe("trust tiers follow the measurements", () => {
  it("pouring was a reliable positive signal", () => {
    const cue = getCue("liquid_pouring");
    assert.equal(cue.tier, "reliable");
    assert.equal(cue.evidence?.falseAlarms, 0);
  });

  it("loose material is uncertain: the full-footage run gave a false yes and missed the real scoop", () => {
    const cue = getCue("loose_material_or_spoon");
    assert.equal(cue.tier, "uncertain");
    assert.equal(maxAutomaticConfidence("loose_material_or_spoon"), "likely");
    assert.match(cue.evidence?.note ?? "", /T1-e/);
  });

  it("paper tea bags and similar items gave false alarms, so they need confirmation", () => {
    const cue = getCue("item_placed_in_container");
    assert.equal(cue.tier, "uncertain");
    assert.ok((cue.evidence?.falseAlarms ?? 0) > 0);
  });

  it("button presses are never trusted: the model answered yes almost everywhere", () => {
    const cue = getCue("button_pressed");
    assert.equal(cue.tier, "untrusted");
    assert.ok((cue.evidence?.falseAlarms ?? 0) >= 10);
  });

  it("cues that were never measured are uncertain, not reliable", () => {
    const unmeasured = CUES.filter((cue) => cue.evidence === null);
    assert.ok(unmeasured.length >= 4);
    for (const cue of unmeasured) assert.equal(cue.tier, "uncertain", cue.name);
  });

  it("only measured cues can be reliable", () => {
    for (const cue of CUES) if (cue.tier === "reliable") assert.ok(cue.evidence, cue.name);
  });

  it("evidence numbers are consistent", () => {
    for (const cue of CUES) {
      if (!cue.evidence) continue;
      assert.ok(cue.evidence.found <= cue.evidence.positives, cue.name);
      assert.ok(cue.evidence.falseAlarms <= cue.evidence.negatives, cue.name);
      assert.ok(cue.evidence.source.length > 0 && cue.evidence.note.length > 0);
    }
  });
});

describe("what the system may conclude by itself", () => {
  it("maps tiers to confirmation and confidence ceilings", () => {
    assert.equal(confirmationFor("reliable"), "none");
    assert.equal(confirmationFor("uncertain"), "second-frame");
    assert.equal(confirmationFor("untrusted"), "human");
    assert.equal(maxAutomaticConfidence("liquid_pouring"), "confirmed");
    assert.equal(maxAutomaticConfidence("item_placed_in_container"), "likely");
    assert.equal(maxAutomaticConfidence("button_pressed"), "unverified");
  });

  it("a button press can never be confirmed, however many alternatives are untrusted", () => {
    assert.equal(bestCeiling(["button_pressed"]), "unverified");
    assert.equal(bestCeiling(["button_pressed", "button_pressed"]), "unverified");
  });

  it("alternative cues take the best ceiling, and no cues means no ceiling", () => {
    assert.equal(bestCeiling(["button_pressed", "item_placed_in_container"]), "likely");
    assert.equal(bestCeiling(["item_placed_in_container", "loose_material_or_spoon"]), "likely");
    assert.equal(bestCeiling(["liquid_pouring", "loose_material_or_spoon"]), "confirmed");
    assert.equal(bestCeiling([]), null);
  });
});
