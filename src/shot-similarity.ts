// E3-lite: does a candidate shot repeat footage that is already in the video? Pure functions: no files, no AI.
//
// Two different things can make shots look repeated, and they are kept apart:
//   - repeated SOURCE footage: the same take used twice (the same file, seconds apart);
//   - LOOK-ALIKE footage: a different take or file that shows nearly the same picture.
// The picture is compared with the cheap fingerprint the footage scan already cached for every 0.5 s of
// every source (appearance: a small grid of brightness values). It is only a hint: a static camera makes
// different actions look alike, so appearance alone never makes a DUPLICATE unless the picture is
// practically identical; otherwise the same action or the same take must agree. All limits are settings.

export type AppearanceSample = { t: number; appearance: number[] };
export type AppearanceData = Record<string, AppearanceSample[]>;

export type SimilarityConfig = {
  // Mean brightness difference (0-255 scale) below which two pictures are practically identical: a duplicate when
  // they also show the same action or come from the same take (within takeGapSeconds).
  identicalBelow: number;
  // Below this, pictures count as duplicates when they also show the same action or nearly touch (nearGapSeconds).
  duplicateBelow: number;
  // Same file, shots closer than nearGapSeconds, same action: continuous take, duplicate below this.
  continuousBelow: number;
  // Below this, pictures look alike (penalised, not forbidden).
  similarBelow: number;
  nearGapSeconds: number;
  // Same file within this many seconds counts as the same take even without picture data.
  takeGapSeconds: number;
};

// Conservative defaults measured on one product (repeats of the same take 6-9, nearest unrelated windows 17+):
// they are starting points, not universal truths, and can be changed in project.config.json (editing.similarity).
export const DEFAULT_SIMILARITY: Readonly<SimilarityConfig> = Object.freeze({
  identicalBelow: 6,
  duplicateBelow: 12,
  continuousBelow: 18,
  similarBelow: 25,
  nearGapSeconds: 1,
  takeGapSeconds: 3,
});

export function resolveSimilarity(overrides?: Partial<Record<keyof SimilarityConfig, unknown>>): SimilarityConfig {
  const out: SimilarityConfig = { ...DEFAULT_SIMILARITY };
  for (const key of Object.keys(DEFAULT_SIMILARITY) as Array<keyof SimilarityConfig>) {
    const value = overrides?.[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) out[key] = value;
  }
  return out;
}

export type ShotSpan = {
  sourceVideo: string;
  startSeconds: number;
  endSeconds: number;
  // What the shot is meant to show (an intent's action); shots with none count as one "product shot" kind.
  action?: string;
};

export function samplesBetween(data: AppearanceData | undefined, source: string, start: number, end: number): number[][] {
  return (data?.[source] ?? []).filter((sample) => sample.t >= start - 1e-6 && sample.t <= end + 1e-6).map((sample) => sample.appearance);
}

const meanDifference = (a: number[], b: number[]): number => {
  const n = Math.min(a.length, b.length);
  if (n === 0) return Infinity;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += Math.abs(a[i] - b[i]);
  return sum / n;
};

// How different two sets of pictures are: each picture of one set against its closest in the other, both ways.
export function pictureDistance(a: number[][], b: number[][]): number | undefined {
  if (a.length === 0 || b.length === 0) return undefined;
  const one = (x: number[][], y: number[][]) => x.reduce((sum, left) => sum + Math.min(...y.map((right) => meanDifference(left, right))), 0) / x.length;
  return (one(a, b) + one(b, a)) / 2;
}

export type RelationKind = "duplicate" | "similar" | "different";

export type Relation = {
  kind: RelationKind;
  // undefined when the footage scan has no pictures for one of the shots
  distance?: number;
  sameFile: boolean;
  // seconds between the shots in the same file (0 when they touch)
  gap?: number;
  sameAction: boolean;
};

export function relateShots(a: ShotSpan, b: ShotSpan, data: AppearanceData | undefined, config: SimilarityConfig = DEFAULT_SIMILARITY): Relation {
  const sameFile = a.sourceVideo === b.sourceVideo;
  const gap = sameFile ? Math.max(0, Math.max(a.startSeconds, b.startSeconds) - Math.min(a.endSeconds, b.endSeconds)) : undefined;
  const sameAction = (a.action ?? "product") === (b.action ?? "product");
  const distance = pictureDistance(samplesBetween(data, a.sourceVideo, a.startSeconds, a.endSeconds), samplesBetween(data, b.sourceVideo, b.startSeconds, b.endSeconds));
  const base = { sameFile, sameAction, ...(distance !== undefined ? { distance } : {}), ...(gap !== undefined ? { gap } : {}) };
  const near = gap !== undefined && gap < config.nearGapSeconds;
  const sameTake = gap !== undefined && gap < config.takeGapSeconds;

  if (distance !== undefined) {
    // A practically identical picture is a duplicate when it also shows the same action or the same take; a static camera
    // can make different actions look identical, so appearance alone never decides.
    if (distance < config.identicalBelow && (sameAction || sameTake)) return { kind: "duplicate", ...base };
    if (distance < config.duplicateBelow && (sameAction || near)) return { kind: "duplicate", ...base };
    if (near && sameAction && distance < config.continuousBelow) return { kind: "duplicate", ...base };
    if (distance < config.similarBelow && (sameAction || sameTake)) return { kind: "similar", ...base };
    return { kind: "different", ...base };
  }
  // No pictures: only the time can say anything, and it never says "duplicate" on its own.
  return { kind: near || sameTake ? "similar" : "different", ...base };
}

// How close to a duplicate a "similar" pair is: 1 right at the duplicate limit, 0 at the similar limit.
export function similarityCloseness(relation: Relation, config: SimilarityConfig = DEFAULT_SIMILARITY): number {
  if (relation.kind !== "similar") return relation.kind === "duplicate" ? 1 : 0;
  if (relation.distance === undefined) return 0.5;
  const span = Math.max(1e-9, config.similarBelow - config.duplicateBelow);
  return Math.max(0, Math.min(1, 1 - (relation.distance - config.duplicateBelow) / span));
}
