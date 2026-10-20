// E2: how well each window of footage shows a visual intent. Pure: no files, no AI, no product names.
//
// Every window carries FACTS: things that are known to happen in it, each with how far it can be trusted
// and, when known, facets (action, object, target, part):
//   - cue facts     what the Vision panel said (moment-tags.ts): an action and its object, nothing more
//   - label facts   what a person said (footage-labels.ts): any facets, always verified
//   - description facts  what the older clip description says, read with the same grammar as the script
//                        (weak: the description can be wrong, and a "press" there is never believed)
// An intent matches a fact when the actions are compatible. The score is the trust in the fact times how
// well the intent's other facets agree: a matching destination or part raises it, an unknown one leaves it
// lower, a CONFLICTING one (a different kind of destination, part or object) lowers it clearly.

import { actionCompatibility, relatePhrases } from "./facet-lexicon.js";
import { headWordOf, printedWords } from "./feature-mentions.js";
import { cueForFacets, facetsForCue, type Facets, type LabelFact } from "./footage-labels.js";
import { parseClause, type VisualIntent } from "./visual-intents.js";
import { windowChecks, type IntentChecksFile, type WindowChecks } from "./intent-checks.js";
import { verificationWish, type Wish } from "./intent-questions.js";
import { LEVEL_WEIGHT, cueEvidence, momentKey, type HumanLabel, type Level, type MomentRef, type MomentTagsFile } from "./moment-tags.js";
import { CUE_NAMES, getCue, type CueName } from "./visual-cues.js";

export type FactSource = "cue" | "label" | "description" | "verification";
export type IntentFact = { source: FactSource; level: Level; facets: Facets; cue?: CueName; startSeconds?: number; endSeconds?: number };
export type DescribedClip = { sourceVideo: string; startSeconds: number; durationSeconds: number; action?: string };

export type MatchContext = {
  tags?: MomentTagsFile;
  // Cue-level human labels (E1), including "not there".
  labels?: HumanLabel[];
  labelFacts?: LabelFact[];
  clips?: DescribedClip[];
  // Cached Vision answers of the two validated generic checks (intent-checks.ts). Optional.
  checks?: IntentChecksFile;
  // Words that stand for the whole product (from its name), and extra words naming its parts.
  productTerms?: ReadonlySet<string>;
  partTerms?: ReadonlySet<string>;
};

export const SLOT_WEIGHTS = { object: 0.15, target: 0.25, part: 0.25 } as const;
const ACTION_WEIGHT = 0.5;
// A match made only on a clip description counts for less than one made on a label.
const DESCRIPTION_MATCH_FACTOR = 0.8;
const MIN_DESCRIPTION_OVERLAP = 1;
// "Not there" labels exclude a window for an intent only when they say the same thing.
const EVIDENCE_LEVELS: ReadonlySet<Level> = new Set<Level>(["verified", "confirmed", "likely", "possible"]);

export type WindowFacts = { facts: IntentFact[]; negatives: LabelFact[]; excludedCues: Set<CueName>; verification: WindowChecks };

const overlap = (aStart: number, aEnd: number, bStart: number, bEnd: number) => Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));

export function factsForWindow(moment: MomentRef, context: MatchContext): WindowFacts {
  const key = momentKey(moment);
  const end = moment.startSeconds + moment.durationSeconds;
  const tag = context.tags?.tags[key];
  const labels = (context.labels ?? []).filter((label) => label.key === key);
  const facts: IntentFact[] = [];
  const excludedCues = new Set<CueName>();

  for (const cue of CUE_NAMES) {
    const evidence = cueEvidence(cue, tag, labels);
    if (evidence.level === "excluded") excludedCues.add(cue);
    // what a person said arrives as a label fact below, with its own facets: only the model's answers are cue facts
    else if (EVIDENCE_LEVELS.has(evidence.level) && evidence.source !== "human") {
      facts.push({ source: "cue", level: evidence.level, facets: facetsForCue(cue), cue });
    }
  }

  const negatives: LabelFact[] = [];
  for (const fact of context.labelFacts ?? []) {
    if (fact.key !== key) continue;
    if (!fact.present) negatives.push(fact);
    else facts.push({ source: "label", level: "verified", facets: fact.facets, ...(fact.spanStart !== undefined ? { startSeconds: fact.spanStart, endSeconds: fact.spanEnd } : fact.startSeconds !== undefined ? { startSeconds: fact.startSeconds, endSeconds: fact.endSeconds } : {}), ...(cueForFacets(fact.facets) ? { cue: cueForFacets(fact.facets) } : {}) });
  }

  for (const clip of context.clips ?? []) {
    if (clip.sourceVideo !== moment.sourceVideo || typeof clip.action !== "string") continue;
    if (overlap(clip.startSeconds, clip.startSeconds + clip.durationSeconds, moment.startSeconds, end) < MIN_DESCRIPTION_OVERLAP) continue;
    const facets = parseClause(clip.action, context.partTerms);
    if (!facets.action) continue;
    const cue = cueForFacets(facets);
    // A description of pressing is not believed: the model says it about almost any hand near a machine.
    const trusted = !cue || getCue(cue).tier !== "untrusted";
    facts.push({ source: "description", level: trusted ? "possible" : "unverified", facets, ...(cue ? { cue } : {}) });
  }
  return { facts, negatives, excludedCues, verification: windowChecks(context.checks, key) };
}

export type SlotStatus = "match" | "compatible" | "conflict" | "unknown";

export type IntentScore = {
  // 0 .. 1 (trust in the best fact times the agreement of the facets); -1 when a person said it is not there
  score: number;
  level: Level;
  source?: FactSource;
  cue?: CueName;
  slots: Partial<Record<"object" | "target" | "part", SlotStatus>>;
  // How many of the intent's facets were confirmed by a fact (more specific footage wins ties).
  matchedSlots: number;
  // How many different facts (cues, labels, descriptions) of the window show the intent.
  supporting: number;
  startSeconds?: number;
  endSeconds?: number;
};

const NONE: IntentScore = { score: 0, level: "none", slots: {}, matchedSlots: 0, supporting: 0 };

// A mention of a part or of printed text (feature-mentions.ts) is shown only by what a person labelled:
//   part   a label whose part (or object) has that head word: what was SEEN, so it counts as verified;
//   claim  a label that records that word as printed on the packaging: the text was seen, the claim is NOT proved, so the
//          level is never above "possible".
// Cues and descriptions say nothing about parts, and a "not there" label for that part excludes the window.
function scoreFeature(intent: VisualIntent, window: WindowFacts, productTerms: ReadonlySet<string>): IntentScore {
  const wanted = intent.featureTerm;
  if (!wanted) return NONE;
  const part = intent.feature === "part";
  for (const negative of window.negatives) {
    if (part && headWordOf(negative.facets, productTerms) === wanted) return { ...NONE, score: -1, level: "excluded" };
  }
  const shown = window.facts.filter((fact) => fact.source === "label" && (part ? headWordOf(fact.facets, productTerms) === wanted : printedWords(fact.facets).includes(wanted)));
  if (shown.length === 0) return NONE;
  const level: Level = part ? "verified" : "possible";
  const first = shown[0];
  return {
    score: LEVEL_WEIGHT[level],
    level,
    source: "label",
    slots: part ? { part: "match" } : {},
    matchedSlots: part ? 1 : 0,
    supporting: shown.length,
    ...(first.startSeconds !== undefined ? { startSeconds: first.startSeconds, endSeconds: first.endSeconds } : {}),
  };
}

export function scoreIntent(intent: VisualIntent, window: WindowFacts, context: MatchContext = {}): IntentScore {
  const productTerms = context.productTerms ?? new Set<string>();
  if (intent.feature) return scoreFeature(intent, window, productTerms);
  const intentFacets: Facets = { action: intent.action, object: intent.object, target: intent.target, part: intent.part };

  // A person said this is not there: only when the label says what the intent says.
  for (const negative of window.negatives) {
    if (actionCompatibility(intent.action, negative.facets.action) < 1) continue;
    const same = (["object", "target", "part"] as const).every((slot) => !negative.facets[slot] || (intentFacets[slot] && relatePhrases(intentFacets[slot], negative.facets[slot], productTerms).relation === "match"));
    if (same) return { ...NONE, score: -1, level: "excluded" };
  }
  const cue = intent.cue;
  if (cue && window.excludedCues.has(cue) && !window.facts.some((fact) => fact.source === "label" && fact.cue === cue)) return { ...NONE, score: -1, level: "excluded", cue };

  // A fact shows the intent when it is one of the cues that can show it (the first counts fully, the
  // others as a hint), or when its action is the same kind of action.
  const cues = intent.cues ?? (intent.cue ? [intent.cue] : []);
  const compatibleWith = (fact: IntentFact): number => {
    const byCue = fact.cue ? cues.indexOf(fact.cue) : -1;
    if (byCue === 0) return 1;
    if (byCue > 0) return 0.5;
    return actionCompatibility(intent.action, fact.facets.action);
  };
  const compatible = window.facts.map((fact) => ({ fact, compat: compatibleWith(fact) })).filter((entry) => entry.compat > 0);
  // What the two generic Vision checks say about holding, showing, picking up or unboxing (never confirmed, never a small part).
  const wish = verificationWish(intent);
  const check = wish ? verificationEvidence(wish, window.verification) : undefined;
  if (compatible.length === 0) {
    if (!check || check.value <= 0) return NONE;
    const score = check.value * check.penalty;
    return { ...NONE, score: Math.round(score * 1e6) / 1e6, level: check.level, source: "verification", slots: check.slots, supporting: 1 };
  }

  let best = compatible[0];
  let bestValue = -Infinity;
  for (const entry of compatible) {
    const value = LEVEL_WEIGHT[entry.fact.level] * entry.compat;
    if (value > bestValue) {
      best = entry;
      bestValue = value;
    }
  }

  const slots: IntentScore["slots"] = {};
  let credit = 0;
  let possible = 0;
  let matchedSlots = 0;
  for (const slot of ["object", "target", "part"] as const) {
    const wanted = intentFacets[slot];
    if (!wanted) continue;
    possible += SLOT_WEIGHTS[slot];
    const seen = compatible.filter((entry) => entry.fact.facets[slot]);
    // what a person said wins over what a description says
    const pool = seen.some((entry) => entry.fact.source === "label") ? seen.filter((entry) => entry.fact.source === "label") : seen;
    let status: SlotStatus = "unknown";
    let slotCredit = 0;
    for (const entry of pool) {
      const relation = relatePhrases(wanted, entry.fact.facets[slot], productTerms);
      const scaled = relation.credit * (entry.fact.source === "description" && relation.credit > 0 ? DESCRIPTION_MATCH_FACTOR : 1);
      if (relation.relation === "match" || relation.relation === "compatible") {
        if (scaled > slotCredit || status === "unknown" || status === "conflict") {
          slotCredit = scaled;
          status = relation.relation;
        }
      } else if (relation.relation === "conflict" && status === "unknown") {
        status = "conflict";
        slotCredit = -1;
      }
    }
    if (status === "match") matchedSlots++;
    slots[slot] = status;
    credit += SLOT_WEIGHTS[slot] * slotCredit;
  }
  const agreement = Math.max(0, Math.min(1, (ACTION_WEIGHT + credit) / (ACTION_WEIGHT + possible)));
  const fromChecks = !!check && check.value > Math.max(0, bestValue);
  const score = (fromChecks ? check.value : Math.max(0, bestValue) * agreement) * (check?.penalty ?? 1);
  return {
    score: Math.round(score * 1e6) / 1e6,
    level: fromChecks ? check.level : best.fact.level,
    source: fromChecks ? "verification" : best.fact.source,
    ...(!fromChecks && best.fact.cue ? { cue: best.fact.cue } : {}),
    slots: fromChecks ? { ...slots, ...check.slots } : slots,
    matchedSlots,
    supporting: compatible.filter((entry) => EVIDENCE_LEVELS.has(entry.fact.level)).length + (check && check.value > 0 ? 1 : 0),
    ...(best.fact.startSeconds !== undefined ? { startSeconds: best.fact.startSeconds, endSeconds: best.fact.endSeconds } : {}),
  };
}

// What the cached answers of the two generic checks amount to for what an intent hopes to see. Positive evidence is the
// level of the verdict ("possible" for one frame, "likely" for two independent agreeing frames); the other kind of thing in
// the hand (a box where the product is wanted, or the reverse) and, with two agreeing frames, no hand at all, lower the score.
function verificationEvidence(wish: Wish, checks: WindowChecks): { value: number; level: "possible" | "likely"; slots: IntentScore["slots"]; penalty: number } | undefined {
  const contact = checks.contact;
  const held = checks.held;
  if (!contact && !held) return undefined;
  let value = 0;
  let level: "possible" | "likely" = "possible";
  const slots: IntentScore["slots"] = {};
  let penalty = 1;
  const take = (verdict: { level: "possible" | "likely" | "unknown" }) => {
    const weight = LEVEL_WEIGHT[verdict.level as "possible" | "likely"];
    if (weight > value) {
      value = weight;
      level = verdict.level as "possible" | "likely";
    }
  };
  if (wish.held && held) {
    if (held.kind === wish.held) {
      take(held);
      slots.object = "match";
    } else if (held.kind === "product" || held.kind === "box") {
      slots.object = "conflict";
      penalty *= 0.5;
    }
  }
  if (wish.contact && contact) {
    if (contact.kind === "touching") take(contact);
    else if (contact.kind === "no_hand" && contact.level === "likely") penalty *= 0.7;
  }
  return { value, level, slots, penalty };
}

export type IntentRank = IntentScore & { key: string; momentId: number };

// Facts of every window, computed once and reused for all intents.
export function buildWindowIndex(moments: MomentRef[], context: MatchContext): Map<string, WindowFacts> {
  return new Map(moments.map((moment) => [momentKey(moment), factsForWindow(moment, context)]));
}

// All windows, best first: score, then more confirmed facets, then the caller's order (T0 priority).
export function rankWindowsForIntent(intent: VisualIntent, moments: MomentRef[], index: Map<string, WindowFacts>, context: MatchContext = {}): IntentRank[] {
  return moments
    .map((moment) => ({ moment, scored: scoreIntent(intent, index.get(momentKey(moment)) as WindowFacts, context) }))
    .sort((a, b) => b.scored.score - a.scored.score || b.scored.matchedSlots - a.scored.matchedSlots || b.scored.supporting - a.scored.supporting || a.moment.priority - b.moment.priority || a.moment.id - b.moment.id)
    .map(({ moment, scored }) => ({ ...scored, key: momentKey(moment), momentId: moment.id }));
}
