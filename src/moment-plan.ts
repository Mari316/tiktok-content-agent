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
  type MomentRef,
  type MomentTagsFile,
  type RankedMoment,
  type RequirementMatch,
} from "./moment-tags.js";
import type { CueName } from "./visual-cues.js";
import { extractRequirements, splitScript, type VisualRequirement } from "./visual-requirements.js";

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
const NEUTRAL_QUALITY = 0.4;

export type QualityClip = {
  sourceVideo: string;
  startSeconds: number;
  durationSeconds: number;
  productVisibility?: string;
  editingValue?: string;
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
  limits: DurationLimits;
};

export type Basis = "evidence" | "fallback" | "generic";

export type ShotEvidence = {
  basis: Basis;
  sentenceIndex: number;
  momentId: number;
  level?: Level;
  cue?: CueName;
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
};

export type MomentPlan = {
  clips: PlannedMomentClip[];
  sentences: SentenceReport[];
  warnings: string[];
};

// --- Small helpers ----------------------------------------------------------------------------

// Same estimate as the existing planner: the voice is divided between sentences by word count.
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
function evidenceSecond(moment: MomentRef, ranked: RankedMoment | undefined, tags: MomentTagsFile | undefined): number {
  const middle = moment.startSeconds + moment.durationSeconds / 2;
  const fallback = Number.isFinite(moment.peakSeconds) ? (moment.peakSeconds as number) : middle;
  if (!ranked?.cue || !EVIDENCE_LEVELS.has(ranked.level)) return fallback;
  const frame = tags?.tags[momentKey(moment)]?.frames.find((item) => item.answers[ranked.cue as CueName] === true);
  return frame ? frame.seconds : fallback;
}

// A shot of `duration` seconds inside the moment, as centred as possible on `center`.
export function shotStart(moment: MomentRef, duration: number, center: number): number {
  const earliest = moment.startSeconds;
  const latest = moment.startSeconds + moment.durationSeconds - duration;
  return round3(Math.min(Math.max(center - duration / 2, earliest), Math.max(earliest, latest)));
}

// --- The plan ----------------------------------------------------------------------------------

type Candidate = { moment: MomentRef; key: string; capacity: number; rank: number };

export function buildMomentPlan(input: EditInput): MomentPlan {
  const warnings: string[] = [];
  const sentences = splitScript(input.narration);
  if (sentences.length === 0) throw new Error("The script has no sentences");
  const requirements = extractRequirements(input.narration, input.productName);
  const labels = input.labels ?? [];
  const usable = input.moments.filter((moment) => moment.usable !== false && moment.durationSeconds >= Math.max(input.limits.minDuration, 0.9));
  if (usable.length === 0) throw new Error("No usable moments in the footage scan");

  const matches = matchRequirements(requirements, usable, input.tags, labels);
  const timings = sentenceTimings(sentences, input.audioDuration);
  const byPriority = [...usable].sort((a, b) => a.priority - b.priority || a.id - b.id);
  const candidates: Candidate[] = byPriority.map((moment, rank) => ({
    moment,
    key: momentKey(moment),
    capacity: Math.min(input.limits.maxDuration, moment.durationSeconds),
    rank,
  }));
  const durations = planShotDurations(input.audioDuration, usable.map((moment) => moment.durationSeconds), input.limits);

  // Which sentence each moment is best evidence for (top few per sentence): it is kept for them.
  const reservedFor = new Map<string, Set<number>>();
  matches.forEach((match, index) => {
    if (match.status === "not_needed") return;
    for (const ranked of match.ranked.filter((item) => EVIDENCE_LEVELS.has(item.level) && item.score > 0).slice(0, RESERVE_TOP)) {
      reservedFor.set(ranked.key, new Set([...(reservedFor.get(ranked.key) ?? []), index]));
    }
  });

  const rankedByKey = matches.map((match) => new Map(match.ranked.map((item) => [item.key, item])));
  const used = new Set<string>();
  const sourceUses = new Map<string, number>();
  const clips: PlannedMomentClip[] = [];
  let previousSource: string | null = null;
  let cursor = 0;

  for (const [shotIndex, duration] of durations.entries()) {
    const midpoint = cursor + duration / 2;
    const found = timings.findIndex((item) => midpoint >= item.start && midpoint < item.end);
    const sentenceIndex = found === -1 ? timings.length - 1 : found;
    const requirement = requirements[sentenceIndex];
    const match = matches[sentenceIndex];
    const literal = match.status !== "not_needed";
    const remaining = durations.slice(shotIndex + 1);

    let best: { candidate: Candidate; total: number; evidence: number; breadth: number; ranked?: RankedMoment } | undefined;
    for (const candidate of candidates) {
      if (used.has(candidate.key) || candidate.capacity + SLACK < duration) continue;
      const ranked = literal ? rankedByKey[sentenceIndex].get(candidate.key) : undefined;
      if (ranked?.level === "excluded") continue;
      // The shots still to come must each be able to get a long enough, unused moment.
      const others = candidates.filter((item) => item !== candidate && !used.has(item.key)).map((item) => item.capacity);
      if (!canCover(remaining, others)) continue;

      const hasEvidence = !!ranked && EVIDENCE_LEVELS.has(ranked.level);
      const evidence = hasEvidence ? Math.max(0, ranked!.score) : 0;
      const breadth = hasEvidence ? ranked!.evidence.filter((item) => EVIDENCE_LEVELS.has(item.level)).length : 0;
      const fallback = fallbackScore(candidate.moment, candidate.rank, candidates.length, input.tags, input.analyzedClips ?? []);
      let total = evidence + FALLBACK_FACTOR * fallback;
      const uses = sourceUses.get(candidate.moment.sourceVideo) ?? 0;
      if (uses === 0) total += NEW_SOURCE_BONUS;
      if (candidate.moment.sourceVideo === previousSource) total -= SOURCE_STREAK_PENALTY;
      total -= Math.min(SOURCE_REPEAT_PENALTY_MAX, SOURCE_REPEAT_PENALTY * uses);
      const reserved = reservedFor.get(candidate.key);
      if (reserved && !reserved.has(sentenceIndex) && !hasEvidence) total -= RESERVE_PENALTY;

      // Order of importance: strength of the evidence, how many of the sentence's cues have evidence,
      // then the combined score (attractiveness, variety, reservations), then T0 priority.
      const same = (x: number, y: number) => Math.abs(x - y) <= 1e-9;
      const better =
        !best ||
        evidence > best.evidence + 1e-9 ||
        (same(evidence, best.evidence) &&
          (breadth > best.breadth ||
            (breadth === best.breadth &&
              (total > best.total + 1e-9 || (same(total, best.total) && candidate.rank < best.candidate.rank)))));
      if (better) best = { candidate, total, evidence, breadth, ranked };
    }
    if (!best) throw new Error(`No moment can fill shot ${shotIndex + 1} (${duration.toFixed(2)} s)`);

    const { moment } = best.candidate;
    const hasEvidence = !!best.ranked && EVIDENCE_LEVELS.has(best.ranked.level);
    const start = shotStart(moment, duration, evidenceSecond(moment, hasEvidence ? best.ranked : undefined, input.tags));
    const info = describe(literal, hasEvidence ? best.ranked : undefined, requirement, moment, sentenceIndex);
    clips.push({
      sourceVideo: moment.sourceVideo,
      sourceStartSeconds: start,
      durationSeconds: round3(duration),
      outputDurationSeconds: round3(duration),
      playbackSpeed: 1,
      action: info.note,
      narration: timings[sentenceIndex].text,
      evidence: info,
    });
    used.add(best.candidate.key);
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
    return {
      sentenceIndex: index,
      sentence,
      start: round3(timings[index].start),
      end: round3(timings[index].end),
      kind: requirements[index].kind,
      status: matches[index].status,
      needsHumanLabel: matches[index].needsHumanLabel,
      shots: mine.length,
      evidenceShots: mine.filter((clip) => clip.evidence.basis === "evidence").length,
    };
  });
  for (const report of reports) {
    if (report.shots === 0) warnings.push(`Sentence ${report.sentenceIndex + 1} has no shot of its own (it is short and falls between shots).`);
    if (report.status !== "not_needed" && report.evidenceShots === 0) {
      warnings.push(`Sentence ${report.sentenceIndex + 1}: no footage with evidence of the described action was used${report.needsHumanLabel ? " (needs a human label)" : ""}.`);
    }
  }
  validateClips(clips, input.audioDuration, usable);
  return { clips, sentences: reports, warnings };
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

export function validateClips(clips: PlannedMomentClip[], audioDuration: number, moments: MomentRef[]): void {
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
    if (
      clip.sourceVideo !== moment.sourceVideo ||
      clip.sourceStartSeconds < moment.startSeconds - 0.0005 ||
      clip.sourceStartSeconds + clip.durationSeconds > moment.startSeconds + moment.durationSeconds + 0.0005
    ) {
      throw new Error(`Shot ${clip.sourceStartSeconds}+${clip.durationSeconds} leaves moment #${moment.id}`);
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
