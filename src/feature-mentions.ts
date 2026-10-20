// E2: a sentence that names a part of the product, or a property printed on it, without any action ("the smooth toe ...",
// "they are breathable ..."). Pure: no files, no AI, no product names.
//
// The vocabulary comes from the person's own labels (E1): a label names what is visible (its `part`, or its `object` when
// it has no part), and may record text printed on the packaging (`state` starting with "printed"). Nothing here lists
// parts, and nothing is learned from how footage looks.
//
//   part mention   a word of the sentence is the HEAD word (the last word) of a label's part: "reinforced heel padding" names
//                  the part "heel" only if a label says "heel"; a label "ribbed cuff" has the head word "cuff", so the
//                  sentence "the ribbed arch support ..." does not match it just because both say "ribbed".
//   claim mention  a word of the sentence is one of the words recorded as printed on the packaging. The printed text is a
//                  marketing claim: finding it on a label is never proof that the property is true (see intent-matching.ts).

import { contentWords } from "./facet-lexicon.js";
import type { Facets } from "./footage-labels.js";
import type { VisualIntent } from "./visual-intents.js";

// A rough stem for matching plurals: "toes" and "toe", "straps" and "strap". Not linguistic.
export function featureStem(word: string): string {
  const w = word.toLowerCase();
  if (w.length > 4 && w.endsWith("ies")) return `${w.slice(0, -3)}y`;
  if (w.length > 4 && /(?:ses|xes|ches|shes)$/.test(w)) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

const tokensOf = (text: string): string[] => text.toLowerCase().replace(/[’']/g, "").match(/[a-z0-9]+/g) ?? [];

// The head word of what a label shows: the last word of its part, or of its object when it names no part. Words that stand
// for the whole product (from its name) are not parts.
export function headWordOf(facets: Facets, productTerms: ReadonlySet<string> = new Set()): string | undefined {
  const phrase = facets.part ?? facets.object;
  const words = contentWords(phrase);
  const head = words[words.length - 1];
  if (!head) return undefined;
  const stem = featureStem(head);
  if ([...productTerms].some((term) => featureStem(term) === stem)) return undefined;
  return stem;
}

// The words a label records as printed on the packaging: its `state` written as "printed <words>".
export function printedWords(facets: Facets): string[] {
  const state = facets.state;
  if (!state || !/^printed\b/.test(state)) return [];
  return contentWords(state.replace(/^printed\s*/, "")).map(featureStem);
}

// What each word of the sentence is, by position: whitespace words, each possibly holding several tokens ("moisture-wicking").
function positionedStems(sentence: string): Array<{ index: number; stems: string[] }> {
  return sentence
    .split(/\s+/)
    .filter(Boolean)
    .map((word, index) => ({ index, stems: tokensOf(word).map(featureStem) }));
}

// The feature intents of one sentence that has no action of its own, given the facets of the labels that say something is
// present. They are the mentions the labels can speak to; whether footage exists for them is decided by the planner.
export function featureIntents(sentence: string, sentenceIndex: number, labels: Facets[], productTerms: ReadonlySet<string> = new Set()): VisualIntent[] {
  const heads = new Set(labels.map((facets) => headWordOf(facets, productTerms)).filter((head): head is string => !!head));
  const printed = new Set(labels.flatMap(printedWords));
  const words = positionedStems(sentence);
  const found: Array<{ feature: "part" | "claim"; term: string; index: number }> = [];
  for (const { index, stems } of words) {
    for (const stem of stems) {
      if (heads.has(stem) && !found.some((f) => f.feature === "part" && f.term === stem)) found.push({ feature: "part", term: stem, index });
      if (printed.has(stem) && !found.some((f) => f.feature === "claim" && f.term === stem)) found.push({ feature: "claim", term: stem, index });
    }
  }
  found.sort((a, b) => a.index - b.index);
  const total = words.length;
  return found.map((mention, k) => ({
    sentenceIndex,
    intentIndex: k,
    clause: sentence,
    action: "show",
    ...(mention.feature === "part" ? { part: mention.term } : { detail: mention.term }),
    wordStart: k === 0 ? 0 : mention.index,
    wordEnd: k === found.length - 1 ? total : found[k + 1].index,
    feature: mention.feature,
    featureTerm: mention.term,
  }));
}
