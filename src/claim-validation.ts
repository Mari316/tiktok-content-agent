// The lightweight claims gate for generated scripts. Pure functions: no AI, no files, no product names.
//
// Two layers, both cheap and deterministic:
//   1. The original list of explicit medical promises (disease cures, pain relief, medical guarantees, surgery
//      recovery). Unchanged.
//   2. Checks against the product's own facts (the lines of product.txt), added so that a script cannot turn
//      ordinary product facts into promises the listing never made:
//        a. prevention or removal claims ("prevents blisters", "protects against odor") whose subject is not in the facts;
//        b. guarantees stronger than the listing: "guaranteed" and "forever", absolutes about the product ("ensures",
//           "always", "never", "100%"), claims of duration ("all day", "for years"), none of which the facts use;
//        c. cause and effect between two features that the listing states separately ("the heel padding makes sure they
//           keep their shape" when padding and shape are two separate lines).
//
// What this can NOT do: understand meaning. It compares words, so a claim reworded without its trigger word, or
// supported by a fact only loosely, can pass; a legitimate claim that merely uses a trigger word with words the facts
// lack is rejected and has to be restated from the facts. Hashtags are never examined.

import type { ModelScript } from "./script-validation.js";

export type ClaimText = Pick<ModelScript, "coverTitle" | "description" | "hook" | "body" | "cta">;

// --- Layer 1: explicit medical promises (unchanged) -----------------------------------------------------------

const CRITICAL_PATTERNS: Array<[RegExp, string]> = [
  [/\b(?:cure|cures|cured|curing|treat|treats|treated|treating|heal|heals|healed|healing|prevent|prevents|prevented|preventing)\b[^.!?\n]{0,70}\b(?:arthritis|sciatica|disease|illness|condition|infection|injury|inflammation|symptoms?|chronic pain)\b/i, "Explicit disease or medical-condition treatment/prevention promise"],
  [/\b(?:reliev(?:e|es|ed|ing)|eliminat(?:e|es|ed|ing)|alleviat(?:e|es|ed|ing)|cure[sd]?|get rid of|say goodbye to|pain[- ]?free|stop|stops|end|ends)\b[^.!?\n]{0,65}\b(?:pain|aches?|soreness|sciatica|arthritis|symptoms?)\b/i, "Explicit pain or symptom relief promise"],
  [/\b(?:pain|aches?|soreness|sciatica|arthritis|symptoms?)\b[^.!?\n]{0,45}\b(?:gone|disappear|disappears|cured|eliminated|relieved)\b/i, "Explicit promise that pain or symptoms disappear"],
  [/\b(?:guaranteed|guarantees|clinically proven|medically approved|doctor[- ]recommended|fda[- ]approved)\b[^.!?\n]{0,70}\b(?:treatment|healing|pain|recovery|sleep|medical|therapy|health|results?)\b/i, "Unsupported medical guarantee or clinical endorsement"],
  [/\b(?:recover|recovers|recovery|rehabilitation|rehab)\b[^.!?\n]{0,45}\b(?:surgery|surgical|injury|operation)\b/i, "Explicit surgical or injury recovery promise"],
];

// --- Words and facts -------------------------------------------------------------------------------------------

const STOP_WORDS = new Set([
  "a", "an", "the", "and", "or", "but", "so", "to", "of", "in", "on", "at", "by", "for", "with", "from", "into", "onto", "over",
  "is", "are", "was", "were", "be", "been", "being", "it", "its", "this", "that", "these", "those", "they", "them", "their",
  "you", "your", "yours", "we", "our", "i", "my", "me", "he", "she", "his", "her", "as", "than", "then", "too", "very", "just",
  "up", "down", "out", "off", "all", "any", "each", "every", "no", "not", "can", "will", "would", "could", "should", "do", "does",
  "make", "makes", "made", "get", "gets", "have", "has", "had", "also", "even", "more", "most", "much", "own", "now",
]);

const normalize = (text: string): string => text.toLowerCase().replace(/[’']/g, "").replace(/[^a-z0-9%/]+/g, " ").trim();

// A rough stem, enough to match "blisters" with "blister" and "washing" with "washed": not a linguistic one.
export function stem(word: string): string {
  let w = word;
  if (w.length > 4 && w.endsWith("ies")) return `${w.slice(0, -3)}y`;
  if (w.length > 5 && w.endsWith("ing")) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith("ed")) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  if (w.length > 3 && w.endsWith("e")) w = w.slice(0, -1);
  return w;
}

const contentStems = (text: string): string[] =>
  (normalize(text).match(/[a-z0-9]+/g) ?? []).filter((w) => !STOP_WORDS.has(w) && w.length > 1).map(stem);

type FactBase = {
  // every stem that occurs anywhere in the facts
  all: Set<string>;
  // normalized text of all facts, for phrases
  text: string;
  // the lines that state one feature each, as sets of stems
  features: Array<Set<string>>;
  // stems that occur in at least half of the lines (the product type, e.g. "sock"), too common to tell features apart
  common: Set<string>;
};

const stripBullet = (line: string) => line.replace(/^[\s\-*•–]+/, "").trim();

function buildFacts(facts: string[]): FactBase {
  const lines = facts.map((line) => line.trim()).filter(Boolean);
  const bullets = lines.filter((line) => /^[-*•–]/.test(line));
  // Feature lines are the bullets; without bullets, every short line. A long paragraph (a product description)
  // mentions many features at once, so it grounds words but cannot tell features apart.
  const featureLines = (bullets.length >= 2 ? bullets : lines.filter((line) => line.split(/\s+/).length <= 18)).map(stripBullet);
  const all = new Set<string>();
  for (const line of lines) for (const s of contentStems(stripBullet(line))) all.add(s);
  const features = featureLines.map((line) => new Set(contentStems(line)));
  const counts = new Map<string, number>();
  for (const feature of features) for (const s of feature) counts.set(s, (counts.get(s) ?? 0) + 1);
  const common = new Set<string>();
  for (const [s, n] of counts) if (features.length >= 3 && n >= features.length / 2) common.add(s);
  return { all, text: ` ${normalize(lines.join(" "))} `, features, common };
}

const sentencesOf = (script: ClaimText): string[] =>
  [script.coverTitle, script.description, script.hook, script.body, script.cta]
    .join("\n")
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);

// --- a. Prevention or removal claims -------------------------------------------------------------------------

// A verb that promises something will not happen or will go away, and where the thing in question follows.
const PREVENTION_PATTERNS: RegExp[] = [
  /\b(?:prevent(?:s|ed|ing)?)\s+([^.!?\n,;]*)/g,
  /\b(?:protect(?:s|ed|ing)?\s+(?:[a-z']+\s+){0,2}?(?:against|from))\s+([^.!?\n,;]*)/g,
  /\b(?:guard(?:s|ed|ing)?\s+against|ward(?:s|ed|ing)?\s+off|banish(?:es|ed|ing)?|eliminat(?:e|es|ed|ing)|say goodbye to|no more)\s+([^.!?\n,;]*)/g,
  /\b(?:keep(?:s|ing)?\s+(?:[a-z']+\s+){0,3}?from)\s+([^.!?\n,;]*)/g,
];
// "stop(s)" alone is ordinary talk ("stop scrolling"): it only counts in front of an unwanted effect.
const STOPS_PATTERN = /\bstop(?:s|ped|ping)?\s+((?:[a-z']+\s+){0,2}?(?:blister|chaf|rash|irritat|itch|odou?r|smell|stink|sweat|acne|breakout|wrinkle|slip|slid|bunch|fray|pill|fad|shrink|leak|spill|crack|scratch)[a-z]*(?:\s+[a-z']+){0,2})/g;
const OBJECT_BREAKERS = new Set(["and", "or", "but", "so", "while", "when", "because", "with", "for", "in", "on", "at", "by", "to", "as", "even", "if"]);

function objectStems(text: string): string[] {
  const out: string[] = [];
  for (const word of normalize(text).match(/[a-z0-9]+/g) ?? []) {
    if (OBJECT_BREAKERS.has(word) && out.length > 0) break;
    if (STOP_WORDS.has(word)) continue;
    out.push(stem(word));
    if (out.length >= 3) break;
  }
  return out;
}

export function findPreventionClaims(sentence: string, facts: FactBase): string[] {
  const lower = sentence.toLowerCase().replace(/[’]/g, "'");
  const found: string[] = [];
  for (const pattern of [...PREVENTION_PATTERNS, STOPS_PATTERN]) {
    pattern.lastIndex = 0;
    for (const match of lower.matchAll(pattern)) {
      const object = objectStems(match[1] ?? "");
      if (object.length === 0) continue;
      // supported when everything the claim is about is in the facts
      if (object.every((s) => facts.all.has(s))) continue;
      found.push(match[0].trim());
    }
  }
  return found;
}

// --- b. Guarantees stronger than the listing ----------------------------------------------------------------

// Promises of a result with no condition: never acceptable unless the facts use the word themselves.
const UNCONDITIONAL = /\b(?:guarantee[sd]?|forever)\b/g;
// Absolutes that are ordinary talk in a sales script unless they are about the product itself.
const ABSOLUTES = /\b(?:ensure[sd]?|ensuring|makes? sure|always|never|permanent(?:ly)?|100%|completely|totally|instantly)\b/g;
// Claims of how long something lasts, which a listing rarely makes.
const DURATIONS = /\b(?:all[- ](?:day|night|week|year|season)s?(?: long)?|24\/7|around the clock|round the clock|lifetime|for life|for years|for hours)\b/g;

export function findGuaranteeClaims(sentence: string, facts: FactBase): string[] {
  const lower = sentence.toLowerCase().replace(/[’]/g, "'");
  const found: string[] = [];
  for (const match of lower.matchAll(DURATIONS)) {
    const phrase = normalize(match[0]).replace(/ long$/, "").replace(/s$/, "");
    if (!facts.text.includes(` ${phrase}`)) found.push(match[0].trim());
  }
  for (const match of lower.matchAll(UNCONDITIONAL)) {
    const word = normalize(match[0]);
    if (!facts.text.includes(` ${word} `) && !facts.text.includes(` ${word.replace(/[sd]$/, "")} `)) found.push(match[0].trim());
  }
  // An absolute only matters when the sentence is about the product (it shares a feature word with the facts).
  const about = contentStems(lower).some((s) => facts.all.has(s) && !facts.common.has(s));
  for (const match of lower.matchAll(ABSOLUTES)) {
    const word = normalize(match[0]);
    if (facts.text.includes(` ${word} `) || facts.text.includes(` ${word.replace(/s$/, "")} `)) continue;
    if (about) found.push(match[0].trim());
  }
  return found;
}

// --- c. Invented cause and effect between separate features ---------------------------------------------------

// Words that say "this makes that happen".
const CAUSAL = /\b(?:makes? sure|ensure[sd]?|ensuring|so that|which means|which is why|that's why|thanks to|due to|because|keeps?|helps?|lets you|allows?)\b/;

export function findInventedCauseAndEffect(sentence: string, facts: FactBase): string[] {
  if (facts.features.length < 2) return [];
  const lower = sentence.toLowerCase().replace(/[’]/g, "'");
  const match = lower.match(CAUSAL);
  if (!match || match.index === undefined) return [];
  const sides = [lower.slice(0, match.index), lower.slice(match.index + match[0].length)];
  const supporting = sides.map((side) => {
    const words = contentStems(side).filter((s) => !facts.common.has(s));
    const lines = new Set<number>();
    facts.features.forEach((feature, i) => {
      if (words.some((w) => feature.has(w))) lines.add(i);
    });
    return lines;
  });
  const [cause, effect] = supporting;
  if (cause.size === 0 || effect.size === 0) return [];
  // both sides are stated by the listing, but never by the same line: the listing does not link them
  if ([...cause].some((i) => effect.has(i))) return [];
  return [lower.trim()];
}

// --- The gate -------------------------------------------------------------------------------------------------

export function validateProductClaims(script: ClaimText, facts: string[] = []): string[] {
  const text = [script.coverTitle, script.description, script.hook, script.body, script.cta].join("\n");
  const issues: string[] = [];
  for (const [pattern, reason] of CRITICAL_PATTERNS) {
    const match = text.match(pattern);
    if (match) issues.push(`${reason} (matched: "${match[0].trim()}")`);
  }

  // The checks against the facts need facts: without them only the explicit medical promises are examined.
  if (facts.filter((line) => line.trim()).length === 0) return issues;
  const base = buildFacts(facts);
  for (const sentence of sentencesOf(script)) {
    for (const phrase of findPreventionClaims(sentence, base)) {
      issues.push(`Prevention or removal claim that the product facts do not make; remove it or restate it from the facts (matched: "${phrase}")`);
    }
    for (const phrase of findGuaranteeClaims(sentence, base)) {
      issues.push(`Guarantee or duration claim stronger than the product facts; use the facts' own wording (matched: "${phrase}")`);
    }
    for (const phrase of findInventedCauseAndEffect(sentence, base)) {
      issues.push(`Links two features that the product facts state separately as cause and effect; describe each feature on its own (sentence: "${phrase}")`);
    }
  }
  return [...new Set(issues)];
}

export const claimFactBase = buildFacts;
