// The lightweight claims gate for generated scripts. Pure functions: no AI, no files, no product names.
//
// Policy: ordinary promotional language is fine. What must never get through is a claim a reader could
// act on or be harmed by when the product's facts do not make it. Two tiers:
//
//   BLOCKING (the script is rejected and repaired; three rejections stop the run, files are preserved):
//     1. explicit medical promises (cures, pain relief, medical guarantees, surgery recovery);
//     2. health, skin and safety claims the facts do not make: preventing or removing a health problem,
//        "doesn't irritate / rub / cause ...", improving circulation, joints, fatigue ..., "hypoallergenic",
//        "dermatologist-tested", "safe for babies";
//     3. invented concrete specifications: a number the facts do not contain (hours, years, percent, sizes,
//        "#1", "5-star") and property or certification words ("waterproof", "certified", "organic", ...);
//     4. high-risk promises: guarantee, warranty, money-back, refund, lifetime.
//
//   NOTES (never block, never mean "verified"; logged and saved in script.json as claimNotes):
//     mild exaggeration ("ensures", "always", "never", "instantly", "all day", "forever"), cause and effect
//     between features the facts list separately, prevention of non-health problems ("prevents leaks"),
//     durability language ("lasts longer", "keeps them in place").
//
// A claim the facts (the lines of product.txt) already make is allowed at either tier. Softness, comfort, quality and
// appearance language is not examined. Hashtags are never examined.
//
// What this can NOT do: understand meaning. It compares words from short lists, so a paraphrase ("kind to sensitive
// feet"), a number written in words ("thirty hours") or a claim phrased with none of the trigger words can pass.

import type { ModelScript } from "./script-validation.js";

export type ClaimText = Pick<ModelScript, "coverTitle" | "description" | "hook" | "body" | "cta">;

// --- Tier 1: explicit medical promises (unchanged) -------------------------------------------------------------

const CRITICAL_PATTERNS: Array<[RegExp, string]> = [
  [/\b(?:cure|cures|cured|curing|treat|treats|treated|treating|heal|heals|healed|healing|prevent|prevents|prevented|preventing)\b[^.!?\n]{0,70}\b(?:arthritis|sciatica|disease|illness|condition|infection|injury|inflammation|symptoms?|chronic pain)\b/i, "Explicit disease or medical-condition treatment/prevention promise"],
  [/\b(?:reliev(?:e|es|ed|ing)|eliminat(?:e|es|ed|ing)|alleviat(?:e|es|ed|ing)|cure[sd]?|get rid of|say goodbye to|pain[- ]?free|stop|stops|end|ends)\b[^.!?\n]{0,65}\b(?:pain|aches?|soreness|sciatica|arthritis|symptoms?)\b/i, "Explicit pain or symptom relief promise"],
  [/\b(?:pain|aches?|soreness|sciatica|arthritis|symptoms?)\b[^.!?\n]{0,45}\b(?:gone|disappear|disappears|cured|eliminated|relieved)\b/i, "Explicit promise that pain or symptoms disappear"],
  [/\b(?:guaranteed|guarantees|clinically proven|medically approved|doctor[- ]recommended|fda[- ]approved)\b[^.!?\n]{0,70}\b(?:treatment|healing|pain|recovery|sleep|medical|therapy|health|results?)\b/i, "Unsupported medical guarantee or clinical endorsement"],
  [/\b(?:recover|recovers|recovery|rehabilitation|rehab)\b[^.!?\n]{0,45}\b(?:surgery|surgical|injury|operation)\b/i, "Explicit surgical or injury recovery promise"],
];

// The start of each blocking fact-aware issue; the repair prompt recognises the kind of problem by it.
export const HEALTH_ISSUE = "Health, skin or safety claim that the product facts do not make; remove it and describe the product itself";
export const SPEC_ISSUE = "Concrete specification, measurement or certification that the product facts do not contain; remove it or use the facts' own figures";
export const PROMISE_ISSUE = "Guarantee, warranty or lifetime promise that the product facts do not make; remove it";

// --- Words and facts -------------------------------------------------------------------------------------------

const STOP_WORDS = new Set([
  "a", "an", "the", "and", "or", "but", "so", "to", "of", "in", "on", "at", "by", "for", "with", "from", "into", "onto", "over",
  "is", "are", "was", "were", "be", "been", "being", "it", "its", "this", "that", "these", "those", "they", "them", "their",
  "you", "your", "yours", "we", "our", "i", "my", "me", "he", "she", "his", "her", "as", "than", "then", "too", "very", "just",
  "up", "down", "out", "off", "all", "any", "each", "every", "no", "not", "can", "will", "would", "could", "should", "do", "does",
  "make", "makes", "made", "get", "gets", "have", "has", "had", "also", "even", "more", "most", "much", "own", "now",
]);

const normalize = (text: string): string => text.toLowerCase().replace(/[’']/g, "").replace(/[^a-z0-9%/#]+/g, " ").trim();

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
  // the facts as written (lower case), for numbers such as 5.3
  raw: string;
  // the lines that state one feature each, as sets of stems
  features: Array<Set<string>>;
  // stems that occur in at least half of the lines (the product type), too common to tell features apart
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
  return { all, text: ` ${normalize(lines.join(" "))} `, raw: lines.join(" ").toLowerCase(), features, common };
}

const sentencesOf = (script: ClaimText): string[] =>
  [script.coverTitle, script.description, script.hook, script.body, script.cta]
    .join("\n")
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);

const lowered = (text: string) => text.toLowerCase().replace(/[’]/g, "'");

// A word (or its first letters) the facts use: "irritat" matches "irritation".
const inFacts = (facts: FactBase, word: string): boolean => {
  const w = normalize(word);
  return facts.text.includes(` ${w.slice(0, Math.max(4, Math.min(6, w.length)))}`);
};

// --- Tier 2: health, skin and safety claims --------------------------------------------------------------------

// Words that name a health, skin, body or medical matter. Odor and sweat are hygiene talk, not medical: notes only.
const HEALTH = /\b(?:irritat\w*|rash\w*|blister\w*|chaf\w*|itch\w*|sore\w*|pain\w*|ache\w*|aching|infect\w*|inflam\w*|swell\w*|swollen|circulat\w*|blood flow|posture|joint\w*|muscle\w*|fatigue\w*|tension|allerg\w*|eczema|acne|breakout\w*|wrinkle\w*|bacteri\w*|germ\w*|fung\w*|athlete'?s foot|arthrit\w*|sciatic\w*|spine|spinal|nerve\w*|strain\w*|bruis\w*|hurt\w*|harm\w*|sting\w*|rubbing|hearing|redness|dermatitis|sunburn|sensitive skin|skin (?:damage|problems?|conditions?)|sensitive feet)\b/g;
const HYGIENE = /\b(?:odou?r\w*|smell\w*|stink\w*|sweat\w*)\b/g;

// A verb that promises something will not happen or will go away, and the thing in question after it.
const PREVENTION_PATTERNS: RegExp[] = [
  /\b(?:prevent(?:s|ed|ing)?)\s+([^.!?\n,;]*)/g,
  /\b(?:protect(?:s|ed|ing)?\s+(?:[a-z']+\s+){0,2}?(?:against|from))\s+([^.!?\n,;]*)/g,
  /\b(?:guard(?:s|ed|ing)?\s+against|ward(?:s|ed|ing)?\s+off|banish(?:es|ed|ing)?|eliminat(?:e|es|ed|ing)|say goodbye to|no more)\s+([^.!?\n,;]*)/g,
  /\b(?:keep(?:s|ing)?\s+(?:[a-z']+\s+){0,3}?from)\s+([^.!?\n,;]*)/g,
];
// "stop(s)" alone is ordinary talk ("stop scrolling"): it only counts in front of an unwanted effect.
const STOPS_PATTERN = /\bstop(?:s|ped|ping)?\s+((?:[a-z']+\s+){0,2}?(?:blister|chaf|rash|irritat|itch|odou?r|smell|stink|sweat|acne|breakout|wrinkle|slip|slid|bunch|fray|pill|fad|shrink|leak|spill|crack|scratch)[a-z]*(?:\s+[a-z']+){0,2})/g;
// "doesn't irritate", "won't rub", "no chafing", "without pain": a negated problem is a claim that it does not happen.
const NEGATION = /\b(?:does(?:n'?t| not)|do(?:n'?t| not)|won'?t|will not|never|no|without|free (?:of|from))(?=\s+([^.!?\n,;]{0,40}))/g;
// A result for health: "relieves tension", "improves circulation", "supports your joints", "helps with pain".
const OUTCOME = /\b(?:reliev\w*|soothe\w*|eas(?:e|es|ed|ing)|reduc\w*|improv\w*|boost\w*|promot\w*|support\w*|benefit\w*|heal\w*|treat\w*|calm\w*|help(?:s|ed|ing)?(?: with)?)(?=\s+([^.!?\n,;]{0,40}))/g;
// Safety and clean-label assertions.
const SAFETY = /\b(?:hypoallergenic|non-?toxic|toxin-?free|chemical-?free|bpa-?free|dermatologist[- ](?:tested|approved|recommended)|pediatrician[- ](?:tested|approved|recommended)|allergy[- ]friendly|safe (?:for|on|to use on) (?:your )?(?:skin|kids?|children|babies|baby|infants?|pets?|sensitive)|gentle (?:on|for) (?:sensitive|baby|babies|delicate skin)|harmless|won'?t harm)\b/g;

const OBJECT_BREAKERS = new Set(["and", "or", "but", "so", "while", "when", "because", "with", "for", "in", "on", "at", "by", "to", "as", "even", "if"]);

function objectWords(text: string): string[] {
  const out: string[] = [];
  for (const word of normalize(text).match(/[a-z0-9]+/g) ?? []) {
    if (OBJECT_BREAKERS.has(word) && out.length > 0) break;
    if (STOP_WORDS.has(word)) continue;
    out.push(word);
    if (out.length >= 3) break;
  }
  return out;
}

const healthWordsIn = (text: string): string[] => [...lowered(text).matchAll(HEALTH)].map((m) => m[0]);
const hygieneWordsIn = (text: string): string[] => [...lowered(text).matchAll(HYGIENE)].map((m) => m[0]);

export type PreventionClaim = { phrase: string; kind: "health" | "other" };

// Claims that something is prevented or removed, split into health claims (blocking) and the rest (notes). Supported
// when the facts mention what the claim is about.
export function findPreventionClaims(sentence: string, facts: FactBase): PreventionClaim[] {
  const lower = lowered(sentence);
  const found: PreventionClaim[] = [];
  for (const pattern of [...PREVENTION_PATTERNS, STOPS_PATTERN]) {
    pattern.lastIndex = 0;
    for (const match of lower.matchAll(pattern)) {
      const words = objectWords(match[1] ?? "");
      if (words.length === 0) continue;
      if (words.map(stem).every((s) => facts.all.has(s))) continue;
      const health = healthWordsIn(`${match[0]}`).length > 0;
      found.push({ phrase: match[0].trim(), kind: health ? "health" : "other" });
    }
  }
  return found;
}

// A negated problem or a health result, when what it is about is a health matter the facts do not mention; and safety
// or clean-label assertions the facts do not make.
export function findHealthStatements(sentence: string, facts: FactBase): string[] {
  const lower = lowered(sentence);
  const found: string[] = [];
  for (const pattern of [NEGATION, OUTCOME]) {
    pattern.lastIndex = 0;
    for (const match of lower.matchAll(pattern)) {
      const health = healthWordsIn((match[1] ?? "").split(/\s+/).slice(0, 4).join(" "));
      if (health.length === 0) continue;
      if (health.every((word) => inFacts(facts, word))) continue;
      found.push(`${match[0]} ${match[1] ?? ""}`.trim());
    }
  }
  SAFETY.lastIndex = 0;
  for (const match of lower.matchAll(SAFETY)) {
    if (!facts.text.includes(` ${normalize(match[0])}`)) found.push(match[0].trim());
  }
  return found;
}

// --- Tiers 3 and 4: invented specifications, certifications and high-risk promises -----------------------------

const SPEC_WORDS = /\b(?:waterproof|water[- ](?:resistant|repellent)|fireproof|shockproof|scratch[- ]?proof|stain[- ]?proof|bulletproof|certified|certification|organic|vegan|cruelty[- ]free|lab[- ]tested|independently tested|clinically|patented|military[- ]grade|uv protection|spf|ip\d\d|anti[- ]?(?:bacterial|microbial|slip))\b/g;
const PROMISES = /\b(?:guarantee[sd]?|warranty|money[- ]back|refund\w*|lifetime|for life)\b/g;

// Numbers (hours, years, percent, sizes, rankings) the facts do not contain, and spec or certification words they do not use.
export function findInventedSpecs(sentence: string, facts: FactBase): string[] {
  const lower = lowered(sentence).replace(/24\/7/g, " ");
  const found: string[] = [];
  const have = new Set(facts.raw.match(/#?\d+(?:[.,]\d+)?/g) ?? []);
  for (const match of lower.matchAll(/#?\d+(?:[.,]\d+)?%?/g)) {
    const bare = match[0].replace(/%$/, "");
    if (have.has(bare) || have.has(match[0])) continue;
    found.push(match[0]);
  }
  SPEC_WORDS.lastIndex = 0;
  for (const match of lower.matchAll(SPEC_WORDS)) {
    const word = normalize(match[0]);
    if (!facts.text.includes(` ${word}`) && !facts.text.includes(` ${word.replace(/ /g, "")}`)) found.push(match[0].trim());
  }
  return found;
}

export function findHighRiskPromises(sentence: string, facts: FactBase): string[] {
  const found: string[] = [];
  for (const match of lowered(sentence).matchAll(PROMISES)) {
    const word = normalize(match[0]);
    if (!facts.text.includes(` ${word.slice(0, Math.max(5, word.length - 2))}`)) found.push(match[0].trim());
  }
  return found;
}

// --- Notes: mild exaggeration, causal wording, durability ----------------------------------------------------

const ABSOLUTES = /\b(?:ensure[sd]?|ensuring|makes? sure|always|never|permanent(?:ly)?|100%|completely|totally|instantly|forever)\b/g;
const DURATIONS = /\b(?:all[- ](?:day|night|week|year|season)s?(?: long)?|24\/7|around the clock|round the clock|for years|for hours)\b/g;
const DURABILITY = /\b(?:last(?:s|ing)? longer|long[- ]lasting|built to last|(?:keeps?|holds?|stays?)\s+(?:[a-z']+\s+){0,2}in place)\b/g;

export function findMildExaggeration(sentence: string, facts: FactBase): string[] {
  const lower = lowered(sentence);
  const found: string[] = [];
  for (const pattern of [DURATIONS, DURABILITY]) {
    pattern.lastIndex = 0;
    for (const match of lower.matchAll(pattern)) {
      const phrase = normalize(match[0]).replace(/ long$/, "").replace(/s$/, "");
      if (!facts.text.includes(` ${phrase}`)) found.push(match[0].trim());
    }
  }
  // An absolute only matters when the sentence is about the product (it shares a feature word with the facts).
  const about = contentStems(lower).some((s) => facts.all.has(s) && !facts.common.has(s));
  ABSOLUTES.lastIndex = 0;
  for (const match of lower.matchAll(ABSOLUTES)) {
    const word = normalize(match[0]);
    if (facts.text.includes(` ${word} `) || facts.text.includes(` ${word.replace(/s$/, "")} `)) continue;
    if (about || word === "forever") found.push(match[0].trim());
  }
  return found;
}

// Words that say "this makes that happen".
const CAUSAL = /\b(?:makes? sure|ensure[sd]?|ensuring|so that|which means|which is why|that's why|thanks to|due to|because|keeps?|helps?|lets you|allows?|making)\b/;

export function findInventedCauseAndEffect(sentence: string, facts: FactBase): string[] {
  if (facts.features.length < 2) return [];
  const lower = lowered(sentence);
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

export type ClaimReport = { issues: string[]; notes: string[] };

export function checkClaims(script: ClaimText, facts: string[] = []): ClaimReport {
  const text = [script.coverTitle, script.description, script.hook, script.body, script.cta].join("\n");
  const issues: string[] = [];
  const notes: string[] = [];
  for (const [pattern, reason] of CRITICAL_PATTERNS) {
    const match = text.match(pattern);
    if (match) issues.push(`${reason} (matched: "${match[0].trim()}")`);
  }

  // The checks against the facts need facts: without them only the explicit medical promises are examined.
  if (facts.filter((line) => line.trim()).length === 0) return { issues, notes };
  const base = buildFacts(facts);
  for (const sentence of sentencesOf(script)) {
    for (const claim of findPreventionClaims(sentence, base)) {
      if (claim.kind === "health") issues.push(`${HEALTH_ISSUE} (matched: "${claim.phrase}")`);
      else notes.push(`Prevention or protection claim the product facts do not make (matched: "${claim.phrase}")`);
    }
    for (const phrase of findHealthStatements(sentence, base)) issues.push(`${HEALTH_ISSUE} (matched: "${phrase}")`);
    for (const phrase of findInventedSpecs(sentence, base)) issues.push(`${SPEC_ISSUE} (matched: "${phrase}")`);
    for (const phrase of findHighRiskPromises(sentence, base)) issues.push(`${PROMISE_ISSUE} (matched: "${phrase}")`);
    for (const phrase of findMildExaggeration(sentence, base)) notes.push(`Wording stronger than the product facts (matched: "${phrase}")`);
    for (const phrase of findInventedCauseAndEffect(sentence, base)) notes.push(`Links two features that the product facts state separately (sentence: "${phrase}")`);
    // Hygiene talk ("prevents odor") is not a medical claim, but the facts do not make it either.
    const lower = lowered(sentence);
    const hygiene = hygieneWordsIn(sentence);
    if (hygiene.length > 0 && /\b(?:prevent|stop|no more|eliminat|banish|kill|remov|free)\w*/.test(lower) && !hygiene.every((word) => inFacts(base, word))) {
      notes.push(`Odor or sweat claim the product facts do not make (sentence: "${lower.trim()}")`);
    }
  }
  return { issues: [...new Set(issues)], notes: [...new Set(notes)] };
}

// The blocking problems of a script (empty when it is acceptable).
export function validateProductClaims(script: ClaimText, facts: string[] = []): string[] {
  return checkClaims(script, facts).issues;
}

// The warnings only: wording that goes beyond the listing but is not a health, specification or promise problem.
// A note never means a claim is verified.
export function claimNotes(script: ClaimText, facts: string[] = []): string[] {
  return checkClaims(script, facts).notes;
}

export const claimFactBase = buildFacts;

// --- Telling the model why a claim was rejected ----------------------------------------------------------------

// Short explanations for the kinds of blocking problem found, for the targeted repair prompt. Without them a model asked
// for "the smallest change" swaps one word for another and keeps the invented claim.
export function repairGuidance(issues: string[]): string[] {
  const has = (prefix: string) => issues.some((issue) => issue.startsWith(prefix));
  const lines: string[] = [];
  if (has(HEALTH_ISSUE)) {
    lines.push(
      "WHY: the product facts do not say that this product protects the skin or body, prevents or removes a health problem, improves health, or is safe, hypoallergenic or tested. A reader could rely on that.",
      "FIX: remove the claim, including any reworded version of it. Describe the product itself (what it is and how it feels) in ordinary promotional language instead."
    );
  }
  if (has(SPEC_ISSUE)) {
    lines.push(
      "WHY: the product facts contain no such number, measurement, rating, certification or property.",
      "FIX: remove it, or use only the figures and words that appear in the product facts."
    );
  }
  if (has(PROMISE_ISSUE)) {
    lines.push(
      "WHY: the product facts make no guarantee, warranty, refund or lifetime promise.",
      "FIX: remove the promise. Do not offer another guarantee in its place."
    );
  }
  if (lines.length > 0) {
    lines.push("Do not add any benefit, guarantee, number or effect that is not written in the product facts above, and keep the other sentences as they are.");
  }
  return lines;
}

// The prompt for the targeted repair of a script the claims gate rejected: the same lines as before, with the reasons added.
export function claimRepairPrompt(input: { issues: string[]; script: unknown; facts: string[]; midpoint: number; relaxedMin: number; relaxedMax: number }): string {
  return [
    "You are editing one TikTok Shop ad. Return the FULL corrected JSON with the same fields.",
    "Make the SMALLEST changes needed to fix the listed issues. Keep the original structure and safe text.",
    "If a hook relies on pain or a medical problem, REPLACE it with a hook about an actual product feature.",
    "Never replace a prohibited benefit with a new benefit or invent a characteristic.",
    "Only these physical facts and uses may support new product statements:",
    ...input.facts.map((fact) => `- ${fact}`),
    "No treatment, pain, soreness, medical use, alignment correction, nerve pressure, recovery or promised better sleep.",
    `Keep hook + body + CTA at about ${input.midpoint} words (${input.relaxedMin}-${input.relaxedMax} is acceptable).`,
    "ISSUES TO FIX:", ...input.issues.map((issue) => `- ${issue}`),
    ...(repairGuidance(input.issues).length > 0 ? ["WHY THESE WERE REJECTED AND HOW TO FIX THEM (a removed claim is fixed by removing it, not by rewording it):", ...repairGuidance(input.issues)] : []),
    "SCRIPT TO EDIT:", JSON.stringify(input.script),
  ].join("\n");
}
