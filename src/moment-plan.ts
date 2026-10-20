// Stage T2: build an edit plan from the script, the full-footage moments (T0) and what Vision
// said about them (T1). Pure functions: no files, no AI, no product names.
//
// The plan has the same shape as the planner's (smart-edit-plan.json), so the existing renderer
// plays it unchanged: normal speed, every shot inside its own moment, the voice length exact.
//
// How a shot is chosen
//   - Each shot belongs to the sentence that is being spoken at its midpoint.
//   - A sentence that asks for a specific action is matched against all moments by their evidence
//     (moment-tags.ts): verified > confirmed > likely > possible. Nothing else counts as evidence:
//     an untrusted button "yes" is worth nothing, a "no" or a missing answer is worth nothing.
//   - Without evidence the shot is a FALLBACK: an attractive product shot (T0 priority, a person
//     using the product, a good analysed clip nearby). It is never described as footage of the action.
//   - A moment is used once, a moment that is the best evidence for another sentence is kept for it,
//     and neighbouring shots avoid the same source.

import { planShotDurations, canCover, type DurationLimits } from "./shot-durations.js";
import {
  appendFrame,
  matchRequirements,
  momentKey,
  upsertTag,
  type HumanLabel,
  type Level,
  type MatchStatus,
  type MomentRef,
  type MomentTagsFile,
  type RankedMoment,
  type RequirementMatch,
} from "./moment-tags.js";
import { getCue, type CueName } from "./visual-cues.js";
import { extractRequirements, splitScript, type VisualRequirement } from "./visual-requirements.js";
import { extractIntents, type VisualIntent } from "./visual-intents.js";
import { buildWindowIndex, rankWindowsForIntent, scoreIntent, type IntentRank, type MatchContext, type SlotStatus } from "./intent-matching.js";
import { featureIntents } from "./feature-mentions.js";
import { facetsForCue, type LabelFact } from "./footage-labels.js";
import { countWords } from "./voice-timings.js";
import type { IntentChecksFile } from "./intent-checks.js";
import { relateShots, resolveSimilarity, similarityCloseness, type AppearanceData, type SimilarityConfig } from "./shot-similarity.js";

const SLACK = 0.001;
const ROUND = 1000;
const round3 = (value: number) => Math.round(value * ROUND) / ROUND;

// Scoring. Evidence is worth 0..1 (see LEVEL_WEIGHT) and is compared first; the fallback score only
// orders moments with equal evidence (and everything when there is none).
const FALLBACK_FACTOR = 0.5;
const PRIORITY_PART = 0.5;
const IN_USE_PART = 0.3;
const QUALITY_PART = 0.2;
const NEW_SOURCE_BONUS = 0.08;
const SOURCE_STREAK_PENALTY = 0.15;
const SOURCE_REPEAT_PENALTY = 0.03;
const SOURCE_REPEAT_PENALTY_MAX = 0.12;
// A moment that is among the best evidence for another sentence is kept for that sentence.
const RESERVE_PENALTY = 0.5;
const RESERVE_TOP = 3;
// A window claimed by a later intent (it shows it at least this well, and is among its best) is kept for it,
// at this cost to the earlier intent's score; the earlier one still takes it when it is clearly better for it.
const RESERVE_MIN_SCORE = 0.5;
const RESERVE_SCORE_MARGIN = 0.05;
const RESERVE_EVIDENCE_PENALTY = 0.5;
const NEUTRAL_QUALITY = 0.4;

export type QualityClip = {
  sourceVideo: string;
  startSeconds: number;
  durationSeconds: number;
  productVisibility?: string;
  editingValue?: string;
  // The older Vision description of the clip, read for facets (what is poured into what, which part is touched).
  action?: string;
};

export type EditInput = {
  narration: string;
  productName: string;
  audioDuration: number;
  moments: MomentRef[];
  tags?: MomentTagsFile;
  labels?: HumanLabel[];
  // Vision-analysed clips of the older pipeline, used only as a small quality hint.
  analyzedClips?: QualityClip[];
  // Exact time each sentence is spoken (see voice-timings.ts). Without it the voice is divided
  // between the sentences by word count.
  sentenceSpans?: Array<{ start: number; end: number }>;
  // What people said about the footage, with facets (footage-labels.ts: applyFootageLabels().facts). Optional.
  labelFacts?: LabelFact[];
  // Extra words that name product parts, taken from the product's own description. Optional.
  partTerms?: ReadonlySet<string>;
  // The real length of each source video; shots never leave it. Defaults to the end of its last window.
  sourceDurations?: Record<string, number>;
  // Cached answers of the two generic Vision checks (hand contact, what is held), for holding, showing, picking up and unboxing. Optional.
  checks?: IntentChecksFile;
  // Cached pictures of the footage (footage-scan.json), used to keep shots from repeating each other. Optional.
  appearance?: AppearanceData;
  // Limits for "identical" and "looks alike" (shot-similarity.ts); the defaults are conservative starting points.
  similarity?: Partial<Record<keyof SimilarityConfig, unknown>>;
  limits: DurationLimits;
};

export type Basis = "evidence" | "fallback" | "generic";

export type ShotEvidence = {
  basis: Basis;
  sentenceIndex: number;
  momentId: number;
  level?: Level;
  cue?: CueName;
  // The visual intent this shot serves (a sentence with several actions has several), if the sentence has one.
  intent?: { index: number; action: string; object?: string; target?: string; part?: string };
  // How the intent's destination, part and object were checked against the footage.
  slots?: Partial<Record<"object" | "target" | "part", SlotStatus>>;
  // What the viewer may be told about this shot.
  note: string;
};

export type PlannedMomentClip = {
  sourceVideo: string;
  sourceStartSeconds: number;
  durationSeconds: number;
  outputDurationSeconds: number;
  playbackSpeed: number;
  action: string;
  narration: string;
  evidence: ShotEvidence;
};

export type SentenceReport = {
  sentenceIndex: number;
  sentence: string;
  start: number;
  end: number;
  kind: VisualRequirement["kind"];
  status: RequirementMatch["status"];
  needsHumanLabel: boolean;
  shots: number;
  evidenceShots: number;
  intents: Array<{ clause: string; action: string; object?: string; target?: string; part?: string; detail?: string; feature?: "part" | "claim"; featureTerm?: string }>;
};

export type RepeatedPair = {
  // shot numbers, 1-based
  a: number;
  b: number;
  kind: "duplicate" | "similar";
  distance?: number;
  sameFile: boolean;
  gap?: number;
  consecutive: boolean;
};

export type MomentPlan = {
  timingSource: "voice-timings" | "word-estimate";
  // Whether cached pictures were available to compare shots; without them only source-time proximity is used.
  pictureData: boolean;
  // Shots that repeat or resemble each other (informational; a duplicate means a controlled fallback was needed).
  repeats: RepeatedPair[];
  clips: PlannedMomentClip[];
  sentences: SentenceReport[];
  warnings: string[];
};

// --- Small helpers ----------------------------------------------------------------------------

// Same estimate as the existing planner: the voice is divided between sentences by word count
// (used when exact voice timings are not available).
export function sentenceTimings(sentences: string[], audioDuration: number): Array<{ start: number; end: number; text: string }> {
  const words = (text: string) => text.split(/\s+/).filter(Boolean).length;
  const total = sentences.reduce((sum, sentence) => sum + words(sentence), 0) || 1;
  let cursor = 0;
  return sentences.map((sentence, index) => {
    const duration = index === sentences.length - 1 ? audioDuration - cursor : audioDuration * (words(sentence) / total);
    const item = { start: cursor, end: cursor + duration, text: sentence };
    cursor += duration;
    return item;
  });
}

// Supplemental tags (for example the saved result of an isolated diagnostic) are merged on top of the
// cached analysis in memory only: the base file is never changed. A supplement made with another
// cue panel version is ignored.
export function mergeSupplementalTags(
  base: MomentTagsFile | undefined,
  extra: MomentTagsFile | undefined
): { merged: MomentTagsFile | undefined; warnings: string[] } {
  if (!extra) return { merged: base, warnings: [] };
  if (!base) return { merged: extra, warnings: [] };
  if (extra.panelVersion !== base.panelVersion) {
    return { merged: base, warnings: [`Supplemental tags ignored: cue panel version ${extra.panelVersion} differs from ${base.panelVersion}.`] };
  }
  let merged = base;
  for (const tag of Object.values(extra.tags)) {
    if (!merged.tags[tag.key]) merged = upsertTag(merged, tag);
    else for (const frame of tag.frames) merged = appendFrame(merged, tag.key, frame);
  }
  return { merged, warnings: [] };
}

const readable = (cue: CueName) => cue.replace(/_/g, " ");

function overlapSeconds(a: { startSeconds: number; durationSeconds: number }, b: { startSeconds: number; durationSeconds: number }) {
  return Math.max(0, Math.min(a.startSeconds + a.durationSeconds, b.startSeconds + b.durationSeconds) - Math.max(a.startSeconds, b.startSeconds));
}

function levelValue(value: string | undefined): number {
  const text = (value ?? "").toLowerCase();
  return text === "high" ? 1 : text === "medium" ? 0.5 : text === "low" ? 0 : NEUTRAL_QUALITY;
}

// How attractive a moment is as a plain product shot, 0..1. It says nothing about any action.
export function fallbackScore(
  moment: MomentRef,
  priorityRank: number,
  momentCount: number,
  tags: MomentTagsFile | undefined,
  analyzed: QualityClip[]
): number {
  const priority = momentCount > 1 ? 1 - priorityRank / (momentCount - 1) : 1;
  const tag = tags?.tags[momentKey(moment)];
  const inUse = tag?.frames.some((frame) => frame.answers.product_in_use === true) ? 1 : 0;
  const near = analyzed.filter((clip) => clip.sourceVideo === moment.sourceVideo && overlapSeconds(clip, moment) >= 1);
  const quality = near.length
    ? Math.max(...near.map((clip) => (levelValue(clip.productVisibility) + levelValue(clip.editingValue)) / 2))
    : NEUTRAL_QUALITY;
  return round3(PRIORITY_PART * priority + IN_USE_PART * inUse + QUALITY_PART * quality);
}

const EVIDENCE_LEVELS: ReadonlySet<Level> = new Set<Level>(["verified", "confirmed", "likely", "possible"]);

// The second of the moment where the evidence was seen; otherwise the strongest-motion second.
function evidenceSecond(moment: MomentRef, ranked: RankedMoment | undefined, tags: MomentTagsFile | undefined, labels: HumanLabel[] = []): number {
  const middle = moment.startSeconds + moment.durationSeconds / 2;
  const fallback = Number.isFinite(moment.peakSeconds) ? (moment.peakSeconds as number) : middle;
  if (!ranked?.cue || !EVIDENCE_LEVELS.has(ranked.level)) return fallback;
  if (ranked.level === "verified") {
    // A human label may say exactly when it happens: centre the shot on that time.
    const key = momentKey(moment);
    const timed = labels.filter((label) => label.key === key && label.cue === ranked.cue && label.present && Number.isFinite(label.startSeconds) && Number.isFinite(label.endSeconds));
    const last = timed[timed.length - 1];
    if (last) return ((last.startSeconds as number) + (last.endSeconds as number)) / 2;
  }
  const frame = tags?.tags[momentKey(moment)]?.frames.find((item) => item.answers[ranked.cue as CueName] === true);
  return frame ? frame.seconds : fallback;
}

// --- The plan ----------------------------------------------------------------------------------

type Candidate = { moment: MomentRef; key: string; capacity: number; rank: number };
type Interval = [number, number];

const NAME_STOP = new Set(["the", "and", "for", "with", "pro", "plus", "mini", "max", "set", "kit"]);
const termsOf = (text: string): Set<string> => new Set((text.toLowerCase().match(/[a-z][a-z0-9]{2,}/g) ?? []).filter((word) => !NAME_STOP.has(word)));
const INTENT_STATUS_ORDER: MatchStatus[] = ["verified", "confirmed", "likely", "possible"];
const SHOT_STEP = 0.05;
const MAX_COVERED_FRACTION = 0.5;
const FOCUS_MARGIN = 0.1;

function freeOfUsed(start: number, duration: number, used: Interval[] | undefined): boolean {
  return !(used ?? []).some(([a, b]) => start < b - 0.05 && a < start + duration - 0.05);
}

function coveredFraction(moment: MomentRef, used: Interval[] | undefined): number {
  const end = moment.startSeconds + moment.durationSeconds;
  let covered = 0;
  for (const [a, b] of [...(used ?? [])].sort((x, y) => x[0] - y[0])) covered += Math.max(0, Math.min(end, b) - Math.max(moment.startSeconds, a));
  return Math.min(1, covered / moment.durationSeconds);
}

// Where a shot of `duration` starts. With a known focus (a seen or labelled time) the shot covers it and may
// run across the window's edges, but never outside the source video and never over footage already used.
// Without a focus it stays inside the window, centred on its strongest motion. undefined: no free place.
export function placeShot(
  moment: MomentRef,
  duration: number,
  focus: { start?: number; end?: number; center?: number } | undefined,
  sourceLength: number,
  used: Interval[] | undefined
): number | undefined {
  const lowest = 0;
  const highest = Math.max(0, sourceLength - duration);
  let from: number;
  let to: number;
  let ideal: number;
  if (focus && (focus.center !== undefined || focus.start !== undefined)) {
    if (focus.start !== undefined && focus.end !== undefined && focus.end - focus.start <= duration) {
      from = focus.end - duration; // the whole labelled stretch fits in the shot
      to = focus.start;
      ideal = (focus.start + focus.end) / 2 - duration / 2;
    } else {
      const center = focus.center ?? ((focus.start as number) + (focus.end as number)) / 2;
      from = center - duration + FOCUS_MARGIN;
      to = center - FOCUS_MARGIN;
      ideal = center - duration / 2;
    }
  } else {
    const middle = moment.startSeconds + moment.durationSeconds / 2;
    const peak = Number.isFinite(moment.peakSeconds) ? (moment.peakSeconds as number) : middle;
    from = moment.startSeconds;
    to = moment.startSeconds + moment.durationSeconds - duration;
    ideal = peak - duration / 2;
  }
  from = Math.max(lowest, from);
  to = Math.min(highest, to);
  if (to < from) from = to = Math.min(highest, Math.max(lowest, ideal));
  ideal = Math.min(to, Math.max(from, ideal));
  const starts = new Map<number, number>();
  for (const value of [ideal, from, to]) starts.set(Math.round(value * 1e6), value);
  for (let s = from; s <= to + 1e-9; s += SHOT_STEP) starts.set(Math.round(s * 1e6), Math.min(to, s));
  const ordered = [...starts.values()].sort((a, b) => Math.abs(a - ideal) - Math.abs(b - ideal) || a - b);
  const found = ordered.find((start) => freeOfUsed(start, duration, used));
  return found === undefined ? undefined : round3(found);
}

// A shot of `duration` seconds inside the moment, as centred as possible on `center`.
export function shotStart(moment: MomentRef, duration: number, center: number): number {
  const earliest = moment.startSeconds;
  const latest = moment.startSeconds + moment.durationSeconds - duration;
  return round3(Math.min(Math.max(center - duration / 2, earliest), Math.max(earliest, latest)));
}

const levelStatus = (level: Level): MatchStatus => (INTENT_STATUS_ORDER.includes(level as MatchStatus) ? (level as MatchStatus) : "not_found");

export function buildMomentPlan(input: EditInput): MomentPlan {
  const warnings: string[] = [];
  const sentences = splitScript(input.narration);
  if (sentences.length === 0) throw new Error("The script has no sentences");
  const requirements = extractRequirements(input.narration, input.productName);
  const labels = input.labels ?? [];
  const usable = input.moments.filter((moment) => moment.usable !== false && moment.durationSeconds >= Math.max(input.limits.minDuration, 0.9));
  if (usable.length === 0) throw new Error("No usable moments in the footage scan");

  const matches = matchRequirements(requirements, usable, input.tags, labels);
  let timingSource: MomentPlan["timingSource"] = "word-estimate";
  let timings = sentenceTimings(sentences, input.audioDuration);
  if (input.sentenceSpans) {
    const spans = input.sentenceSpans;
    const usableSpans =
      spans.length === sentences.length &&
      spans.every((span, i) => Number.isFinite(span.start) && Number.isFinite(span.end) && span.end > span.start && (i === 0 || span.start >= spans[i - 1].end - 1e-6)) &&
      Math.abs(spans[spans.length - 1].end - input.audioDuration) <= 0.05;
    if (usableSpans) {
      timings = spans.map((span, i) => ({ start: span.start, end: i === spans.length - 1 ? input.audioDuration : span.end, text: sentences[i] }));
      timingSource = "voice-timings";
    } else warnings.push("The sentence times do not fit the script or the voice length; the word-count estimate is used instead.");
  }
  const byPriority = [...usable].sort((a, b) => a.priority - b.priority || a.id - b.id);
  const candidates: Candidate[] = byPriority.map((moment, rank) => ({
    moment,
    key: momentKey(moment),
    capacity: Math.min(input.limits.maxDuration, moment.durationSeconds),
    rank,
  }));
  const durations = planShotDurations(input.audioDuration, usable.map((moment) => moment.durationSeconds), input.limits);

  // Visual intents: what each sentence asks to see, one per action, ranked against the facts of every window.
  const partTerms = input.partTerms ?? new Set<string>();
  const productTerms = termsOf(input.productName);
  // Cue-level labels given on their own (without facets) still count: each says its cue's generic action.
  const labelFacts: LabelFact[] =
    input.labelFacts ?? labels.map((label) => ({ key: label.key, facets: facetsForCue(label.cue), present: label.present, ...(Number.isFinite(label.startSeconds) ? { startSeconds: label.startSeconds, endSeconds: label.endSeconds } : {}) }));
  const context: MatchContext = { tags: input.tags, labels, labelFacts, clips: input.analyzedClips, checks: input.checks, productTerms, partTerms };
  const windowIndex = buildWindowIndex(usable, context);
  // A sentence with no action of its own that names a part, or a property printed on the packaging, that a person's label speaks
  // to gets a feature intent (feature-mentions.ts), but only when some window really has that label. Otherwise it is planned as before.
  const labelledFacets = labelFacts.filter((fact) => fact.present).map((fact) => fact.facets);
  const sentenceIntents = extractIntents(input.narration, partTerms)
    .map((entry, index) => (requirements[index].kind === "nonvisual" ? { ...entry, intents: [] as VisualIntent[] } : entry))
    .map((entry, index) => {
      if (entry.intents.length > 0 || requirements[index].kind === "nonvisual" || labelledFacets.length === 0) return entry;
      const found = featureIntents(entry.sentence, entry.sentenceIndex, labelledFacets, productTerms).filter((intent) =>
        byPriority.some((moment) => scoreIntent(intent, windowIndex.get(momentKey(moment)) as never, context).score > 0)
      );
      return found.length > 0 ? { ...entry, intents: found.map((intent, k) => ({ ...intent, intentIndex: k })) } : entry;
    });
  const intentRanks: Array<Array<Map<string, IntentRank>>> = sentenceIntents.map((entry) =>
    entry.intents.map((intent) => new Map(rankWindowsForIntent(intent, byPriority, windowIndex, context).map((rank) => [rank.key, rank])))
  );

  // Which sentence (and intent) each window is best evidence for (top few): it is kept for them.
  const reservedFor = new Map<string, Set<string>>();
  const reserve = (key: string, owner: string) => reservedFor.set(key, new Set([...(reservedFor.get(key) ?? []), owner]));
  matches.forEach((match, index) => {
    if (sentenceIntents[index].intents.length > 0 || match.status === "not_needed") return;
    for (const ranked of match.ranked.filter((item) => EVIDENCE_LEVELS.has(item.level) && item.score > 0).slice(0, RESERVE_TOP)) reserve(ranked.key, `${index}`);
  });
  sentenceIntents.forEach((entry, index) =>
    entry.intents.forEach((_, k) => {
      const ranked = [...intentRanks[index][k].values()].filter((item) => EVIDENCE_LEVELS.has(item.level) && item.score > 0).slice(0, RESERVE_TOP);
      for (const item of ranked) reserve(item.key, `${index}.${k}`);
    })
  );

  // Which intent each shot serves, known before anything is chosen (the shot lengths are fixed).
  const shotOwner: Array<{ sentenceIndex: number; intentIndex: number }> = [];
  {
    let at = 0;
    for (const duration of durations) {
      const middle = at + duration / 2;
      const found = timings.findIndex((item) => middle >= item.start && middle < item.end);
      const sentenceIndex = found === -1 ? timings.length - 1 : found;
      const list = sentenceIntents[sentenceIndex].intents;
      let intentIndex = -1;
      if (list.length > 0) {
        const span = timings[sentenceIndex];
        const total = Math.max(1, countWords(sentences[sentenceIndex]));
        intentIndex = list.findIndex((intent) => middle >= span.start + ((span.end - span.start) * intent.wordStart) / total && middle < span.start + ((span.end - span.start) * intent.wordEnd) / total);
        if (intentIndex === -1) intentIndex = middle < span.start ? 0 : list.length - 1;
      }
      shotOwner.push({ sentenceIndex, intentIndex });
      at += duration;
    }
  }
  // A window is claimed by a later intent when it is among the best windows for as many shots as that intent
  // needs. An earlier intent leaves it alone unless it is clearly better for the earlier one: scarce footage
  // goes to the intent it fits, not to whoever speaks first.
  const claims = new Map<string, Array<{ owner: string; score: number; feature: boolean }>>();
  sentenceIntents.forEach((entry, index) =>
    entry.intents.forEach((claimant, k) => {
      const owner = `${index}.${k}`;
      const needed = shotOwner.filter((shot) => shot.sentenceIndex === index && shot.intentIndex === k).length;
      [...intentRanks[index][k].values()]
        .filter((rank) => rank.score >= RESERVE_MIN_SCORE)
        .sort((a, b) => b.score - a.score)
        .slice(0, needed)
        .forEach((rank) => claims.set(rank.key, [...(claims.get(rank.key) ?? []), { owner, score: rank.score, feature: !!claimant.feature }]));
    })
  );
  const ownerOrder = (owner: string): number => {
    const [s, k = "0"] = owner.split(".");
    return Number(s) * 1000 + Number(k);
  };

  const sourceLength = new Map<string, number>();
  for (const moment of input.moments) sourceLength.set(moment.sourceVideo, Math.max(sourceLength.get(moment.sourceVideo) ?? 0, moment.startSeconds + moment.durationSeconds));
  for (const [source, length] of Object.entries(input.sourceDurations ?? {})) if (Number.isFinite(length) && length > 0) sourceLength.set(source, length);

  const used = new Set<string>();
  const usedIntervals = new Map<string, Interval[]>();
  const sourceUses = new Map<string, number>();
  const clips: PlannedMomentClip[] = [];
  const similarity = resolveSimilarity(input.similarity);
  const spans: Array<{ sourceVideo: string; startSeconds: number; endSeconds: number; action?: string }> = [];
  let previousSource: string | null = null;
  let cursor = 0;

  for (const [shotIndex, duration] of durations.entries()) {
    const { sentenceIndex, intentIndex } = shotOwner[shotIndex];
    const requirement = requirements[sentenceIndex];
    const match = matches[sentenceIndex];
    const intents = sentenceIntents[sentenceIndex].intents;
    const intent = intentIndex >= 0 ? intents[intentIndex] : undefined;
    const owner = intent ? `${sentenceIndex}.${intentIndex}` : `${sentenceIndex}`;
    const literal = intent ? true : match.status !== "not_needed";
    const remaining = durations.slice(shotIndex + 1);

    type Best = { candidate: Candidate; total: number; evidence: number; breadth: number; ranked?: RankedMoment; rank?: IntentRank; start: number; focus?: { start?: number; end?: number; center?: number } };
    let best: Best | undefined;
    // First choice: never a duplicate of a shot already chosen. Only if nothing else can fill the shot, a duplicate
    // is allowed (and reported), so the video is always finished.
    for (const allowDuplicates of [false, true]) {
    best = undefined;
    for (const candidate of candidates) {
      if (used.has(candidate.key) || candidate.capacity + SLACK < duration) continue;
      if (coveredFraction(candidate.moment, usedIntervals.get(candidate.moment.sourceVideo)) > MAX_COVERED_FRACTION) continue;
      const ranked = !intent && literal ? rankedByKeyOf(matches, sentenceIndex).get(candidate.key) : undefined;
      const rank = intent ? intentRanks[sentenceIndex][intentIndex].get(candidate.key) : undefined;
      if (ranked?.level === "excluded" || rank?.level === "excluded") continue;
      // The shots still to come must each be able to get a long enough, unused moment.
      const others = candidates.filter((item) => item !== candidate && !used.has(item.key)).map((item) => item.capacity);
      if (!canCover(remaining, others)) continue;

      const hasEvidence = intent ? !!rank && EVIDENCE_LEVELS.has(rank.level) && rank.score > 0 : !!ranked && EVIDENCE_LEVELS.has(ranked.level);
      let evidence = intent ? (hasEvidence ? Math.max(0, rank!.score) : 0) : hasEvidence ? Math.max(0, ranked!.score) : 0;
      // a window claimed by a later intent that needs it at least as much is left for that intent
      if (intent && hasEvidence) {
        const claimed = (claims.get(candidate.key) ?? []).some((claim) => ownerOrder(claim.owner) > ownerOrder(owner) && claim.score >= evidence - RESERVE_SCORE_MARGIN);
        if (claimed) evidence -= RESERVE_EVIDENCE_PENALTY;
      }
      // a window a person labelled for a part named by a LATER sentence is left for that sentence: for a general shot it counts
      // as no evidence (and is less attractive), so any other window is preferred
      const heldForLater = !intent && hasEvidence && (claims.get(candidate.key) ?? []).some((claim) => claim.feature && ownerOrder(claim.owner) > ownerOrder(owner) && claim.score >= evidence - RESERVE_SCORE_MARGIN);
      if (heldForLater) evidence = 0;

      let breadth = intent ? (hasEvidence ? rank!.matchedSlots * 10 + rank!.supporting : 0) : hasEvidence ? ranked!.evidence.filter((item) => EVIDENCE_LEVELS.has(item.level)).length : 0;
      if (heldForLater) breadth = 0;

      // where the shot goes: on the seen or labelled time when there is evidence
      let focus: Best["focus"];
      if (hasEvidence) {
        if (rank && rank.startSeconds !== undefined) focus = { start: rank.startSeconds, end: rank.endSeconds };
        else {
          // the seen time belongs to this window: keep it inside, whatever the tag says
          const seen = evidenceSecond(candidate.moment, intent ? ({ cue: rank!.cue, level: rank!.level } as RankedMoment) : ranked, input.tags, labels);
          focus = { center: Math.min(candidate.moment.startSeconds + candidate.moment.durationSeconds, Math.max(candidate.moment.startSeconds, seen)) };
        }
      }
      const start = placeShot(candidate.moment, duration, focus, sourceLength.get(candidate.moment.sourceVideo) ?? candidate.moment.startSeconds + candidate.moment.durationSeconds, usedIntervals.get(candidate.moment.sourceVideo));
      if (start === undefined) continue;

      // Repetition: against every shot already chosen, by picture and by closeness in the source.
      const span = { sourceVideo: candidate.moment.sourceVideo, startSeconds: start, endSeconds: start + duration, action: intent?.action };
      let repeatShare = 0;
      for (const [other, otherSpan] of spans.entries()) {
        const relation = relateShots(span, otherSpan, input.appearance, similarity);
        if (relation.kind === "duplicate") {
          if (!allowDuplicates) {
            repeatShare = -1;
            break;
          }
          repeatShare += 0.7;
        } else if (relation.kind === "similar") {
          const closeness = similarityCloseness(relation, similarity);
          repeatShare += other === shotIndex - 1 ? 0.5 : 0.15 + 0.15 * closeness;
        }
      }
      if (repeatShare < 0) continue;
      repeatShare = Math.min(0.7, repeatShare);
      // A relevant shot keeps most of its relevance (a different-looking relevant shot still wins, an unrelated one never does);
      // a shot with no evidence just pays in the combined score.
      evidence *= 1 - repeatShare;

      const fallback = fallbackScore(candidate.moment, candidate.rank, candidates.length, input.tags, input.analyzedClips ?? []);
      let total = evidence + FALLBACK_FACTOR * fallback;
      const uses = sourceUses.get(candidate.moment.sourceVideo) ?? 0;
      if (uses === 0) total += NEW_SOURCE_BONUS;
      if (candidate.moment.sourceVideo === previousSource) total -= SOURCE_STREAK_PENALTY;
      total -= Math.min(SOURCE_REPEAT_PENALTY_MAX, SOURCE_REPEAT_PENALTY * uses);
      total -= repeatShare * 0.5;
      const reserved = reservedFor.get(candidate.key);
      if (reserved && !reserved.has(owner) && !hasEvidence) total -= RESERVE_PENALTY;
      if (heldForLater) total -= RESERVE_PENALTY;

      // Order of importance: strength of the evidence, how many of the intent's facets are confirmed,
      // then the combined score (attractiveness, variety, reservations), then T0 priority.
      const same = (x: number, y: number) => Math.abs(x - y) <= 1e-9;
      const better =
        !best ||
        evidence > best.evidence + 1e-9 ||
        (same(evidence, best.evidence) &&
          (breadth > best.breadth ||
            (breadth === best.breadth &&
              (total > best.total + 1e-9 || (same(total, best.total) && candidate.rank < best.candidate.rank)))));
      if (better) best = { candidate, total, evidence, breadth, ranked, rank, start, focus };
    }
    if (best) break;
    }
    if (!best) throw new Error(`No moment can fill shot ${shotIndex + 1} (${duration.toFixed(2)} s)`);

    const { moment } = best.candidate;
    const hasEvidence = intent ? !!best.rank && EVIDENCE_LEVELS.has(best.rank.level) && best.rank.score > 0 : !!best.ranked && EVIDENCE_LEVELS.has(best.ranked.level);
    const info = intent
      ? describeIntent(intent, intentIndex, hasEvidence ? best.rank : undefined, requirement, moment, sentenceIndex)
      : describe(literal, hasEvidence ? best.ranked : undefined, requirement, moment, sentenceIndex);
    clips.push({
      sourceVideo: moment.sourceVideo,
      sourceStartSeconds: best.start,
      durationSeconds: round3(duration),
      outputDurationSeconds: round3(duration),
      playbackSpeed: 1,
      action: info.note,
      narration: timings[sentenceIndex].text,
      evidence: info,
    });
    spans.push({ sourceVideo: moment.sourceVideo, startSeconds: best.start, endSeconds: best.start + duration, action: intent?.action });
    used.add(best.candidate.key);
    usedIntervals.set(moment.sourceVideo, [...(usedIntervals.get(moment.sourceVideo) ?? []), [best.start, round3(best.start + duration)]]);
    sourceUses.set(moment.sourceVideo, (sourceUses.get(moment.sourceVideo) ?? 0) + 1);
    previousSource = moment.sourceVideo;
    cursor += duration;
  }

  // Rounding must not move the voice length.
  const drift = input.audioDuration - clips.reduce((sum, clip) => sum + clip.outputDurationSeconds, 0);
  if (Math.abs(drift) > 1e-9) {
    const last = clips[clips.length - 1];
    last.outputDurationSeconds = round3(last.outputDurationSeconds + drift);
    last.durationSeconds = last.outputDurationSeconds;
  }

  const reports: SentenceReport[] = sentences.map((sentence, index) => {
    const mine = clips.filter((clip) => clip.evidence.sentenceIndex === index);
    const intents = sentenceIntents[index].intents;
    let status = matches[index].status;
    let needsHumanLabel = matches[index].needsHumanLabel;
    if (intents.length > 0) {
      // a sentence is only as well covered as its weakest intent
      const perIntent = intents.map((item, k) => {
        const top = [...intentRanks[index][k].values()].find((r) => r.score > 0 && EVIDENCE_LEVELS.has(r.level));
        const untrusted = !!item.cue && getCue(item.cue).tier === "untrusted";
        return { status: top ? levelStatus(top.level) : untrusted ? ("unverified" as MatchStatus) : ("not_found" as MatchStatus), needs: untrusted && top?.level !== "verified" };
      });
      const rankOf = (value: MatchStatus) => (INTENT_STATUS_ORDER.includes(value) ? INTENT_STATUS_ORDER.indexOf(value) : INTENT_STATUS_ORDER.length);
      status = perIntent.reduce((worst, item) => (rankOf(item.status) > rankOf(worst) ? item.status : worst), perIntent[0].status);
      needsHumanLabel = perIntent.some((item) => item.needs);
    }
    return {
      sentenceIndex: index,
      sentence,
      start: round3(timings[index].start),
      end: round3(timings[index].end),
      kind: requirements[index].kind,
      status,
      needsHumanLabel,
      shots: mine.length,
      evidenceShots: mine.filter((clip) => clip.evidence.basis === "evidence").length,
      intents: intents.map((item) => ({ clause: item.clause, action: item.action, ...(item.object ? { object: item.object } : {}), ...(item.target ? { target: item.target } : {}), ...(item.part ? { part: item.part } : {}), ...(item.detail ? { detail: item.detail } : {}), ...(item.feature ? { feature: item.feature, featureTerm: item.featureTerm } : {}) })),
    };
  });
  for (const report of reports) {
    if (report.shots === 0) warnings.push(`Sentence ${report.sentenceIndex + 1} has no shot of its own (it is short and falls between shots).`);
    if (report.status !== "not_needed" && report.evidenceShots === 0) {
      warnings.push(`Sentence ${report.sentenceIndex + 1}: no footage with evidence of the described action was used${report.needsHumanLabel ? " (needs a human label)" : ""}.`);
    }
    for (const intent of sentenceIntents[report.sentenceIndex].intents) {
      const served = clips.filter((clip) => clip.evidence.sentenceIndex === report.sentenceIndex && clip.evidence.intent?.index === intent.intentIndex);
      if (served.length === 0) warnings.push(`Sentence ${report.sentenceIndex + 1}: "${intent.clause}" got no shot of its own (too little time).`);
      else if (served.every((clip) => clip.evidence.basis !== "evidence")) warnings.push(`Sentence ${report.sentenceIndex + 1}: no footage with evidence of "${intent.clause}" was used.`);
    }
  }
  validateClips(clips, input.audioDuration, usable, Object.fromEntries(sourceLength));

  // Which shots of the finished plan repeat or resemble each other, and what that means for the viewer.
  const repeats: RepeatedPair[] = [];
  const finalSpans = clips.map((clip) => ({ sourceVideo: clip.sourceVideo, startSeconds: clip.sourceStartSeconds, endSeconds: clip.sourceStartSeconds + clip.durationSeconds, action: clip.evidence.intent?.action }));
  for (let a = 0; a < finalSpans.length; a++) {
    for (let b = a + 1; b < finalSpans.length; b++) {
      const relation = relateShots(finalSpans[a], finalSpans[b], input.appearance, similarity);
      if (relation.kind === "different") continue;
      // without pictures, "similar" by time alone is only worth a note when the shots are neighbours
      if (relation.distance === undefined && b !== a + 1) continue;
      repeats.push({ a: a + 1, b: b + 1, kind: relation.kind, ...(relation.distance !== undefined ? { distance: Math.round(relation.distance * 10) / 10 } : {}), sameFile: relation.sameFile, ...(relation.gap !== undefined ? { gap: Math.round(relation.gap * 100) / 100 } : {}), consecutive: b === a + 1 });
    }
  }
  for (const pair of repeats) {
    const how = `${pair.sameFile ? `same file, ${pair.gap?.toFixed(2)} s apart` : "different files"}${pair.distance !== undefined ? `, picture difference ${pair.distance}` : ""}`;
    if (pair.kind === "duplicate") warnings.push(`Shots ${pair.a} and ${pair.b} repeat the same footage (${how}): not enough distinct footage for this part of the script.`);
    else if (pair.consecutive) warnings.push(`Shots ${pair.a} and ${pair.b} follow each other and look alike (${how}).`);
  }
  return { timingSource, pictureData: !!input.appearance && Object.keys(input.appearance).length > 0, repeats, clips, sentences: reports, warnings };
}

function rankedByKeyOf(matches: RequirementMatch[], index: number): Map<string, RankedMoment> {
  return new Map(matches[index].ranked.map((item) => [item.key, item]));
}

const slotNote = (intent: VisualIntent, slots: IntentRank["slots"] | undefined): string => {
  const notes: string[] = [];
  const names: Record<string, string> = { target: "destination", part: "part", object: "object" };
  for (const slot of ["target", "part", "object"] as const) {
    if (!intent[slot]) continue;
    const status = slots?.[slot];
    if (status === "conflict") notes.push(`${names[slot]} does not match: ${intent[slot]}`);
    else if (status === "unknown" || status === undefined) notes.push(`${names[slot]} not checked: ${intent[slot]}`);
  }
  return notes.length ? ` [${notes.join("; ")}]` : "";
};

// What the viewer may be told about a shot that serves a visual intent. A fallback is never described as the action.
function describeIntent(intent: VisualIntent, index: number, rank: IntentRank | undefined, requirement: VisualRequirement, moment: MomentRef, sentenceIndex: number): ShotEvidence {
  const facets = { index, action: intent.action, ...(intent.object ? { object: intent.object } : {}), ...(intent.target ? { target: intent.target } : {}), ...(intent.part ? { part: intent.part } : {}) };
  const phrase = [intent.action, intent.object, intent.target ? `into ${intent.target}` : undefined, intent.part].filter(Boolean).join(" ");
  if (intent.feature) {
    const term = intent.featureTerm ?? "";
    if (rank && EVIDENCE_LEVELS.has(rank.level) && rank.score > 0) {
      const note =
        intent.feature === "claim"
          ? `Printed text only: the packaging says "${term}" (a marketing claim, NOT verified by the footage) (moment #${moment.id})`
          : `Verified by a human label: shows the ${term}; what the listing claims about it is not verified (moment #${moment.id})`;
      return { basis: "evidence", sentenceIndex, momentId: moment.id, level: rank.level, intent: facets, slots: rank.slots, note };
    }
    const nothing = intent.feature === "claim" ? `no more footage with "${term}" printed on it` : `no more labelled footage of the ${term}`;
    return { basis: "fallback", sentenceIndex, momentId: moment.id, intent: facets, note: `Product shot: ${nothing} (moment #${moment.id})` };
  }
  if (rank && EVIDENCE_LEVELS.has(rank.level) && rank.score > 0) {
    const what = rank.cue && rank.source !== "description" ? readable(rank.cue) : phrase;
    const note =
      rank.source === "verification"
        ? `${rank.level === "likely" ? "Likely" : "Possible"} match from a Vision check, not confirmed: ${phrase}${slotNote(intent, rank.slots)} (moment #${moment.id})`
        : rank.source === "description"
        ? `Possible match, not confirmed (from the clip description): ${phrase}${slotNote(intent, rank.slots)} (moment #${moment.id})`
        : rank.level === "possible"
          ? `Possible match, not confirmed: ${what}${slotNote(intent, rank.slots)} (moment #${moment.id})`
          : `${rank.level === "verified" ? "Verified by a human label" : rank.level === "confirmed" ? "Confirmed by Vision" : "Likely, seen in two frames"}: ${what}${slotNote(intent, rank.slots)} (moment #${moment.id})`;
    return { basis: "evidence", sentenceIndex, momentId: moment.id, level: rank.level, ...(rank.cue ? { cue: rank.cue } : {}), intent: facets, slots: rank.slots, note };
  }
  const cue = intent.cue;
  const untrusted = !!cue && getCue(cue).tier === "untrusted";
  return {
    basis: "fallback",
    sentenceIndex,
    momentId: moment.id,
    intent: facets,
    note: `Fallback product shot: no confirmed footage of ${cue ? readable(cue) : phrase}${untrusted ? " (this cue cannot be verified without a human label)" : ""} (moment #${moment.id})`,
  };
}

// What the viewer may be told about this shot. A fallback is never described as the action.
function describe(
  literal: boolean,
  ranked: RankedMoment | undefined,
  requirement: VisualRequirement,
  moment: MomentRef,
  sentenceIndex: number
): ShotEvidence {
  if (literal && ranked && EVIDENCE_LEVELS.has(ranked.level) && ranked.cue) {
    const cue = readable(ranked.cue);
    const note =
      ranked.level === "possible"
        ? `Possible match, not confirmed: ${cue} (moment #${moment.id})`
        : `${ranked.level === "verified" ? "Verified by a human label" : ranked.level === "confirmed" ? "Confirmed by Vision" : "Likely, seen in two frames"}: ${cue} (moment #${moment.id})`;
    return { basis: "evidence", sentenceIndex, momentId: moment.id, level: ranked.level, cue: ranked.cue, note };
  }
  if (literal) {
    const cues = requirement.cues.map((entry) => readable(entry.cue)).join(" / ");
    const untrusted = requirement.cues.every((entry) => entry.tier === "untrusted");
    return {
      basis: "fallback",
      sentenceIndex,
      momentId: moment.id,
      note: `Fallback product shot: no confirmed footage of ${cues}${untrusted ? " (this cue cannot be verified without a human label)" : ""} (moment #${moment.id})`,
    };
  }
  return { basis: "generic", sentenceIndex, momentId: moment.id, note: `Product shot (moment #${moment.id})` };
}

// --- Validation --------------------------------------------------------------------------------------

export function validateClips(clips: PlannedMomentClip[], audioDuration: number, moments: MomentRef[], sourceDurations?: Record<string, number>): void {
  const total = clips.reduce((sum, clip) => sum + clip.outputDurationSeconds, 0);
  if (Math.abs(total - audioDuration) > 0.01) throw new Error(`The shots last ${total.toFixed(3)} s but the voice lasts ${audioDuration.toFixed(3)} s`);
  const byId = new Map(moments.map((moment) => [moment.id, moment]));
  const usedIds = new Set<number>();
  for (const clip of clips) {
    if (clip.playbackSpeed !== 1) throw new Error(`Playback speed ${clip.playbackSpeed} is not 1.0`);
    if (Math.abs(clip.durationSeconds - clip.outputDurationSeconds) > SLACK) throw new Error("A shot's source length differs from its output length");
    const moment = byId.get(clip.evidence.momentId);
    if (!moment) throw new Error(`A shot refers to an unknown moment #${clip.evidence.momentId}`);
    if (usedIds.has(moment.id)) throw new Error(`Moment #${moment.id} is used twice`);
    usedIds.add(moment.id);
    // A shot may run across the edges of its window (the footage is continuous), but it starts from that
    // window, stays in the same source video and inside it.
    const shared = Math.min(clip.sourceStartSeconds + clip.durationSeconds, moment.startSeconds + moment.durationSeconds) - Math.max(clip.sourceStartSeconds, moment.startSeconds);
    if (clip.sourceVideo !== moment.sourceVideo || shared < 0.3 - 1e-9) {
      throw new Error(`Shot ${clip.sourceStartSeconds}+${clip.durationSeconds} does not touch moment #${moment.id}`);
    }
    if (clip.sourceStartSeconds < -1e-9) throw new Error(`Shot ${clip.sourceStartSeconds}+${clip.durationSeconds} starts before ${clip.sourceVideo}`);
    const length = sourceDurations?.[clip.sourceVideo];
    if (length !== undefined && clip.sourceStartSeconds + clip.durationSeconds > length + 0.05) {
      throw new Error(`Shot ${clip.sourceStartSeconds}+${clip.durationSeconds} is outside ${clip.sourceVideo}`);
    }
  }
  for (const [index, a] of clips.entries()) {
    for (const b of clips.slice(index + 1)) {
      if (
        a.sourceVideo === b.sourceVideo &&
        a.sourceStartSeconds < b.sourceStartSeconds + b.durationSeconds - 0.05 &&
        b.sourceStartSeconds < a.sourceStartSeconds + a.durationSeconds - 0.05
      ) {
        throw new Error(`Planned shots overlap in ${a.sourceVideo} at ${a.sourceStartSeconds} and ${b.sourceStartSeconds}`);
      }
    }
  }
}

// Every shot must also lie inside its real source video.
export function validateInsideSources(clips: Array<{ sourceVideo: string; sourceStartSeconds: number; durationSeconds: number }>, sourceDurations: Map<string, number>): void {
  for (const clip of clips) {
    const length = sourceDurations.get(clip.sourceVideo);
    if (length === undefined) throw new Error(`The length of ${clip.sourceVideo} is unknown`);
    if (clip.sourceStartSeconds < 0 || clip.sourceStartSeconds + clip.durationSeconds > length + 0.05) {
      throw new Error(`Shot ${clip.sourceStartSeconds}+${clip.durationSeconds} is outside ${clip.sourceVideo}`);
    }
  }
}
