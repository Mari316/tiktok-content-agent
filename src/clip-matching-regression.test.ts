import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  INTENT_BONUS_MAX,
  INTENT_MISMATCH_MAX,
  UNRELIABLE_PENALTY,
  descriptionConfidence,
  intentBonus,
  sentenceIntent,
  type ClipLike,
} from "./clip-matching.js";

type Fixture = { productName: string; sentences: string[]; clips: Array<ClipLike & { action: string }> };

// Real sentences and real Vision descriptions of the three test products (no media).
function load(product: string): Fixture {
  return JSON.parse(readFileSync(path.resolve("src", "fixtures", `matching-${product}.json`), "utf8")) as Fixture;
}

function matrix(fixture: Fixture): number[][] {
  return fixture.sentences.map((sentence, index) => {
    const intent = sentenceIntent(sentence, index, fixture.sentences.length, fixture.productName);
    return fixture.clips.map((clip) => intentBonus(intent, clip));
  });
}

const products = ["moroccanoil", "kneepillow", "iceteamaker"];

describe("semantic bonus keeps its safety limits on every real product", () => {
  for (const product of products) {
    const fixture = load(product);
    it(`${product}: bounded, and unreliable descriptions never get a bonus`, () => {
      const rows = matrix(fixture);
      rows.forEach((bonuses) =>
        bonuses.forEach((value, clipIndex) => {
          assert.ok(value <= INTENT_BONUS_MAX + 1e-9 && value >= -Math.max(INTENT_MISMATCH_MAX, UNRELIABLE_PENALTY) - 1e-9);
          const confidence = descriptionConfidence(fixture.clips[clipIndex]);
          if (confidence === "none") assert.equal(value, -UNRELIABLE_PENALTY);
          if (confidence === "low") assert.equal(value, 0);
        }),
      );
    });

    it(`${product}: sentences about scent or sound do not favor any clip`, () => {
      fixture.sentences.forEach((sentence, index) => {
        const intent = sentenceIntent(sentence, index, fixture.sentences.length, fixture.productName);
        if (intent.visualizable) return;
        for (const clip of fixture.clips) {
          const value = intentBonus(intent, clip);
          assert.ok(value === 0 || value === -UNRELIABLE_PENALTY, sentence);
        }
      });
    });
  }
});

describe("KneePillow: nearly identical clips are not given false preferences", () => {
  it("every clip gets the same bonus for every sentence", () => {
    for (const bonuses of matrix(load("kneepillow"))) {
      assert.equal(new Set(bonuses).size, 1);
    }
  });

  it("a material sentence is not matched by clips that only show use", () => {
    const fixture = load("kneepillow");
    const rows = matrix(fixture);
    fixture.sentences.forEach((sentence, index) => {
      if (/memory foam|ice silk cover/.test(sentence)) assert.ok(rows[index].every((value) => value <= 0), sentence);
    });
  });
});

describe("Moroccanoil: a visible label or brand name is preferred for brand sentences", () => {
  const fixture = load("moroccanoil");
  const rows = matrix(fixture);
  const labelled = (clip: ClipLike & { action: string }) => /label|brand name/i.test(clip.action);

  it("a sentence that only names the product does not make labelled clips scarce", () => {
    const index = fixture.sentences.findIndex((sentence) => /^Lumi.re du Jour is a floral/.test(sentence));
    assert.ok(rows[index].every((value) => value === 0));
  });

  it("has clips that really mention a label or brand name", () => {
    assert.ok(fixture.clips.some(labelled));
  });

  it("the closing call to action favors labelled clips", () => {
    fixture.sentences.forEach((sentence, index) => {
      if (!/^Try this fragrance/.test(sentence)) return;
      const best = Math.max(...rows[index]);
      assert.ok(best > 0, sentence);
      fixture.clips.forEach((clip, clipIndex) => {
        if (rows[index][clipIndex] === best) assert.ok(labelled(clip), `${sentence} -> ${clip.action}`);
      });
    });
  });

  it("clips that only repeat the product name get less than clips with a visible label", () => {
    const index = fixture.sentences.findIndex((sentence) => /^Try this fragrance/.test(sentence));
    const best = Math.max(...rows[index]);
    fixture.clips.forEach((clip, clipIndex) => {
      if (!labelled(clip) && /Moroccanoil/.test(clip.action)) assert.ok(rows[index][clipIndex] < best, clip.action);
    });
  });
});

describe("Iced Tea Maker: actions that fit the sentence win, broken descriptions lose", () => {
  const fixture = load("iceteamaker");
  const rows = matrix(fixture);
  const buttonSentence = fixture.sentences.findIndex((sentence) => /push-button/i.test(sentence));
  const placeholder = fixture.clips.findIndex((clip) => descriptionConfidence(clip) === "none");

  it("finds the push-button sentence and the clip with a broken description", () => {
    assert.ok(buttonSentence >= 0);
    assert.ok(placeholder >= 0);
    assert.match(fixture.clips[placeholder].action, /factual visual description/);
  });

  it("clips showing a button or the control panel beat pouring clips for the push-button sentence", () => {
    const row = rows[buttonSentence];
    const pressing = fixture.clips.map((c, i) => ({ c, i })).filter(({ c }) => /button/i.test(c.action));
    const pouring = fixture.clips.map((c, i) => ({ c, i })).filter(({ c }) => /pour/i.test(c.action));
    assert.ok(pressing.length > 0 && pouring.length > 0);
    for (const press of pressing) for (const pour of pouring) assert.ok(row[press.i] > row[pour.i]);
  });

  it("the clip with a placeholder description has the lowest bonus for every sentence", () => {
    for (const row of rows) {
      assert.equal(row[placeholder], -UNRELIABLE_PENALTY);
      assert.equal(row[placeholder], Math.min(...row));
    }
  });

  it("a doubtful or generic description such as 'tea leaves' never gets a positive bonus", () => {
    const leaves = fixture.clips.findIndex((clip) => /tea leaves/i.test(clip.action));
    assert.ok(leaves >= 0);
    for (const row of rows) assert.ok(row[leaves] <= 0);
  });
});
