import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { canCover, planShotDurations } from "./shot-durations.js";

const limits = { minDuration: 1, maxDuration: 4 };
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

type GoldenCase = {
  total: number;
  available: number;
  shortest: number;
  preferred: number;
  durations?: number[];
  error?: string;
};

// Captured from the planner's original buildShotDurations before it was moved here.
const golden = JSON.parse(
  readFileSync(path.resolve("src", "shot-durations.golden.json"), "utf8"),
) as GoldenCase[];

describe("equal clip lengths behave exactly like the original planner", () => {
  it("has a meaningful set of captured cases", () => {
    assert.equal(golden.length, 600);
    assert.ok(golden.some((c) => c.durations) && golden.some((c) => c.error));
  });

  it("matches every captured result and error", () => {
    for (const c of golden) {
      const clips = Array<number>(c.available).fill(c.shortest);
      if (c.error) {
        assert.throws(
          () => planShotDurations(c.total, clips, limits, c.preferred),
          { message: c.error },
          JSON.stringify(c),
        );
      } else {
        assert.deepEqual(planShotDurations(c.total, clips, limits, c.preferred), c.durations, JSON.stringify(c));
      }
    }
  });

  it("keeps the 'too short' error for clips below the shortest allowed shot", () => {
    assert.throws(() => planShotDurations(25, [0.5, 0.5, 0.5], limits), /too short/);
  });
});

describe("mixed clip lengths", () => {
  const clips = [...Array<number>(14).fill(3.5), 1.2];

  it("a short clip no longer limits the whole video", () => {
    // The original logic capped every shot at 1.2 s and needed 21 shots for 15 clips.
    const durations = planShotDurations(25, clips, limits);
    assert.ok(Math.abs(sum(durations) - 25) < 1e-9);
    assert.ok(durations.length <= clips.length);
    assert.ok(Math.max(...durations) > 1.2);
  });

  it("every shot fits its own clip (each clip used at most once)", () => {
    for (const total of [20, 23.15, 25, 25.8]) {
      for (const preferred of [2.1, 1.6]) {
        const durations = planShotDurations(total, clips, limits, preferred);
        assert.ok(canCover(durations, clips), `${total}/${preferred}`);
        assert.ok(durations.every((d) => d >= 1 - 1e-9));
      }
    }
  });

  it("uses the short clip's slot when every clip is needed", () => {
    // 15 shots for 15 clips: one shot must be at most 1.2 s long.
    const durations = planShotDurations(25, clips, limits, 1.6);
    assert.equal(durations.length, 15);
    assert.ok(durations.some((d) => d <= 1.2 + 1e-9));
  });

  it("does not modify its input (short candidates are kept)", () => {
    const input = [...clips];
    planShotDurations(25, input, limits);
    assert.deepEqual(input, clips);
  });

  it("ignores clips shorter than the shortest allowed shot instead of failing", () => {
    const durations = planShotDurations(25, [...Array<number>(14).fill(3.5), 0.8], limits);
    assert.ok(Math.abs(sum(durations) - 25) < 1e-9);
    assert.ok(durations.length <= 14);
  });

  it("works with several different lengths", () => {
    const varied = [3.5, 3.5, 3.0, 3.0, 2.5, 2.5, 2.0, 2.0, 1.5, 1.5, 1.2, 1.2];
    const durations = planShotDurations(24, varied, limits);
    assert.ok(Math.abs(sum(durations) - 24) < 1e-9);
    assert.ok(canCover(durations, varied));
  });

  it("returns a clear error when the clips cannot fill the video", () => {
    assert.throws(
      () => planShotDurations(25, [2, 2, 1.5, 1.2], limits),
      /Not enough unique clips for normal-speed video; select more candidates \(the 4 usable clips/,
    );
    assert.throws(() => planShotDurations(40, Array<number>(5).fill(3.5), limits), /Not enough unique clips/);
  });
});

describe("canCover", () => {
  it("needs a long enough clip for every shot", () => {
    assert.equal(canCover([3, 2, 1], [3.5, 2, 1.2]), true);
    assert.equal(canCover([3, 3], [3.5, 1.2]), false);
    assert.equal(canCover([1, 1, 1], [3.5, 3.5]), false);
    assert.equal(canCover([], []), true);
  });
});
