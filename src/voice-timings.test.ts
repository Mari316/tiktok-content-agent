import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { VOICE_TIMINGS_FORMAT, countWords, mapTimingsToSentences, splitVoiceSentences, timingsForNarration, type VoiceTimings } from "./voice-timings.js";

const NARRATION = "Ever wished you could make tea? It brews up to 3 quarts, perfect for gatherings. Grab yours now!";
const timings = (): VoiceTimings => ({
  format: VOICE_TIMINGS_FORMAT,
  voiceId: "af_heart",
  speed: 1,
  sentenceGapSeconds: 0.05,
  sampleRate: 24000,
  totalSeconds: 9,
  sentences: [
    { index: 0, text: "Ever wished you could make tea?", words: 6, startSeconds: 0, endSeconds: 3 },
    { index: 1, text: "It brews up to 3 quarts, perfect for gatherings.", words: 9, startSeconds: 3.05, endSeconds: 7 },
    { index: 2, text: "Grab yours now!", words: 3, startSeconds: 7.05, endSeconds: 9 },
  ],
});

describe("splitting sentences for the voice", () => {
  it("cuts after . ! or ? followed by white space, keeping the words exactly", () => {
    assert.deepEqual(splitVoiceSentences(NARRATION), ["Ever wished you could make tea?", "It brews up to 3 quarts, perfect for gatherings.", "Grab yours now!"]);
    assert.equal(splitVoiceSentences(NARRATION).join(" "), NARRATION);
  });

  it("keeps decimals and a missing final stop intact, and handles one sentence or none", () => {
    assert.deepEqual(splitVoiceSentences("It holds 3.5 quarts. Done"), ["It holds 3.5 quarts.", "Done"]);
    assert.deepEqual(splitVoiceSentences("Only one sentence"), ["Only one sentence"]);
    assert.deepEqual(splitVoiceSentences("  \n "), []);
    assert.deepEqual(splitVoiceSentences("Wow!!  Really?!   Yes."), ["Wow!!", "Really?!", "Yes."]);
  });

  it("counts words like the planner does", () => {
    assert.equal(countWords("  a  b c "), 3);
    assert.equal(countWords(""), 0);
  });
});

describe("validating stored timings", () => {
  it("accepts complete timings that cover exactly the narration", () => {
    assert.ok(timingsForNarration(timings(), NARRATION));
  });

  it("accepts a different sentence split of the same words (the planner may split differently)", () => {
    const t = timings();
    t.sentences = [
      { index: 0, text: "Ever wished you could make tea? It brews up to 3 quarts, perfect for gatherings.", words: 15, startSeconds: 0, endSeconds: 7 },
      { index: 1, text: "Grab yours now!", words: 3, startSeconds: 7.05, endSeconds: 9 },
    ];
    assert.ok(timingsForNarration(t, NARRATION));
  });

  it("rejects timings of other words, wrong word counts, overlaps, gaps in order and bad formats", () => {
    assert.equal(timingsForNarration(timings(), NARRATION + " Extra words here."), undefined);
    const wrongCount = timings();
    wrongCount.sentences[1].words = 8;
    assert.equal(timingsForNarration(wrongCount, NARRATION), undefined);
    const overlap = timings();
    overlap.sentences[1].startSeconds = 2.9;
    assert.equal(timingsForNarration(overlap, NARRATION), undefined);
    const backwards = timings();
    backwards.sentences[2].endSeconds = backwards.sentences[2].startSeconds;
    assert.equal(timingsForNarration(backwards, NARRATION), undefined);
    const beyond = timings();
    beyond.totalSeconds = 8;
    assert.equal(timingsForNarration(beyond, NARRATION), undefined);
    const wrongIndex = timings();
    wrongIndex.sentences[1].index = 5;
    assert.equal(timingsForNarration(wrongIndex, NARRATION), undefined);
    for (const bad of [null, undefined, {}, { ...timings(), format: "other" }, { ...timings(), sentences: [] }, { ...timings(), totalSeconds: 0 }, { ...timings(), voiceId: 3 }]) {
      assert.equal(timingsForNarration(bad, NARRATION), undefined);
    }
  });

  it("ignores case and punctuation when comparing words", () => {
    assert.ok(timingsForNarration(timings(), NARRATION.toLowerCase().replace(/[.,!?]/g, "")));
  });
});

describe("placing the planner's sentences in the voice", () => {
  const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;

  it("uses the voiced sentence times when both cut the text the same way", () => {
    const spans = mapTimingsToSentences(timings(), splitVoiceSentences(NARRATION))!;
    assert.equal(spans.length, 3);
    // gaps (3 -> 3.05 and 7 -> 7.05) are split in the middle, so the spans touch
    assert.ok(near(spans[0].start, 0) && near(spans[0].end, 3.025));
    assert.ok(near(spans[1].start, 3.025) && near(spans[1].end, 7.025));
    assert.ok(near(spans[2].start, 7.025) && near(spans[2].end, 9));
  });

  it("places words evenly when the planner cuts the text differently", () => {
    const t = timings();
    // one planner sentence that holds the first voiced sentence and half of the second
    const planner = ["Ever wished you could make tea? It brews up to 3 quarts,", "perfect for gatherings. Grab yours now!"];
    assert.equal(planner.map(countWords).join(), "12,6");
    const spans = mapTimingsToSentences(t, planner)!;
    // the 12th word is the 6th of the 9 words of voiced sentence 2 (3.05 .. 7); the next word starts where it ends
    const fourthEnd = 3.05 + ((7 - 3.05) * 6) / 9;
    const nextStart = 3.05 + ((7 - 3.05) * 6) / 9;
    assert.ok(near(spans[0].end, spans[1].start));
    assert.ok(Math.abs(spans[0].end - (fourthEnd + nextStart) / 2) < 1e-9);
    assert.ok(near(spans[0].start, 0) && near(spans[1].end, 9));
  });

  it("always covers the whole voice from the start to the end, in order", () => {
    const spans = mapTimingsToSentences(timings(), splitVoiceSentences(NARRATION))!;
    assert.equal(spans[0].start, 0);
    assert.equal(spans[spans.length - 1].end, timings().totalSeconds);
    spans.forEach((span, i) => {
      assert.ok(span.end > span.start);
      if (i > 0) assert.ok(near(span.start, spans[i - 1].end));
    });
  });

  it("refuses when the number of words differs or a sentence is empty", () => {
    assert.equal(mapTimingsToSentences(timings(), ["Just three words"]), undefined);
    assert.equal(mapTimingsToSentences(timings(), []), undefined);
    assert.equal(mapTimingsToSentences(timings(), [NARRATION, ""]), undefined);
  });
});
