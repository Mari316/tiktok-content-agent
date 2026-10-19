// Pure helpers for judging how well edit-plan clips match the sentence they accompany.
// No files, no AI: only heuristics over text, so everything here is unit-testable.

export type FocusKind = "product" | "detail" | "branding" | "packaging" | "in_use" | "material";

export const FOCUS_KINDS: FocusKind[] = ["product", "detail", "branding", "packaging", "in_use", "material"];

export type SentenceIntent = {
  // What the sentence asks the viewer to see, most important first.
  kinds: FocusKind[];
  // False for sentences about things a camera cannot show (scent, notes, sound).
  visualizable: boolean;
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
    /\b(zipper|zip|button|strap|lid|handle|pocket|hidden|removable|stitch|stitching|nozzle|cap|compartment|clasp|hinge|spout|valve|seam|detail|details)\b/,
  packaging: /\b(box|boxed|pack|package|packaging|unbox|unboxing|carton|wrapper|gift)\b/,
  in_use:
    /\b(use|used|using|wear|wearing|worn|apply|applying|pour|pouring|spray|spraying|drink|drinking|sleep|sleeping|sleeper|sleepers|fits|between|hold|holds|holding|carry|carrying)\b/,
  branding: /\b(brand|collection|label|logo|signature)\b/,
};

const CLIP_LEXICON: Record<FocusKind, RegExp> = {
  product: /\b(showing|shows|displaying|presenting|holding|bottle|perfume|product)\b/,
  material: /\b(fabric|texture|cover|foam|silk|material|cream|liquid)\b/,
  detail: /\b(close-?up|zipper|button|strap|lid|cap|handle|detail|details)\b/,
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
  const name = nameWords(productName);
  if (name?.test(text)) found.add("branding");

  const visualHits = found.size;
  if (isFirst) found.add("product");
  if (isCta) {
    found.add("product");
    found.add("branding");
  }
  if (found.size === 0) found.add("product");

  // The opening and the call to action ask for the product itself, which a camera can always show.
  const visualizable = isFirst || isCta || !(ABSTRACT.test(text) && visualHits === 0);
  const kinds = FOCUS_KINDS.filter((kind) => found.has(kind));
  // Most specific cues first, then the generic product shot.
  kinds.sort((a, b) => Number(a === "product") - Number(b === "product"));
  return { kinds, visualizable };
}

export function clipSignals(clip: ClipLike, productName = ""): ClipSignals {
  const kinds = new Set<FocusKind>(ACTION_TYPE_KINDS[clip.actionType ?? ""] ?? []);
  const text = plain([clip.action ?? "", ...(clip.suggestedNarrationKeywords ?? [])].join(" "));
  const textKinds = new Set<FocusKind>();
  for (const kind of FOCUS_KINDS) {
    if (CLIP_LEXICON[kind].test(text)) textKinds.add(kind);
  }
  const name = nameWords(productName);
  if (name?.test(text)) textKinds.add("branding");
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

  const signalsOf = new Map(analysis.map((clip) => [clip, clipSignals(clip, productName)] as const));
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
