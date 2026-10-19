// Pure helpers for judging how well edit-plan clips match the sentence they accompany.
// No files, no AI: only heuristics over text, so everything here is unit-testable.

export type FocusKind = "product" | "detail" | "branding" | "packaging" | "in_use" | "material";

export const FOCUS_KINDS: FocusKind[] = ["product", "detail", "branding", "packaging", "in_use", "material"];

export type SentenceIntent = {
  // What the sentence asks the viewer to see, most important first.
  kinds: FocusKind[];
  // False for sentences about things a camera cannot show (scent, notes, sound).
  visualizable: boolean;
  // True when the sentence itself names something visible (a material, a part, a use...).
  // Only then may a clip that lacks it be rated down; hints from the opening, the
  // call to action or a spoken brand name only ever add a preference.
  strict?: boolean;
};

export type ClipLike = {
  action?: string;
  actionType?: string;
  suggestedNarrationKeywords?: string[];
};

export type ClipSignals = {
  kinds: Set<FocusKind>;
  // True when the clip text carries a specific cue beyond the generic "product is shown".
  informative: boolean;
};

const GOOD_MATCH = 0.6;
const NEUTRAL_MATCH = 0.5;

const SENTENCE_LEXICON: Record<Exclude<FocusKind, "product">, RegExp> = {
  material:
    /\b(soft|silk|silky|cotton|foam|leather|fabric|textile|texture|textured|smooth|breathable|cooling|cover|stainless|metal|glass|wood|wooden|plastic|velvet|fiber|material|materials|ingredient|ingredients|finish)\b/,
  detail:
    /\b(zipper|zip|button|strap|lid|handle|pocket|hidden|removable|stitch|stitching|nozzle|cap|compartment|clasp|hinge|spout|valve|seam|detail|details|panel|knob|dial|switch|display|screen|indicator)\b/,
  packaging: /\b(box|boxed|pack|package|packaging|unbox|unboxing|carton|wrapper|gift)\b/,
  in_use:
    /\b(use|used|using|wear|wearing|worn|apply|applying|pour|pouring|spray|spraying|drink|drinking|sleep|sleeping|sleeper|sleepers|fits|between|hold|holds|holding|carry|carrying)\b/,
  branding: /\b(brand|label|logo)\b/,
};

const CLIP_LEXICON: Record<FocusKind, RegExp> = {
  product: /\b(showing|shows|displaying|presenting|holding|bottle|perfume|product)\b/,
  material: /\b(fabric|texture|cover|foam|silk|material|cream|liquid)\b/,
  detail: /\b(close-?up|zipper|button|strap|lid|cap|handle|detail|details|panel|knob|dial|switch|display|screen|indicator)\b/,
  packaging: /\b(box|boxed|package|packaging|carton|gift|unboxing)\b/,
  in_use: /\b(lying|using|wearing|applying|pouring|spraying|resting|sleeping|placed|between)\b/,
  branding: /\b(label|logo|brand|lettering|printed|text)\b/,
};

const ACTION_TYPE_KINDS: Record<string, FocusKind[]> = {
  presentation: ["product"],
  product_usage: ["in_use"],
  detail_reveal: ["detail"],
  feature_demonstration: ["detail", "in_use"],
  result: ["product"],
};

const CALL_TO_ACTION = /\b(cart|link|below|tap|order|shop|buy|get|grab|try|now)\b/;
const ABSTRACT = /\b(scent|scents|fragrance|aroma|smell|smelled|smells|taste|flavor|sound|sounds|notes?)\b/;
// Only a long, distinctive word of the product name (a brand or coined name) counts as
// branding; short product-type words such as "pillow" appear in nearly every sentence.
const BRAND_WORD_LENGTH = 7;
const GENERIC_BRAND_WORDS = new Set([
  "premium", "professional", "original", "natural", "organic", "portable", "electric",
  "automatic", "wireless", "stainless", "signature", "collection",
]);

function nameWords(productName: string): RegExp | undefined {
  const words = plain(productName)
    .match(new RegExp(`[a-z0-9]{${BRAND_WORD_LENGTH},}`, "g"))
    ?.filter((word) => !GENERIC_BRAND_WORDS.has(word));
  return words && words.length > 0 ? new RegExp(`\\b(?:${words.join("|")})\\b`) : undefined;
}

function plain(text: string): string {
  return text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

export function sentenceIntent(
  sentence: string,
  index: number,
  total: number,
  productName: string
): SentenceIntent {
  const text = plain(sentence);
  const found = new Set<FocusKind>();
  const isFirst = index === 0;
  const isCta = index === total - 1 && total > 1 && CALL_TO_ACTION.test(text);

  for (const kind of Object.keys(SENTENCE_LEXICON) as Array<keyof typeof SENTENCE_LEXICON>) {
    if (SENTENCE_LEXICON[kind].test(text)) found.add(kind);
  }
  // A spoken brand name only asks for the product itself; the logo shot belongs to the call
  // to action, so a name in the middle of the script must not make labelled clips scarce.
  const nameHit = nameWords(productName)?.test(text) ?? false;

  const visualHits = found.size;
  if (isFirst) found.add("product");
  if (isCta) {
    found.add("product");
    found.add("branding");
  }

  // The opening and the call to action ask for the product itself, which a camera can always show.
  const visualizable = isFirst || isCta || !(ABSTRACT.test(text) && visualHits === 0);
  // Most specific cues first, then the generic product shot.
  const kinds: FocusKind[] = FOCUS_KINDS.filter((kind) => kind !== "product" && found.has(kind));
  if (found.has("product") || nameHit || kinds.length === 0) kinds.push("product");
  return { kinds, visualizable, strict: visualHits > 0 };
}

export function clipSignals(clip: ClipLike): ClipSignals {
  const kinds = new Set<FocusKind>(ACTION_TYPE_KINDS[clip.actionType ?? ""] ?? []);
  const text = plain([clip.action ?? "", ...(clip.suggestedNarrationKeywords ?? [])].join(" "));
  const textKinds = new Set<FocusKind>();
  for (const kind of FOCUS_KINDS) {
    if (CLIP_LEXICON[kind].test(text)) textKinds.add(kind);
  }
  for (const kind of textKinds) kinds.add(kind);
  // A product shown in use is visible in the shot, so it also counts as a product shot.
  if (kinds.has("in_use")) kinds.add("product");

  const informative =
    [...textKinds].some((kind) => kind !== "product") || clip.actionType === "detail_reveal";
  return { kinds, informative };
}

// 0..1. Sentences that cannot be shown get a neutral value so footage is not blamed for them.
export function intentMatch(intent: SentenceIntent, signals: ClipSignals): number {
  if (!intent.visualizable) return NEUTRAL_MATCH;
  if (intent.kinds.length === 0 || signals.kinds.size === 0) return 0;
  let hit = 0;
  let total = 0;
  intent.kinds.forEach((kind, position) => {
    const weight = position === 0 ? 1 : 0.6;
    total += weight;
    if (signals.kinds.has(kind)) hit += weight;
  });
  return hit / total;
}

export function verdict(match: number, visualizable: boolean): "good" | "weak" | "none" | "n/a" {
  if (!visualizable) return "n/a";
  if (match >= GOOD_MATCH) return "good";
  return match > 0 ? "weak" : "none";
}

// --- Description reliability and the semantic bonus -----------------------------

export type Confidence = "none" | "low" | "ok";

// Text a model echoes from the prompt instead of describing the frame, or other non-answers.
const PLACEHOLDER =
  /factual visual description|^(?:brief |short )?description\.?$|^(?:unknown|n\/a|none|null|undefined|unclear|string)\.?$/i;
const MIN_DESCRIPTION_WORDS = 3;
const MIN_DESCRIPTION_CHARS = 12;

// How far a Vision description can be trusted to say something specific about the frame.
//   none: missing, empty, too short or an echoed placeholder (no information at all)
//   low:  generic ("a hand holding the product") or an unspecific action type
//   ok:   contains at least one specific visual cue
export function descriptionConfidence(clip: ClipLike): Confidence {
  const action = typeof clip.action === "string" ? clip.action.trim() : "";
  const words = action.split(/\s+/).filter(Boolean).length;
  if (action.length < MIN_DESCRIPTION_CHARS || words < MIN_DESCRIPTION_WORDS || PLACEHOLDER.test(action)) {
    return "none";
  }
  if (clip.actionType === "other" || clip.actionType === "transition") return "low";
  return clipSignals(clip).informative ? "ok" : "low";
}

// Kept small on purpose: it nudges between otherwise similar clips and must never override
// the model ranking, variety or visibility rules. Vision descriptions can be wrong.
export const INTENT_BONUS_MAX = 1.5;
export const INTENT_MISMATCH_MAX = 0.75;
// A clip with no usable description must never beat a clip that is known not to fit. It is also
// larger than the credit such a clip gets from the description-similarity rule of the planner
// (a description that says nothing looks "different" from every other clip).
export const UNRELIABLE_PENALTY = 3;

// Adjustment to a clip's selection score for the sentence it would accompany.
//   - invalid or empty description: penalty, never a bonus
//   - generic description: 0
//   - sentence a camera cannot show, or that only asks for "the product": 0 (nothing to prefer)
//   - specific description: +up to INTENT_BONUS_MAX for a fit; a miss is rated down by up to
//     INTENT_MISMATCH_MAX only when the sentence itself names something visible (strict)
export function intentBonus(intent: SentenceIntent, clip: ClipLike): number {
  const confidence = descriptionConfidence(clip);
  if (confidence === "none") return -UNRELIABLE_PENALTY;
  if (confidence === "low" || !intent.visualizable) return 0;
  // "Show the product" fits every clip, so it must not make any clip scarce.
  const specific = intent.kinds.filter((kind) => kind !== "product");
  if (specific.length === 0) return 0;
  const match = intentMatch({ kinds: specific, visualizable: true }, clipSignals(clip));
  if (match >= NEUTRAL_MATCH) return Number(((match - NEUTRAL_MATCH) * 2 * INTENT_BONUS_MAX).toFixed(4));
  return intent.strict ? Number(((match - NEUTRAL_MATCH) * 2 * INTENT_MISMATCH_MAX).toFixed(4)) : 0;
}

// --- Report ------------------------------------------------------------------

export type PlanShot = {
  sourceVideo: string;
  sourceStartSeconds: number;
  durationSeconds: number;
  narration?: string;
};

export type AnalyzedClip = ClipLike & {
  sourceVideo: string;
  startSeconds: number;
  durationSeconds: number;
};

export type ReportRow = {
  shot: number;
  sentenceIndex: number;
  sentence: string;
  intent: FocusKind[];
  visualizable: boolean;
  clipAction: string;
  clipKinds: FocusKind[];
  match: number;
  verdict: "good" | "weak" | "none" | "n/a";
};

export type FootageGap = { sentence: string; wanted: FocusKind[]; suggestion: string };

export type MatchReport = {
  rows: ReportRow[];
  informativeClips: number;
  totalClips: number;
  distinctKinds: FocusKind[];
  gaps: FootageGap[];
  uniqueSentences: number;
};

const SUGGESTION: Record<FocusKind, string> = {
  product: "a clean shot of the whole product",
  detail: "a close-up of the relevant detail",
  branding: "the label / brand name",
  packaging: "the box or packaging",
  in_use: "the product being used",
  material: "a close-up of the material or texture",
};

export function buildMatchReport(shots: PlanShot[], analysis: AnalyzedClip[], productName: string): MatchReport {
  const sentences: string[] = [];
  for (const shot of shots) {
    const sentence = (shot.narration ?? "").trim();
    if (sentence && !sentences.includes(sentence)) sentences.push(sentence);
  }

  const signalsOf = new Map(analysis.map((clip) => [clip, clipSignals(clip)] as const));
  const clipFor = (shot: PlanShot): AnalyzedClip | undefined =>
    analysis.find(
      (clip) =>
        clip.sourceVideo === shot.sourceVideo &&
        clip.startSeconds <= shot.sourceStartSeconds + 0.001 &&
        shot.sourceStartSeconds + shot.durationSeconds <= clip.startSeconds + clip.durationSeconds + 0.001
    );

  const rows: ReportRow[] = [];
  shots.forEach((shot, shotIndex) => {
    const sentence = (shot.narration ?? "").trim();
    if (!sentence) return;
    const sentenceIndex = sentences.indexOf(sentence);
    const intent = sentenceIntent(sentence, sentenceIndex, sentences.length, productName);
    const clip = clipFor(shot);
    const signals = clip ? signalsOf.get(clip)! : { kinds: new Set<FocusKind>(), informative: false };
    const match = intentMatch(intent, signals);
    rows.push({
      shot: shotIndex + 1,
      sentenceIndex,
      sentence,
      intent: intent.kinds,
      visualizable: intent.visualizable,
      clipAction: clip?.action ?? "(clip not found in analysis)",
      clipKinds: FOCUS_KINDS.filter((kind) => signals.kinds.has(kind)),
      match: Number(match.toFixed(2)),
      verdict: verdict(match, intent.visualizable),
    });
  });

  // A gap exists when even the best clip in all the footage does not fit the sentence.
  const gaps: FootageGap[] = [];
  sentences.forEach((sentence, index) => {
    const intent = sentenceIntent(sentence, index, sentences.length, productName);
    if (!intent.visualizable) return;
    const best = Math.max(0, ...analysis.map((clip) => intentMatch(intent, signalsOf.get(clip)!)));
    if (best < GOOD_MATCH) {
      gaps.push({
        sentence,
        wanted: intent.kinds,
        suggestion: `film ${SUGGESTION[intent.kinds[0]]}`,
      });
    }
  });

  const distinct = new Set<FocusKind>();
  for (const signals of signalsOf.values()) for (const kind of signals.kinds) distinct.add(kind);

  return {
    rows,
    informativeClips: [...signalsOf.values()].filter((signals) => signals.informative).length,
    totalClips: analysis.length,
    distinctKinds: FOCUS_KINDS.filter((kind) => distinct.has(kind)),
    gaps,
    uniqueSentences: sentences.length,
  };
}
