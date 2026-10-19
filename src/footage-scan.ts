// Stage T0 of full-footage moment discovery: pure functions, no files, no AI, no FFmpeg.
//
// A source video is split into equal windows that cover its WHOLE timeline. Motion never removes
// a window: it only decides the order in which windows are examined (priority). A share of the
// order is reserved for "quiet" windows (low motion) so visually useful but still moments are
// not left to the very end.

export type Sample = {
  // Time of the sampled frame in seconds.
  t: number;
  luma: number;
  // Mean absolute difference to the previous sampled frame (0 for the first one).
  motion: number;
  sharp: number;
  // Coarse picture description (see appearanceVector); optional.
  appearance?: number[];
};

export type Window = {
  startSeconds: number;
  durationSeconds: number;
  // False when the window is shorter than the shortest shot the editor can use.
  usable: boolean;
};

export const TARGET_WINDOW_SECONDS = 3;
export const MAX_WINDOW_SECONDS = 4;
// Shortest shot the planner can use (project setting clipDurationSeconds.min).
export const MIN_USABLE_SECONDS = 1;
// Relative motion: sample motion minus the local median over +-MEDIAN_HALF_SAMPLES samples.
export const MEDIAN_HALF_SAMPLES = 6;
export const QUIET_FRACTION = 0.35;
export const QUIET_EVERY = 4;

const round3 = (value: number): number => Math.round(value * 1000) / 1000;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function mean(values: number[]): number {
  return values.length ? values.reduce((sum, v) => sum + v, 0) / values.length : 0;
}

// --- Timeline grid ---------------------------------------------------------------

// Equal windows without gaps or overlaps that cover [0, duration]. Boundaries are shared
// numbers, so consecutive windows touch exactly; the last one ends at the rounded duration.
// There is never a tiny final remainder: n = ceil(duration / target) equal parts.
export function buildWindows(
  durationSeconds: number,
  targetSeconds = TARGET_WINDOW_SECONDS
): Window[] {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return [];
  const target = Math.min(Math.max(targetSeconds, MIN_USABLE_SECONDS), MAX_WINDOW_SECONDS);
  const count = Math.max(1, Math.ceil(durationSeconds / target - 1e-9));
  const bounds = Array.from({ length: count + 1 }, (_, i) =>
    i === 0 ? 0 : i === count ? round3(durationSeconds) : round3((i * durationSeconds) / count)
  );
  return Array.from({ length: count }, (_, i) => {
    const durationOfWindow = round3(bounds[i + 1] - bounds[i]);
    return {
      startSeconds: bounds[i],
      durationSeconds: durationOfWindow,
      usable: durationOfWindow >= MIN_USABLE_SECONDS - 1e-9,
    };
  });
}

// --- Motion ----------------------------------------------------------------------

// Motion with the steady part removed (a slow zoom or drift of a hand-held camera), lightly
// smoothed unless `smooth` is false. Same length as the input.
export function relativeMotion(
  motion: number[],
  halfSamples = MEDIAN_HALF_SAMPLES,
  smooth = true
): number[] {
  const relative = motion.map((value, i) => {
    const base = median(motion.slice(Math.max(0, i - halfSamples), i + halfSamples + 1));
    return value - base;
  });
  if (!smooth) return relative;
  return relative.map((_, i) => mean(relative.slice(Math.max(0, i - 1), i + 2)));
}

export type WindowStats = {
  sampleCount: number;
  motionMean: number;
  motionMax: number;
  // Priority score: relative motion mean + half of its maximum (0 when there are no samples).
  score: number;
  // Second of the strongest relative motion inside the window (the window centre if unknown).
  peakSeconds: number;
};

// `relative` (smoothed) gives the score; `sharpRelative` (unsmoothed, defaults to `relative`)
// locates the peak, because smoothing blurs where the strongest frame is.
export function windowStats(
  samples: Sample[],
  relative: number[],
  window: Window,
  sharpRelative: number[] = relative
): WindowStats {
  const end = window.startSeconds + window.durationSeconds;
  const indices = samples
    .map((sample, i) => i)
    .filter((i) => samples[i].t >= window.startSeconds - 1e-9 && samples[i].t < end - 1e-9);
  const centre = round3(window.startSeconds + window.durationSeconds / 2);
  if (indices.length === 0) {
    return { sampleCount: 0, motionMean: 0, motionMax: 0, score: 0, peakSeconds: centre };
  }
  const rel = indices.map((i) => relative[i] ?? 0);
  const raw = indices.map((i) => samples[i].motion);
  const sharp = indices.map((i) => sharpRelative[i] ?? 0);
  const peakIndex = indices[sharp.indexOf(Math.max(...sharp))];
  return {
    sampleCount: indices.length,
    motionMean: round3(mean(raw)),
    motionMax: round3(Math.max(...raw)),
    score: round3(mean(rel) + 0.5 * Math.max(...rel)),
    peakSeconds: round3(Math.min(Math.max(samples[peakIndex].t, window.startSeconds), end)),
  };
}

// --- Appearance ------------------------------------------------------------------

// Mean brightness on a gx x gy grid of a width x height gray frame (row-major bytes).
export function appearanceVector(
  frame: ArrayLike<number>,
  width: number,
  height: number,
  gx = 8,
  gy = 14
): number[] {
  const out: number[] = [];
  for (let cy = 0; cy < gy; cy++) {
    for (let cx = 0; cx < gx; cx++) {
      const x0 = Math.floor((cx * width) / gx);
      const x1 = Math.max(x0 + 1, Math.floor(((cx + 1) * width) / gx));
      const y0 = Math.floor((cy * height) / gy);
      const y1 = Math.max(y0 + 1, Math.floor(((cy + 1) * height) / gy));
      let sum = 0;
      let n = 0;
      for (let y = y0; y < y1 && y < height; y++) {
        for (let x = x0; x < x1 && x < width; x++) {
          sum += frame[y * width + x];
          n++;
        }
      }
      out.push(n ? Math.round(sum / n) : 0);
    }
  }
  return out;
}

// Mean absolute difference between two appearance vectors (0 when either is missing).
export function appearanceDistance(a?: number[], b?: number[]): number {
  if (!a || !b || a.length === 0 || a.length !== b.length) return 0;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
}

function meanAppearance(samples: Sample[], window: Window): number[] | undefined {
  const end = window.startSeconds + window.durationSeconds;
  const vectors = samples
    .filter((s) => s.appearance && s.t >= window.startSeconds - 1e-9 && s.t < end - 1e-9)
    .map((s) => s.appearance as number[]);
  if (vectors.length === 0) return undefined;
  return vectors[0].map((_, i) => Math.round(mean(vectors.map((v) => v[i]))));
}

// --- Priority --------------------------------------------------------------------

export type PriorityItem = {
  sourceVideo: string;
  startSeconds: number;
  score: number;
  appearance?: number[];
};

export type PriorityOptions = {
  quietFraction?: number;
  quietEvery?: number;
};

// Order in which to examine windows (indices into `items`), and which windows are quiet.
// Every window appears exactly once: nothing is discarded because of low motion.
//   - base order: higher score first, ties by source and start (deterministic)
//   - the lowest `quietFraction` of that order are "quiet"
//   - every `quietEvery`-th position is given to the quiet window whose picture differs most
//     from everything already placed; the other positions follow the base order
export function prioritize(
  items: PriorityItem[],
  options: PriorityOptions = {}
): { order: number[]; quiet: boolean[] } {
  const quietFraction = options.quietFraction ?? QUIET_FRACTION;
  const quietEvery = Math.max(2, Math.floor(options.quietEvery ?? QUIET_EVERY));
  const n = items.length;
  const base = items
    .map((item, index) => ({ item, index }))
    .sort(
      (a, b) =>
        b.item.score - a.item.score ||
        (a.item.sourceVideo < b.item.sourceVideo ? -1 : a.item.sourceVideo > b.item.sourceVideo ? 1 : 0) ||
        a.item.startSeconds - b.item.startSeconds
    )
    .map((entry) => entry.index);

  const quietCount = Math.min(n, Math.ceil(n * quietFraction));
  const quiet = Array<boolean>(n).fill(false);
  for (const index of base.slice(n - quietCount)) quiet[index] = true;

  const loud = base.filter((index) => !quiet[index]);
  const quietPool = base.filter((index) => quiet[index]);
  const order: number[] = [];

  const mostNovel = (pool: number[]): number => {
    let best = pool[0];
    let bestDistance = -1;
    for (const candidate of pool) {
      const distance = order.length
        ? Math.min(...order.map((placed) => appearanceDistance(items[candidate].appearance, items[placed].appearance)))
        : 0;
      if (distance > bestDistance + 1e-12) {
        best = candidate;
        bestDistance = distance;
      }
    }
    return best;
  };

  while (order.length < n) {
    const position = order.length + 1;
    let next: number;
    if ((position % quietEvery === 0 || loud.length === 0) && quietPool.length > 0) {
      next = mostNovel(quietPool);
      quietPool.splice(quietPool.indexOf(next), 1);
    } else {
      next = loud.shift() as number;
    }
    order.push(next);
  }
  return { order, quiet };
}

// --- Moments ---------------------------------------------------------------------

export type FootageInput = {
  sourceVideo: string;
  durationSeconds: number;
  samples: Sample[];
};

export type Moment = {
  id: number;
  sourceVideo: string;
  startSeconds: number;
  durationSeconds: number;
  usable: boolean;
  peakSeconds: number;
  motionMean: number;
  motionMax: number;
  score: number;
  quiet: boolean;
  // 1 = examine first. A permutation of 1..N over all moments.
  priority: number;
};

// All windows of all sources with their priority. Output is sorted by source and start; ids
// follow that order. Same input gives the same output.
export function buildMoments(files: FootageInput[], options: PriorityOptions = {}): Moment[] {
  const sorted = [...files].sort((a, b) => (a.sourceVideo < b.sourceVideo ? -1 : a.sourceVideo > b.sourceVideo ? 1 : 0));
  const rows: Array<Omit<Moment, "id" | "quiet" | "priority"> & { appearance?: number[] }> = [];
  for (const file of sorted) {
    const samples = [...file.samples].sort((a, b) => a.t - b.t);
    const relative = relativeMotion(samples.map((s) => s.motion));
    const sharpRelative = relativeMotion(samples.map((s) => s.motion), MEDIAN_HALF_SAMPLES, false);
    for (const window of buildWindows(file.durationSeconds)) {
      const stats = windowStats(samples, relative, window, sharpRelative);
      rows.push({
        sourceVideo: file.sourceVideo,
        startSeconds: window.startSeconds,
        durationSeconds: window.durationSeconds,
        usable: window.usable,
        peakSeconds: stats.peakSeconds,
        motionMean: stats.motionMean,
        motionMax: stats.motionMax,
        score: stats.score,
        appearance: meanAppearance(samples, window),
      });
    }
  }
  const { order, quiet } = prioritize(rows, options);
  const priority = new Array<number>(rows.length);
  order.forEach((index, rank) => {
    priority[index] = rank + 1;
  });
  return rows.map(({ appearance: _appearance, ...row }, index) => ({
    id: index + 1,
    ...row,
    quiet: quiet[index],
    priority: priority[index],
  }));
}
