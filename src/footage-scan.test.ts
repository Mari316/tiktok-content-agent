import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  MAX_WINDOW_SECONDS,
  MIN_USABLE_SECONDS,
  QUIET_EVERY,
  TARGET_WINDOW_SECONDS,
  appearanceDistance,
  appearanceVector,
  buildMoments,
  buildWindows,
  prioritize,
  relativeMotion,
  windowStats,
  type FootageInput,
  type Sample,
} from "./footage-scan.js";

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

describe("buildWindows: the timeline grid covers everything", () => {
  const durations = [0.2, 0.9, 1, 1.4, 2.9, 3, 3.01, 3.2, 3.5, 4.4, 5.12, 7.11, 8.59, 12.38, 15.16, 19.14, 19.38, 29.19, 60, 117.53];

  it("starts at 0, has no gaps or overlaps, and ends at the duration", () => {
    for (const duration of durations) {
      const windows = buildWindows(duration);
      assert.ok(windows.length >= 1, String(duration));
      assert.equal(windows[0].startSeconds, 0);
      windows.forEach((window, i) => {
        if (i > 0) {
          assert.ok(
            Math.abs(window.startSeconds - (windows[i - 1].startSeconds + windows[i - 1].durationSeconds)) < 1e-9,
            `${duration} #${i}`,
          );
        }
        assert.ok(window.durationSeconds > 0);
      });
      const last = windows[windows.length - 1];
      assert.ok(Math.abs(last.startSeconds + last.durationSeconds - duration) <= 0.0006, String(duration));
      assert.ok(Math.abs(sum(windows.map((w) => w.durationSeconds)) - duration) <= 0.0016, String(duration));
    }
  });

  it("windows are equal parts of at most the target length, never a tiny remainder", () => {
    for (const duration of durations) {
      const windows = buildWindows(duration);
      for (const window of windows) {
        assert.ok(window.durationSeconds <= TARGET_WINDOW_SECONDS + 0.001, String(duration));
        assert.ok(window.durationSeconds <= MAX_WINDOW_SECONDS);
        if (duration > TARGET_WINDOW_SECONDS) assert.ok(window.durationSeconds >= TARGET_WINDOW_SECONDS / 2 - 0.001, `${duration}: ${window.durationSeconds}`);
      }
      const lengths = windows.map((w) => w.durationSeconds);
      assert.ok(Math.max(...lengths) - Math.min(...lengths) <= 0.0021);
    }
  });

  it("short sources become one window, marked unusable below the shortest shot", () => {
    assert.deepEqual(buildWindows(2.4), [{ startSeconds: 0, durationSeconds: 2.4, usable: true }]);
    assert.deepEqual(buildWindows(0.4), [{ startSeconds: 0, durationSeconds: 0.4, usable: false }]);
    assert.equal(buildWindows(MIN_USABLE_SECONDS)[0].usable, true);
    assert.equal(buildWindows(0.9)[0].usable, false);
  });

  it("splits a source slightly longer than the target evenly instead of leaving a sliver", () => {
    const windows = buildWindows(3.2);
    assert.equal(windows.length, 2);
    assert.deepEqual(windows.map((w) => w.durationSeconds), [1.6, 1.6]);
  });

  it("returns no windows for impossible durations", () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) assert.deepEqual(buildWindows(bad), []);
  });

  it("gives 43 windows for the 8 Iced Tea Maker sources (as measured)", () => {
    const real = [15.16, 7.11, 29.19, 19.14, 5.12, 12.38, 19.38, 8.59];
    assert.equal(sum(real.map((d) => buildWindows(d).length)), 43);
  });
});

describe("relativeMotion", () => {
  it("is zero for constant motion and keeps the length", () => {
    const out = relativeMotion(Array(20).fill(12));
    assert.equal(out.length, 20);
    assert.ok(out.every((v) => Math.abs(v) < 1e-9));
  });

  it("removes a slow steady drift but keeps a short burst", () => {
    const drift = Array.from({ length: 60 }, (_, i) => 10 + i * 0.1);
    const withBurst = drift.map((v, i) => (i === 30 ? v + 40 : v));
    const rel = relativeMotion(withBurst);
    const quietMax = Math.max(...rel.filter((_, i) => Math.abs(i - 30) > 2).map(Math.abs));
    assert.ok(quietMax < 2, String(quietMax));
    assert.ok(rel[30] > 10, String(rel[30]));
  });

  it("handles empty and single-sample input", () => {
    assert.deepEqual(relativeMotion([]), []);
    assert.deepEqual(relativeMotion([5]), [0]);
  });
});

describe("windowStats", () => {
  const samples: Sample[] = Array.from({ length: 12 }, (_, i) => ({ t: i * 0.5, luma: 100, motion: i === 7 ? 50 : 10, sharp: 5 }));
  const relative = relativeMotion(samples.map((s) => s.motion));
  const sharp = relativeMotion(samples.map((s) => s.motion), 6, false);
  const window = { startSeconds: 3, durationSeconds: 3, usable: true };

  it("reports the strongest moment inside the window", () => {
    const stats = windowStats(samples, relative, window, sharp);
    assert.equal(stats.sampleCount, 6);
    assert.equal(stats.peakSeconds, 3.5);
    assert.ok(stats.motionMax === 50 && stats.score > 0);
  });

  it("locates the peak on the unsmoothed signal (smoothing blurs it by one sample)", () => {
    assert.equal(windowStats(samples, relative, window, sharp).peakSeconds, 3.5);
    assert.ok(Math.abs(windowStats(samples, relative, window).peakSeconds - 3.5) <= 0.5);
  });

  it("never fails on a window without samples", () => {
    const stats = windowStats([], [], window);
    assert.deepEqual(stats, { sampleCount: 0, motionMean: 0, motionMax: 0, score: 0, peakSeconds: 4.5 });
  });

  it("keeps the peak inside the window", () => {
    const stats = windowStats(samples, relative, { startSeconds: 0, durationSeconds: 1.5, usable: true });
    assert.ok(stats.peakSeconds >= 0 && stats.peakSeconds <= 1.5);
  });
});

describe("appearance", () => {
  it("describes a frame on a coarse grid and measures differences", () => {
    const dark = new Uint8Array(24 * 42).fill(10);
    const bright = new Uint8Array(24 * 42).fill(200);
    const a = appearanceVector(dark, 24, 42);
    assert.equal(a.length, 8 * 14);
    assert.ok(a.every((v) => v === 10));
    assert.equal(appearanceDistance(a, appearanceVector(bright, 24, 42)), 190);
    assert.equal(appearanceDistance(a, a), 0);
  });

  it("treats a missing description as no difference", () => {
    assert.equal(appearanceDistance(undefined, [1, 2]), 0);
    assert.equal(appearanceDistance([1, 2], [1]), 0);
  });
});

describe("prioritize: order only, nothing is discarded", () => {
  const items = Array.from({ length: 20 }, (_, i) => ({
    sourceVideo: i % 2 ? "b.mov" : "a.mov",
    startSeconds: i * 3,
    score: (i * 7) % 11,
    appearance: [i * 10 % 200, (i * 37) % 200],
  }));

  it("returns every window exactly once", () => {
    const { order } = prioritize(items);
    assert.deepEqual([...order].sort((a, b) => a - b), items.map((_, i) => i));
  });

  it("is deterministic and independent of the input order", () => {
    const first = prioritize(items).order.map((i) => `${items[i].sourceVideo}@${items[i].startSeconds}`);
    const shuffled = [...items].reverse();
    const second = prioritize(shuffled).order.map((i) => `${shuffled[i].sourceVideo}@${shuffled[i].startSeconds}`);
    assert.deepEqual(first, second);
  });

  it("follows the motion score for ordinary slots", () => {
    const { order, quiet } = prioritize(items);
    const loudOrder = order.filter((i) => !quiet[i]);
    for (let k = 1; k < loudOrder.length; k++) assert.ok(items[loudOrder[k - 1]].score >= items[loudOrder[k]].score);
  });

  it("gives every quiet-th position to a quiet window while quiet windows remain", () => {
    const { order, quiet } = prioritize(items);
    const quietCount = quiet.filter(Boolean).length;
    assert.ok(quietCount > 0);
    for (let position = QUIET_EVERY; position <= QUIET_EVERY * quietCount && position <= items.length; position += QUIET_EVERY) {
      assert.equal(quiet[order[position - 1]], true, `position ${position}`);
    }
  });

  it("keeps quiet windows in the list even when motion is zero everywhere", () => {
    const flat = items.map((item) => ({ ...item, score: 0 }));
    const { order } = prioritize(flat);
    assert.equal(order.length, flat.length);
    assert.equal(new Set(order).size, flat.length);
  });

  it("prefers the quiet window that looks most different", () => {
    const base = [
      { sourceVideo: "a.mov", startSeconds: 0, score: 9, appearance: [0, 0] },
      { sourceVideo: "a.mov", startSeconds: 3, score: 8, appearance: [2, 2] },
      { sourceVideo: "a.mov", startSeconds: 6, score: 7, appearance: [4, 4] },
      { sourceVideo: "a.mov", startSeconds: 9, score: 0, appearance: [4, 4] },
      { sourceVideo: "a.mov", startSeconds: 12, score: 0, appearance: [250, 250] },
    ];
    const { order, quiet } = prioritize(base, { quietFraction: 0.4, quietEvery: 2 });
    assert.deepEqual(quiet, [false, false, false, true, true]);
    assert.equal(order[1], 4);
  });

  it("copes with empty and single-window input", () => {
    assert.deepEqual(prioritize([]), { order: [], quiet: [] });
    assert.deepEqual(prioritize([{ sourceVideo: "a", startSeconds: 0, score: 1 }]).order, [0]);
  });
});

describe("buildMoments", () => {
  const sample = (t: number, motion: number): Sample => ({ t, luma: 90, motion, sharp: 4, appearance: [t * 5, 40] });
  const files: FootageInput[] = [
    { sourceVideo: "videos/b.mov", durationSeconds: 7.11, samples: Array.from({ length: 14 }, (_, i) => sample(i * 0.5, i === 5 ? 60 : 10)) },
    { sourceVideo: "videos/a.mov", durationSeconds: 5.12, samples: Array.from({ length: 10 }, (_, i) => sample(i * 0.5, 8)) },
    { sourceVideo: "videos/short.mov", durationSeconds: 0.7, samples: [sample(0, 0)] },
    { sourceVideo: "videos/failed.mov", durationSeconds: 4.4, samples: [] },
  ];
  const moments = buildMoments(files);

  it("covers every source completely and numbers moments in source/start order", () => {
    assert.deepEqual(moments.map((m) => m.id), moments.map((_, i) => i + 1));
    const names = [...new Set(moments.map((m) => m.sourceVideo))];
    assert.deepEqual(names, [...names].sort());
    for (const file of files) {
      const own = moments.filter((m) => m.sourceVideo === file.sourceVideo);
      assert.ok(own.length >= 1);
      const last = own[own.length - 1];
      assert.ok(Math.abs(last.startSeconds + last.durationSeconds - file.durationSeconds) <= 0.0006);
    }
  });

  it("priorities are a permutation of 1..N and flags are consistent", () => {
    assert.deepEqual([...moments.map((m) => m.priority)].sort((a, b) => a - b), moments.map((_, i) => i + 1));
    assert.equal(moments.find((m) => m.sourceVideo === "videos/short.mov")?.usable, false);
  });

  it("keeps sources whose analysis produced no samples (nothing is dropped)", () => {
    const failed = moments.filter((m) => m.sourceVideo === "videos/failed.mov");
    assert.equal(failed.length, 2);
    assert.ok(failed.every((m) => m.score === 0 && Number.isFinite(m.peakSeconds)));
  });

  it("puts the burst first and records its second", () => {
    const first = moments.find((m) => m.priority === 1)!;
    assert.equal(first.sourceVideo, "videos/b.mov");
    assert.ok(first.peakSeconds >= first.startSeconds && first.peakSeconds <= first.startSeconds + first.durationSeconds);
  });

  it("is deterministic and independent of the order of the sources", () => {
    assert.deepEqual(buildMoments([...files].reverse()), moments);
  });

  it("returns nothing for no sources", () => {
    assert.deepEqual(buildMoments([]), []);
  });
});

type Fixture = {
  files: FootageInput[];
  groundTruth: Record<string, Array<{ a: string; s: number; e: number; conf: string }>>;
};

describe("real footage (8 Iced Tea Maker sources, hand-labelled actions)", () => {
  const fixture = JSON.parse(readFileSync(path.resolve("src", "fixtures", "footage-scan-iceteamaker.json"), "utf8")) as Fixture;
  const moments = buildMoments(fixture.files);
  // Labels may run a fraction past the end of a file; clamp them to the real duration.
  const lengthOf = (name: string) => fixture.files.find((f) => f.sourceVideo === name)!.durationSeconds;
  const clamped = Object.fromEntries(
    Object.entries(fixture.groundTruth).map(([name, acts]) => [name, acts.map((a) => ({ ...a, e: Math.min(a.e, lengthOf(name)) }))]),
  );
  const actionTime = sum(Object.values(clamped).flat().map((a) => a.e - a.s));
  const high = Object.entries(clamped).flatMap(([name, acts]) => acts.filter((a) => a.conf === "high").map((a) => ({ name, ...a })));

  const examined = (count: number) => moments.filter((m) => m.priority <= count);
  const overlap = (name: string, s: number, e: number, among: typeof moments) =>
    sum(among.filter((m) => m.sourceVideo === name).map((m) => Math.max(0, Math.min(e, m.startSeconds + m.durationSeconds) - Math.max(s, m.startSeconds))));
  const recall = (count: number) => {
    const among = examined(count);
    const time = sum(Object.entries(clamped).flatMap(([name, acts]) => acts.map((a) => overlap(name, a.s, a.e, among)))) / actionTime;
    const hits = high.filter((a) => overlap(a.name, a.s, a.e, among) >= 0.5 * (a.e - a.s)).length;
    return { time, hits };
  };

  it("makes 43 windows covering all 116 seconds", () => {
    assert.equal(moments.length, 43);
    for (const file of fixture.files) {
      const own = moments.filter((m) => m.sourceVideo === file.sourceVideo);
      assert.ok(Math.abs(sum(own.map((m) => m.durationSeconds)) - file.durationSeconds) <= 0.003);
    }
  });

  it("examining every window covers all labelled actions", () => {
    const all = recall(moments.length);
    assert.ok(Math.abs(all.time - 1) < 1e-6);
    assert.equal(all.hits, high.length);
  });

  it("a partial budget in priority order already finds most actions", () => {
    const at25 = recall(25);
    assert.ok(at25.time >= 0.6 && at25.hits >= 10, JSON.stringify(at25));
    const at35 = recall(35);
    assert.ok(at35.time >= 0.78 && at35.hits >= 13, JSON.stringify(at35));
  });

  it("quiet windows are kept and examined before the end", () => {
    const quiet = moments.filter((m) => m.quiet);
    assert.ok(quiet.length >= 10);
    assert.ok(quiet.some((m) => m.priority <= 12), "a quiet window is examined early");
  });

  it("records the strongest moment of the adding-tea window", () => {
    const tea = moments.find((m) => m.sourceVideo.startsWith("copy_") && m.startSeconds > 5);
    assert.ok(tea);
    assert.ok(tea!.peakSeconds >= 6 && tea!.peakSeconds <= 8.6, String(tea!.peakSeconds));
    assert.equal(tea!.priority, 1);
  });
});
