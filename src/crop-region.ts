// E3: where a hand acts, found with cheap local image analysis (no AI), and the crop around it. Pure functions on raw
// RGB pictures. Optional: it is only used when asked for (--crop), because for the two validated checks (is a hand
// touching the product, what is held) cropping made no measurable difference on a perfume (13/14 with and without it),
// while it helped to read small parts, which are not asked about.
//
// The "active" area is where something moves AND something has skin colour. The crop is a box with the picture's own
// proportions, centred there, grown to hold the active area, kept inside the frame. The numbers are the ones used in the
// experiments; they are settings, not facts about any product.

export type Rgb = { width: number; height: number; data: ArrayLike<number> }; // interleaved r, g, b

export type CropShare = { wide: number; tight: number };
export const CROP_SHARE: Readonly<CropShare> = Object.freeze({ wide: 0.62, tight: 0.4 });
// share of the picture treated as "alive", and how much room is added around the active blob
const ALIVE_PERCENTILE = 92;
const BLOB_MARGIN_X = 0.1;
const BLOB_MARGIN_Y = 0.05;

function boxBlur(values: Float32Array, width: number, height: number, k: number): Float32Array {
  const pad = Math.floor(k / 2);
  const out = new Float32Array(values.length);
  // separable running mean with clamped edges
  const tmp = new Float32Array(values.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let d = -pad; d <= pad; d++) sum += values[y * width + Math.min(width - 1, Math.max(0, x + d))];
      tmp[y * width + x] = sum / (2 * pad + 1);
    }
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let d = -pad; d <= pad; d++) sum += tmp[Math.min(height - 1, Math.max(0, y + d)) * width + x];
      out[y * width + x] = sum / (2 * pad + 1);
    }
  }
  return out;
}

function percentile(values: Float32Array, p: number): number {
  const sorted = Float32Array.from(values).sort();
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor((p / 100) * (sorted.length - 1))))];
}

function normalize(values: Float32Array): Float32Array {
  const high = percentile(values, 97);
  return values.map((v) => (high > 1e-6 ? Math.min(1, v / high) : 0));
}

function skinMask(picture: Rgb): Float32Array {
  const { width, height, data } = picture;
  const out = new Float32Array(width * height);
  for (let i = 0; i < width * height; i++) {
    const r = data[i * 3], g = data[i * 3 + 1], b = data[i * 3 + 2];
    const y = 0.299 * r + 0.587 * g + 0.114 * b;
    const cr = (r - y) * 0.713 + 128;
    const cb = (b - y) * 0.564 + 128;
    out[i] = cr > 133 && cr < 173 && cb > 77 && cb < 127 && y > 40 ? 1 : 0;
  }
  return out;
}

export type Region = {
  // centre of the active area and its bounding box, as shares of the picture (0..1)
  center: [number, number];
  blob: [number, number, number, number];
};

// `before` and `after` are the same shot a moment earlier and later (to see movement); `now` is the frame itself.
export function detectActiveRegion(before: Rgb, now: Rgb, after: Rgb): Region {
  const { width, height } = now;
  const n = width * height;
  const change = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    change[i] = (Math.abs(after.data[i * 3] - before.data[i * 3]) + Math.abs(after.data[i * 3 + 1] - before.data[i * 3 + 1]) + Math.abs(after.data[i * 3 + 2] - before.data[i * 3 + 2])) / 3;
  }
  const motion = normalize(boxBlur(change, width, height, 9));
  const hand = normalize(boxBlur(skinMask(now), width, height, 9));
  const score = new Float32Array(n);
  for (let i = 0; i < n; i++) score[i] = 0.5 * motion[i] + 0.5 * hand[i];
  const threshold = percentile(score, ALIVE_PERCENTILE);
  const xs: number[] = [];
  const ys: number[] = [];
  let weight = 0, cx = 0, cy = 0;
  for (let i = 0; i < n; i++) {
    if (score[i] < threshold) continue;
    const x = i % width, y = Math.floor(i / width);
    xs.push(x);
    ys.push(y);
    weight += score[i];
    cx += x * score[i];
    cy += y * score[i];
  }
  if (xs.length === 0 || weight <= 0) return { center: [0.5, 0.5], blob: [0.25, 0.25, 0.75, 0.75] };
  const pick = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor((p / 100) * (values.length - 1)))];
  return {
    center: [cx / weight / width, cy / weight / height],
    blob: [pick(xs, 5) / width, pick(ys, 5) / height, pick(xs, 95) / width, pick(ys, 95) / height],
  };
}

export type CropBox = { x: number; y: number; size: number }; // shares of the frame; size applies to both sides (proportions kept)

// The crop around a region, in shares of the frame. `aspect` is width / height of the frame.
export function cropBox(region: Region, aspect: number, mode: "wide" | "tight", share: CropShare = CROP_SHARE): CropBox {
  const f = share[mode];
  const [cx, cy] = region.center;
  const [x0, y0, x1, y1] = region.blob;
  // work in units of the frame's height so both sides share one size
  let left = Math.min(cx - f / 2, x0 - BLOB_MARGIN_X);
  let right = Math.max(cx + f / 2, x1 + BLOB_MARGIN_X);
  let top = Math.min(cy - f / 2, y0 - BLOB_MARGIN_Y);
  let bottom = Math.max(cy + f / 2, y1 + BLOB_MARGIN_Y);
  let w = Math.min(1, right - left);
  let h = Math.min(1, bottom - top);
  // keep the picture's own proportions: a share of width and a share of height with the same size
  if (w / h > 1) h = w;
  else w = h;
  const size = Math.min(1, Math.max(w, h));
  const x = Math.min(Math.max(0, (left + right) / 2 - size / 2), 1 - size);
  const y = Math.min(Math.max(0, (top + bottom) / 2 - size / 2), 1 - size);
  void aspect;
  return { x: Math.round(x * 10000) / 10000, y: Math.round(y * 10000) / 10000, size: Math.round(size * 10000) / 10000 };
}

// FFmpeg filter that cuts the crop out of the frame and enlarges it to `outputWidth` pixels wide.
export function cropFilter(box: CropBox, outputWidth = 448): string {
  return `crop=iw*${box.size}:ih*${box.size}:iw*${box.x}:ih*${box.y},scale=${outputWidth}:-2`;
}
