// Stage T1-b: what Vision said about each moment, how much of it can be believed, and which
// moments match each script requirement. Pure functions: no files, no AI, no product names.
//
// Files (written by later stages, read here):
//   moment-tags.json    what the model answered per moment and frame, keyed by source|start|duration
//   moment-labels.json  explicit human labels (the only way an untrusted cue can be verified)
//
// Reading a model answer
//   unknown     no valid answer (never analyzed, missing, invalid): NOT the same as "no"
//   none        analyzed, answered "no": no evidence (a "no" never counts against a moment)
//   unverified  an untrusted cue (button press) answered "yes": recorded, but worth nothing alone
//   possible    an uncertain cue answered "yes" once
//   likely      an uncertain cue answered "yes" in two independent frames
//   confirmed   a reliable cue answered "yes"
//   verified    a human label says the cue is present (the only route to "verified")
//   excluded    a human label says the cue is NOT present (overrides the model)

import { CUE_NAMES, getCue, isCueName, type CueName } from "./visual-cues.js";
import type { VisualRequirement } from "./visual-requirements.js";

export const MOMENT_TAGS_FORMAT = "moment-tags/1";
export const MOMENT_LABELS_FORMAT = "moment-labels/1";
// Two frames count as independent when they are at least this far apart (seconds). Frames closer
// than this usually show the same moment and repeat the same mistake: in the Iced Tea Maker run
// two "loose tea" yes answers 0.5 s apart were one stream of water poured into the machine.
export const INDEPENDENT_FRAME_GAP = 1.0;

export type Answer = boolean | null;
export type FrameRole = "primary" | "confirmation";

export type FrameAnswers = {
  seconds: number;
  role: FrameRole;
  // Cues the model was asked about; an invalid answer is stored as null (unknown).
  answers: Partial<Record<CueName, Answer>>;
};

export type MomentTag = {
  // source|start|duration, like every other cache key in the project. Moment ids may change; this does not.
  key: string;
  // Id the moment had when it was analyzed (informational only).
  momentId?: number;
  sourceVideo: string;
  startSeconds: number;
  durationSeconds: number;
  frames: FrameAnswers[];
};

export type MomentTagsFile = {
  format: typeof MOMENT_TAGS_FORMAT;
  // Version of the cue panel and its wording; a change invalidates older answers.
  panelVersion: number;
  model: string;
  cues: CueName[];
  tags: Record<string, MomentTag>;
};

export type HumanLabel = {
  key: string;
  cue: CueName;
  present: boolean;
  note?: string;
  // Seconds of the source video the label is about (moment-labels/2); lets a shot centre on it.
  startSeconds?: number;
  endSeconds?: number;
};
export type MomentLabelsFile = { format: typeof MOMENT_LABELS_FORMAT; labels: HumanLabel[] };

// The part of a T0 moment that matters here (moments.json entries fit).
export type MomentRef = {
  id: number;
  sourceVideo: string;
  startSeconds: number;
  durationSeconds: number;
  priority: number;
  quiet: boolean;
  peakSeconds?: number;
  usable?: boolean;
};

export type Level =
  | "verified"
  | "confirmed"
  | "likely"
  | "possible"
  | "unverified"
  | "none"
  | "unknown"
  | "excluded";

// Ranking weights. Only evidence counts: none, unknown and unverified are worth nothing, and
// only a human exclusion is negative.
export const LEVEL_WEIGHT: Readonly<Record<Level, number>> = Object.freeze({
  verified: 1,
  confirmed: 0.9,
  likely: 0.6,
  possible: 0.3,
  unverified: 0,
  none: 0,
  unknown: 0,
  excluded: -1,
});
const SUPPORTING_FACTOR = 0.5;

export const momentKey = (moment: { sourceVideo: string; startSeconds: number; durationSeconds: number }): string =>
  `${moment.sourceVideo}|${moment.startSeconds}|${moment.durationSeconds}`;

// --- Reading and writing the files ------------------------------------------------

export function normalizeAnswers(raw: unknown): Partial<Record<CueName, Answer>> {
  const out: Partial<Record<CueName, Answer>> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (isCueName(name)) out[name] = typeof value === "boolean" ? value : null;
  }
  return out;
}

const compareTags = (a: MomentTag, b: MomentTag) =>
  a.sourceVideo < b.sourceVideo ? -1 : a.sourceVideo > b.sourceVideo ? 1 : a.startSeconds - b.startSeconds || a.durationSeconds - b.durationSeconds;

// Same content, same bytes: tags sorted by source and time, frames by time.
export function normalizeFile(file: MomentTagsFile): MomentTagsFile {
  const tags = Object.values(file.tags)
    .map((tag) => ({ ...tag, frames: [...tag.frames].sort((a, b) => a.seconds - b.seconds) }))
    .sort(compareTags);
  return { ...file, tags: Object.fromEntries(tags.map((tag) => [tag.key, tag])) };
}

export function emptyFile(model: string, panelVersion: number, cues: CueName[]): MomentTagsFile {
  return { format: MOMENT_TAGS_FORMAT, panelVersion, model, cues: [...cues], tags: {} };
}

export type ParsedTags =
  | { status: "ok"; file: MomentTagsFile; problems: string[] }
  | { status: "invalid"; reason: string };

// Tolerant reader: bad entries are dropped (and listed) instead of failing the whole file.
export function parseTagsFile(raw: unknown): ParsedTags {
  if (!raw || typeof raw !== "object") return { status: "invalid", reason: "not an object" };
  const data = raw as Record<string, unknown>;
  if (data.format !== MOMENT_TAGS_FORMAT) return { status: "invalid", reason: `format is not ${MOMENT_TAGS_FORMAT}` };
  if (!Number.isInteger(data.panelVersion)) return { status: "invalid", reason: "panelVersion is missing" };
  const problems: string[] = [];
  const tags: Record<string, MomentTag> = {};
  const entries = data.tags && typeof data.tags === "object" ? Object.entries(data.tags as Record<string, unknown>) : [];
  for (const [name, value] of entries) {
    const tag = value as Partial<MomentTag> | null;
    if (!tag || typeof tag.sourceVideo !== "string" || !Number.isFinite(tag.startSeconds) || !Number.isFinite(tag.durationSeconds)) {
      problems.push(`tag ${name} dropped: missing source or time`);
      continue;
    }
    const key = momentKey(tag as MomentTag);
    if (key !== name) problems.push(`tag ${name} re-keyed as ${key}`);
    const frames: FrameAnswers[] = [];
    for (const frame of Array.isArray(tag.frames) ? tag.frames : []) {
      if (!frame || !Number.isFinite((frame as FrameAnswers).seconds)) {
        problems.push(`tag ${key}: a frame without a time was dropped`);
        continue;
      }
      frames.push({
        seconds: (frame as FrameAnswers).seconds,
        role: (frame as FrameAnswers).role === "confirmation" ? "confirmation" : "primary",
        answers: normalizeAnswers((frame as FrameAnswers).answers),
      });
    }
    tags[key] = {
      key,
      ...(Number.isInteger(tag.momentId) ? { momentId: tag.momentId } : {}),
      sourceVideo: tag.sourceVideo,
      startSeconds: tag.startSeconds as number,
      durationSeconds: tag.durationSeconds as number,
      frames,
    };
  }
  const cues = Array.isArray(data.cues) ? (data.cues as unknown[]).filter(isCueName) : [];
  return {
    status: "ok",
    file: normalizeFile({
      format: MOMENT_TAGS_FORMAT,
      panelVersion: data.panelVersion as number,
      model: typeof data.model === "string" ? data.model : "",
      cues,
      tags,
    }),
    problems,
  };
}

export function parseLabelsFile(raw: unknown): { labels: HumanLabel[]; problems: string[] } {
  const problems: string[] = [];
  if (!raw || typeof raw !== "object" || (raw as { format?: unknown }).format !== MOMENT_LABELS_FORMAT) {
    return { labels: [], problems: [`labels file ignored: format is not ${MOMENT_LABELS_FORMAT}`] };
  }
  const labels: HumanLabel[] = [];
  const list = (raw as { labels?: unknown }).labels;
  for (const item of Array.isArray(list) ? list : []) {
    const label = item as Partial<HumanLabel> | null;
    if (!label || typeof label.key !== "string" || !isCueName(label.cue) || typeof label.present !== "boolean") {
      problems.push(`label ignored: ${JSON.stringify(item)}`);
      continue;
    }
    labels.push({ key: label.key, cue: label.cue, present: label.present, ...(typeof label.note === "string" ? { note: label.note } : {}) });
  }
  return { labels, problems };
}

export function makeTag(moment: MomentRef, frames: FrameAnswers[]): MomentTag {
  return {
    key: momentKey(moment),
    momentId: moment.id,
    sourceVideo: moment.sourceVideo,
    startSeconds: moment.startSeconds,
    durationSeconds: moment.durationSeconds,
    frames: frames.map((frame) => ({ ...frame, answers: normalizeAnswers(frame.answers) })),
  };
}

// Adds or replaces one moment's tag without touching the others (incremental caching).
export function upsertTag(file: MomentTagsFile, tag: MomentTag): MomentTagsFile {
  return normalizeFile({ ...file, tags: { ...file.tags, [tag.key]: tag } });
}

// Older answers are void when the panel version changes.
export function isStale(file: MomentTagsFile, panelVersion: number): boolean {
  return file.panelVersion !== panelVersion;
}

// Moments that still need an analysis, in priority order. Nothing is ever left out because of
// motion; a moment only drops off the list once it has an answer for every requested cue.
export function pendingMoments(
  moments: MomentRef[],
  file: MomentTagsFile | undefined,
  options: { panelVersion: number; cues: CueName[]; retryUnknown?: boolean }
): MomentRef[] {
  const usable = file && !isStale(file, options.panelVersion) ? file : undefined;
  const retry = options.retryUnknown ?? true;
  return [...moments]
    .sort((a, b) => a.priority - b.priority || a.id - b.id)
    .filter((moment) => {
      const tag = usable?.tags[momentKey(moment)];
      if (!tag) return true;
      if (!retry) return false;
      return options.cues.some((cue) => !tag.frames.some((frame) => typeof frame.answers[cue] === "boolean"));
    });
}

// --- Evidence ---------------------------------------------------------------------

export type CueEvidence = {
  cue: CueName;
  level: Level;
  weight: number;
  source: "human" | "model" | "none";
  yes: number;
  no: number;
};

function distinctYesFrames(frames: FrameAnswers[], cue: CueName): number {
  const seconds = frames.filter((frame) => frame.answers[cue] === true).map((frame) => frame.seconds).sort((a, b) => a - b);
  let count = 0;
  let last = -Infinity;
  for (const value of seconds) {
    if (value - last >= INDEPENDENT_FRAME_GAP - 1e-9) {
      count++;
      last = value;
    }
  }
  return count;
}

// What the answers about one cue for one moment amount to. `labels` are the human labels of this moment.
export function cueEvidence(cue: CueName, tag: MomentTag | undefined, labels: HumanLabel[] = []): CueEvidence {
  const mine = labels.filter((label) => label.cue === cue);
  const human = mine[mine.length - 1]; // the last label wins
  const frames = tag?.frames ?? [];
  const yes = frames.filter((frame) => frame.answers[cue] === true).length;
  const no = frames.filter((frame) => frame.answers[cue] === false).length;
  const build = (level: Level, source: CueEvidence["source"]): CueEvidence => ({ cue, level, weight: LEVEL_WEIGHT[level], source, yes, no });

  if (human) return build(human.present ? "verified" : "excluded", "human");
  if (yes + no === 0) return build("unknown", "none");
  if (yes === 0) return build("none", "model");

  const tier = getCue(cue).tier;
  if (tier === "reliable") return build("confirmed", "model");
  if (tier === "uncertain") return build(distinctYesFrames(frames, cue) >= 2 ? "likely" : "possible", "model");
  return build("unverified", "model");
}

// --- Matching moments to requirements ------------------------------------------------

export type RankedMoment = {
  id: number;
  key: string;
  sourceVideo: string;
  startSeconds: number;
  durationSeconds: number;
  priority: number;
  quiet: boolean;
  peakSeconds?: number;
  score: number;
  level: Level;
  cue?: CueName;
  evidence: CueEvidence[];
  // False when the moment has no valid answer at all.
  analyzed: boolean;
};

export type MatchStatus = "verified" | "confirmed" | "likely" | "possible" | "unverified" | "not_found" | "unknown" | "not_needed";

export type RequirementMatch = {
  sentenceIndex: number;
  sentence: string;
  status: MatchStatus;
  // Only a human label can settle it (everything the requirement rests on is untrusted).
  needsHumanLabel: boolean;
  // Every moment, best first: nothing is dropped, quiet moments included. Empty when no shot is needed.
  ranked: RankedMoment[];
  best?: RankedMoment;
  analyzedMoments: number;
  totalMoments: number;
};

const STATUS_FROM_LEVEL: Partial<Record<Level, MatchStatus>> = {
  verified: "verified",
  confirmed: "confirmed",
  likely: "likely",
  possible: "possible",
  unverified: "unverified",
};
const STATUS_ORDER: MatchStatus[] = ["verified", "confirmed", "likely", "possible", "unverified"];

function labelsByKey(labels: HumanLabel[]): Map<string, HumanLabel[]> {
  const map = new Map<string, HumanLabel[]>();
  for (const label of labels) map.set(label.key, [...(map.get(label.key) ?? []), label]);
  return map;
}

function rankOne(requirement: VisualRequirement, moment: MomentRef, tag: MomentTag | undefined, labels: HumanLabel[]): RankedMoment {
  const evidence = requirement.cues.map((entry) => cueEvidence(entry.cue, tag, labels));
  let score = -Infinity;
  let best: CueEvidence | undefined;
  requirement.cues.forEach((entry, index) => {
    const value = evidence[index].weight * (entry.role === "supporting" ? SUPPORTING_FACTOR : 1);
    if (value > score) {
      score = value;
      best = evidence[index];
    }
  });
  const analyzed = !!tag && tag.frames.some((frame) => Object.values(frame.answers).some((answer) => typeof answer === "boolean"));
  return {
    id: moment.id,
    key: momentKey(moment),
    sourceVideo: moment.sourceVideo,
    startSeconds: moment.startSeconds,
    durationSeconds: moment.durationSeconds,
    priority: moment.priority,
    quiet: moment.quiet,
    ...(moment.peakSeconds !== undefined ? { peakSeconds: moment.peakSeconds } : {}),
    score: Math.round(score * 1e6) / 1e6,
    level: best?.level ?? "unknown",
    ...(best && best.level !== "unknown" && best.level !== "none" ? { cue: best.cue } : {}),
    evidence,
    analyzed,
  };
}

// Ranks every moment for one requirement: best evidence first; equal evidence keeps the T0
// priority order, then the id. Quiet moments are ranked by their evidence like any other.
export function matchRequirement(
  requirement: VisualRequirement,
  moments: MomentRef[],
  file: MomentTagsFile | undefined,
  labels: HumanLabel[] = []
): RequirementMatch {
  const total = moments.length;
  if (!requirement.needsLiteralShot || requirement.cues.length === 0) {
    return { sentenceIndex: requirement.sentenceIndex, sentence: requirement.sentence, status: "not_needed", needsHumanLabel: false, ranked: [], analyzedMoments: 0, totalMoments: total };
  }
  const byKey = labelsByKey(labels);
  const ranked = moments
    .map((moment) => {
      const key = momentKey(moment);
      return rankOne(requirement, moment, file?.tags[key], byKey.get(key) ?? []);
    })
    .sort((a, b) => b.score - a.score || a.priority - b.priority || a.id - b.id);

  const analyzedMoments = ranked.filter((moment) => moment.analyzed).length;
  const levels = ranked.map((moment) => moment.level);
  const status: MatchStatus =
    STATUS_ORDER.find((candidate) => levels.some((level) => STATUS_FROM_LEVEL[level] === candidate)) ??
    (analyzedMoments < total ? "unknown" : "not_found");
  const verified = status === "verified";
  const untrustedOnly = requirement.cues.every((cue) => cue.tier === "untrusted");
  return {
    sentenceIndex: requirement.sentenceIndex,
    sentence: requirement.sentence,
    status,
    needsHumanLabel: untrustedOnly && !verified,
    ranked,
    ...(ranked[0] && ranked[0].score > 0 ? { best: ranked[0] } : {}),
    analyzedMoments,
    totalMoments: total,
  };
}

export function matchRequirements(
  requirements: VisualRequirement[],
  moments: MomentRef[],
  file: MomentTagsFile | undefined,
  labels: HumanLabel[] = []
): RequirementMatch[] {
  return requirements.map((requirement) => matchRequirement(requirement, moments, file, labels));
}

export type MatchSummary = {
  requirements: number;
  byStatus: Record<MatchStatus, number>;
  needingHumanLabel: number[];
  notFound: number[];
  unknown: number[];
  analyzedMoments: number;
  totalMoments: number;
};

// Sentence indices are listed so a report can name the sentences.
export function summarizeMatches(matches: RequirementMatch[], moments: MomentRef[], file: MomentTagsFile | undefined): MatchSummary {
  const byStatus: Record<MatchStatus, number> = {
    verified: 0, confirmed: 0, likely: 0, possible: 0, unverified: 0, not_found: 0, unknown: 0, not_needed: 0,
  };
  for (const match of matches) byStatus[match.status]++;
  const analyzed = moments.filter((moment) => {
    const tag = file?.tags[momentKey(moment)];
    return !!tag && tag.frames.some((frame) => Object.values(frame.answers).some((answer) => typeof answer === "boolean"));
  }).length;
  return {
    requirements: matches.length,
    byStatus,
    needingHumanLabel: matches.filter((match) => match.needsHumanLabel).map((match) => match.sentenceIndex),
    notFound: matches.filter((match) => match.status === "not_found").map((match) => match.sentenceIndex),
    unknown: matches.filter((match) => match.status === "unknown").map((match) => match.sentenceIndex),
    analyzedMoments: analyzed,
    totalMoments: moments.length,
  };
}

// --- Second frames (T1-f) --------------------------------------------------------------------
//
// One frame sees about a second of a 3-second moment. A second frame is spent only where it can
// change an answer about a script requirement that is still unmet, and never on a button press.

// A sampled frame is taken to have "seen" this many seconds on each side of it.
export const FRAME_COVERAGE_RADIUS = 0.5;
// A second frame must show at least this many seconds the first one did not (explore lane).
export const MIN_ADDED_COVERAGE = 0.5;
export const MAX_CORROBORATE_PER_REQUIREMENT = 2;
const PRIORITY_WEIGHT = 0.6;
const COVERAGE_WEIGHT = 0.4;

// Adds one frame to an existing tag without touching its other frames. A frame at the same second
// merges its answers instead. A moment without a tag is left alone (the first frame comes first).
export function appendFrame(file: MomentTagsFile, key: string, frame: FrameAnswers): MomentTagsFile {
  const tag = file.tags[key];
  if (!tag) return file;
  const incoming: FrameAnswers = { seconds: frame.seconds, role: frame.role, answers: normalizeAnswers(frame.answers) };
  const same = tag.frames.find((existing) => Math.abs(existing.seconds - incoming.seconds) < 1e-9);
  const frames = same
    ? tag.frames.map((existing) => (existing === same ? { ...existing, answers: { ...existing.answers, ...incoming.answers } } : existing))
    : [...tag.frames, incoming];
  return normalizeFile({ ...file, tags: { ...file.tags, [key]: { ...tag, frames } } });
}

function coveredSeconds(moment: { startSeconds: number; durationSeconds: number }, seconds: number[]): number {
  const end = moment.startSeconds + moment.durationSeconds;
  const spans = seconds
    .map((t) => [Math.max(moment.startSeconds, t - FRAME_COVERAGE_RADIUS), Math.min(end, t + FRAME_COVERAGE_RADIUS)] as const)
    .filter(([a, b]) => b > a)
    .sort((a, b) => a[0] - b[0]);
  let total = 0;
  let reach = -Infinity;
  for (const [a, b] of spans) {
    const from = Math.max(a, reach);
    if (b > from) total += b - from;
    reach = Math.max(reach, b);
  }
  return total;
}

// Seconds of the moment a new frame would show that the existing frames did not.
export function addedCoverage(moment: { startSeconds: number; durationSeconds: number }, existing: number[], added: number): number {
  return Math.round((coveredSeconds(moment, [...existing, added]) - coveredSeconds(moment, existing)) * 1e6) / 1e6;
}

export type SecondFrameTarget = {
  key: string;
  momentId: number;
  seconds: number;
  // Only cues that can be trusted at all (never an untrusted one).
  cues: CueName[];
  // corroborate: the first frame already said yes; explore: nothing seen yet, look at unseen time.
  reason: "corroborate" | "explore";
  sentenceIndexes: number[];
  addedCoverage: number;
};

export type SecondFrameOptions = {
  // How many second frames may be spent in total (the caller subtracts those already in the file).
  limit: number;
  // Where the second frame goes (confirmationFrameSeconds); null when the window is too short.
  pickSecond: (moment: MomentRef, firstSeconds: number) => number | null;
};

type Candidate = { moment: MomentRef; second: number; added: number; reason: "corroborate" | "explore"; explore: number };

const UNMET: ReadonlySet<MatchStatus> = new Set<MatchStatus>(["possible", "unverified", "not_found"]);

// Which moments get a second frame, in the order they should be analysed.
//  - Only requirements that are still unmet are served (best evidence below "likely"; a requirement
//    that is not yet analysed, needs no shot, or rests only on untrusted cues is skipped).
//  - Per requirement two lanes alternate: "explore" (no yes yet; ranked by T0 priority and by how
//    much unseen time the new frame would show) and "corroborate" (first frame said yes; at most
//    MAX_CORROBORATE_PER_REQUIREMENT, and at most half of the budget, so false positives cannot
//    use it all). Requirements take turns, so one sentence cannot use the whole budget.
//  - A human label on a cue settles it: that moment is left alone. Moments that already have a
//    confirmation frame are skipped.
export function selectSecondFrameTargets(
  requirements: VisualRequirement[],
  moments: MomentRef[],
  file: MomentTagsFile | undefined,
  labels: HumanLabel[],
  options: SecondFrameOptions
): SecondFrameTarget[] {
  const limit = Math.max(0, Math.floor(options.limit));
  if (!file || limit === 0 || moments.length === 0) return [];
  const matches = matchRequirements(requirements, moments, file, labels);
  const byPriority = [...moments].sort((a, b) => a.priority - b.priority || a.id - b.id);
  const rank = new Map(byPriority.map((moment, index) => [momentKey(moment), index]));
  const denominator = Math.max(1, moments.length - 1);
  const labelMap = labelsByKey(labels);
  const lanes: Array<{ requirement: VisualRequirement; order: Candidate[] }> = [];

  requirements.forEach((requirement, index) => {
    if (!requirement.needsLiteralShot || !UNMET.has(matches[index].status)) return;
    const askable = requirement.cues.map((entry) => entry.cue).filter((cue) => getCue(cue).tier !== "untrusted");
    if (askable.length === 0) return;

    const explore: Candidate[] = [];
    const corroborate: Candidate[] = [];
    for (const moment of byPriority) {
      const key = momentKey(moment);
      const tag = file.tags[key];
      if (!tag || tag.frames.length === 0 || tag.frames.some((frame) => frame.role === "confirmation")) continue;
      const mine = labelMap.get(key) ?? [];
      if (mine.some((label) => askable.includes(label.cue))) continue;
      const evidence = askable.map((cue) => cueEvidence(cue, tag, mine));
      if (evidence.some((item) => item.weight >= LEVEL_WEIGHT.likely)) continue;
      const first = tag.frames.filter((frame) => frame.role === "primary").map((frame) => frame.seconds);
      if (first.length === 0) continue;
      const second = options.pickSecond(moment, first[0]);
      if (second === null || second === undefined) continue;
      const added = addedCoverage(moment, tag.frames.map((frame) => frame.seconds), second);
      const priorityScore = 1 - (rank.get(key) ?? 0) / denominator;
      if (evidence.some((item) => item.yes > 0)) {
        corroborate.push({ moment, second, added, reason: "corroborate", explore: 0 });
      } else if (added >= MIN_ADDED_COVERAGE - 1e-9) {
        explore.push({ moment, second, added, reason: "explore", explore: PRIORITY_WEIGHT * priorityScore + COVERAGE_WEIGHT * Math.min(1, added) });
      }
    }
    explore.sort((a, b) => b.explore - a.explore || a.moment.priority - b.moment.priority || a.moment.id - b.moment.id);
    // corroborate is already in T0 priority order
    const order: Candidate[] = [];
    let e = 0;
    let c = 0;
    while (e < explore.length || c < Math.min(corroborate.length, MAX_CORROBORATE_PER_REQUIREMENT)) {
      if (e < explore.length) order.push(explore[e++]);
      if (c < Math.min(corroborate.length, MAX_CORROBORATE_PER_REQUIREMENT)) order.push(corroborate[c++]);
    }
    lanes.push({ requirement, order });
  });

  const corroborateLimit = Math.ceil(limit / 2);
  const chosen = new Map<string, SecondFrameTarget>();
  const pointer = lanes.map(() => 0);
  let corroborating = 0;
  while (chosen.size < limit) {
    let progressed = false;
    for (let lane = 0; lane < lanes.length && chosen.size < limit; lane++) {
      const { requirement, order } = lanes[lane];
      while (pointer[lane] < order.length) {
        const candidate = order[pointer[lane]++];
        const key = momentKey(candidate.moment);
        const cues = requirement.cues.map((entry) => entry.cue).filter((cue) => getCue(cue).tier !== "untrusted");
        const existing = chosen.get(key);
        if (existing) {
          existing.cues = [...new Set([...existing.cues, ...cues])].sort((a, b) => CUE_NAMES.indexOf(a) - CUE_NAMES.indexOf(b));
          existing.sentenceIndexes = [...existing.sentenceIndexes, requirement.sentenceIndex];
          continue; // already paid for; keep looking for this sentence's own next moment
        }
        if (candidate.reason === "corroborate" && corroborating >= corroborateLimit) continue;
        if (candidate.reason === "corroborate") corroborating++;
        chosen.set(key, {
          key,
          momentId: candidate.moment.id,
          seconds: candidate.second,
          cues,
          reason: candidate.reason,
          sentenceIndexes: [requirement.sentenceIndex],
          addedCoverage: candidate.added,
        });
        progressed = true;
        break;
      }
    }
    if (!progressed) break;
  }
  return [...chosen.values()];
}
