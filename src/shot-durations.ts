// Shot length planning for the edit planner. Pure functions: no files, no AI.
//
// Every shot plays a candidate clip at normal speed, so a shot can be at most as long as its
// clip. Clips may differ in length; a short clip must not limit the shots that use longer clips.

export type DurationLimits = {
  minDuration: number;
  maxDuration: number;
};

const SLACK = 0.001;
// A deterministic, reusable rhythm: longer demonstrations mixed with short details.
const RHYTHM = [1.12, 0.85, 1.30, 1.00, 1.18, 0.92, 1.38, 0.98];

// True when every shot can get its own clip that is long enough (each clip used once).
export function canCover(shotDurations: number[], clipCapacities: number[]): boolean {
  if (shotDurations.length > clipCapacities.length) return false;
  const shots = [...shotDurations].sort((a, b) => b - a);
  const clips = [...clipCapacities].sort((a, b) => b - a);
  return shots.every((duration, index) => duration <= clips[index] + SLACK);
}

export function planShotDurations(
  totalDuration: number,
  clipDurations: number[],
  limits: DurationLimits,
  preferredShotSeconds = 2.1
): number[] {
  // Prefer normal-speed playback; do not stretch a source clip by slowing it down.
  const lower = Math.max(limits.minDuration, 0.9);
  const capacities = clipDurations.map((duration) => Math.min(limits.maxDuration, duration));
  // Clips shorter than the shortest allowed shot cannot serve any shot (they are kept, not removed).
  const usable = capacities.filter((capacity) => capacity >= lower).sort((a, b) => b - a);
  if (usable.length === 0) throw new Error("Source clips are too short for normal-speed editing");

  // Equal clips use the original formulas exactly, so results stay identical to the old planner.
  const uniform = usable.length === capacities.length && usable.every((capacity) => capacity === usable[0]);

  let minimumShots: number;
  if (uniform) {
    minimumShots = Math.ceil(totalDuration / usable[0]);
  } else {
    minimumShots = Infinity;
    let covered = 0;
    for (let index = 0; index < usable.length; index++) {
      covered += usable[index];
      if (covered >= totalDuration - 1e-9) {
        minimumShots = index + 1;
        break;
      }
    }
  }
  const maximumShots = Math.min(uniform ? capacities.length : usable.length, Math.floor(totalDuration / lower));
  if (minimumShots > maximumShots) {
    throw new Error(
      "Not enough unique clips for normal-speed video; select more candidates" +
        (uniform
          ? ""
          : ` (the ${usable.length} usable clips cannot fill ${totalDuration.toFixed(2)} s with at most ${maximumShots} shots)`)
    );
  }

  const preferredShots = Math.round(totalDuration / preferredShotSeconds);
  const count = Math.max(minimumShots, Math.min(preferredShots, maximumShots));
  const weights = Array.from({ length: count }, (_, i) => RHYTHM[i % RHYTHM.length]);

  // The heaviest rhythm slots get the longest clips; each slot is limited by its own clip.
  const slotOrder = weights
    .map((weight, index) => ({ weight, index }))
    .sort((a, b) => b.weight - a.weight || a.index - b.index);
  const slotCap = Array<number>(count).fill(0);
  slotOrder.forEach(({ index }, rank) => {
    slotCap[index] = usable[rank];
  });

  const durations = Array<number>(count).fill(lower);
  let remaining = totalDuration - lower * count;

  // Weighted water-filling, respecting the duration limit of every shot.
  for (let pass = 0; pass < count + 2 && remaining > 0.000001; pass++) {
    const eligible = durations.map((d, i) => ({ d, i }))
      .filter(({ d, i }) => d < slotCap[i] - 0.000001);
    if (!eligible.length) break;
    const totalWeight = eligible.reduce((sum, { i }) => sum + weights[i], 0);
    let added = 0;
    for (const { i } of eligible) {
      const amount = Math.min(slotCap[i] - durations[i], remaining * weights[i] / totalWeight);
      durations[i] += amount;
      added += amount;
    }
    remaining -= added;
  }
  if (Math.abs(remaining) > 0.001 || durations.some((d, i) => d > slotCap[i] + SLACK)) {
    throw new Error("Cannot distribute shot durations without slowing footage");
  }
  // Correct floating-point rounding while preserving the exact voice duration.
  durations[count - 1] += totalDuration - durations.reduce((sum, d) => sum + d, 0);
  return durations;
}
