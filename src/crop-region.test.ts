import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CROP_SHARE, cropBox, cropFilter, detectActiveRegion, type Rgb } from "./crop-region.js";

const W = 40, H = 70;
const picture = (fill: (x: number, y: number) => [number, number, number]): Rgb => {
  const data = new Uint8Array(W * H * 3);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) data.set(fill(x, y), (y * W + x) * 3);
  return { width: W, height: H, data };
};
const grey = () => picture(() => [90, 90, 90]);
const SKIN: [number, number, number] = [210, 150, 120];
const inBlob = (x: number, y: number) => x >= 24 && x < 34 && y >= 40 && y < 55;

describe("finding where a hand acts", () => {
  it("centres on a moving skin-coloured area, wherever it is and whatever the scene", () => {
    const before = grey();
    const now = picture((x, y) => (inBlob(x, y) ? SKIN : [90, 90, 90]));
    const after = picture((x, y) => (inBlob(x + 3, y) ? SKIN : [90, 90, 90]));
    const region = detectActiveRegion(before, now, after);
    assert.ok(region.center[0] > 0.5 && region.center[1] > 0.5, JSON.stringify(region));
    const box = cropBox(region, W / H, "tight");
    assert.ok(box.x + box.size * 0.5 > 0.4);
  });

  it("falls back to the middle of the frame on an empty, static scene", () => {
    const region = detectActiveRegion(grey(), grey(), grey());
    assert.ok(Math.abs(region.center[0] - 0.5) < 0.3 && Math.abs(region.center[1] - 0.5) < 0.3);
  });
});

describe("the crop", () => {
  it("keeps the settings of the experiments and stays inside the frame", () => {
    assert.deepEqual({ ...CROP_SHARE }, { wide: 0.62, tight: 0.4 });
    for (const center of [[0, 0], [1, 1], [0.5, 0.5], [0.95, 0.1]] as Array<[number, number]>) {
      for (const mode of ["wide", "tight"] as const) {
        const box = cropBox({ center, blob: [center[0] - 0.05, center[1] - 0.05, center[0] + 0.05, center[1] + 0.05] }, 0.5625, mode);
        assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.size <= 1 + 1e-9 && box.y + box.size <= 1 + 1e-9);
        assert.ok(box.size >= (mode === "tight" ? 0.4 : 0.62) - 1e-9 || box.size === 1);
      }
    }
  });
  it("the wide crop is larger than the tight one", () => {
    const region = { center: [0.5, 0.5] as [number, number], blob: [0.4, 0.4, 0.6, 0.6] as [number, number, number, number] };
    assert.ok(cropBox(region, 0.56, "wide").size > cropBox(region, 0.56, "tight").size);
  });
  it("builds an FFmpeg filter", () => {
    assert.equal(cropFilter({ x: 0.1, y: 0.2, size: 0.4 }), "crop=iw*0.4:ih*0.4:iw*0.1:ih*0.2,scale=448:-2");
  });
});
