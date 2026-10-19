// Human labels about footage (E1). Pure functions plus one small stat helper; no AI, no product names.
//
// A label says "in this source file, between these seconds, this happens (or does not)". It is tied to
// the file by a fingerprint and to seconds, never to a window id, so it survives re-scanning and helps
// every future script that uses the same footage. Labels are OPTIONAL: nothing needs them, and the
// agent never writes or changes them.
//
// moment-labels/2  { format, labels: [{ sourceVideo, fingerprint?, startSeconds, endSeconds,
//                    facets: { action?, object?, target?, part?, shot?, state? }, cue?, present, note? }] }
// moment-labels/1  { format, labels: [{ key: "source|start|duration", cue, present, note? }] }   (still read)
//
// Facets describe what is seen in generic terms (an action, the object it moves, where it goes, the
// product part involved, the kind of shot). Their words are free text: a part may be "zipper",
// "brew strength" or "clasp". Facets are stored now and matched by the planner later; until then a
// label has effect through its `cue` (given, or derived from the facets by `cueForFacets`).

import { stat } from "node:fs/promises";
import { isCueName, type CueName } from "./visual-cues.js";
import { momentKey, type HumanLabel, type MomentRef } from "./moment-tags.js";

export const FOOTAGE_LABELS_FORMAT = "moment-labels/2";
export const LEGACY_LABELS_FORMAT = "moment-labels/1";
// A positive label reaches a window that shares at least this much footage with it (seconds),
// or that holds at least half of the label.
export const MIN_LABEL_OVERLAP_SECONDS = 0.3;
// "Not there" must cover most of a window before the whole window is excluded.
export const MIN_NEGATIVE_COVERAGE = 0.6;

export type Facets = { action?: string; object?: string; target?: string; part?: string; shot?: string; state?: string };
export const FACET_NAMES = ["action", "object", "target", "part", "shot", "state"] as const;

export type FootageLabel = {
  sourceVideo: string;
  fingerprint?: string;
  startSeconds: number;
  endSeconds: number;
  facets: Facets;
  cue?: CueName;
  present: boolean;
  note?: string;
  // Read from a moment-labels/1 file (a whole window, no fingerprint).
  legacy?: boolean;
};

export const fingerprintOf = (size: number, mtimeMs: number) => `${size}:${Math.round(mtimeMs)}`;

export function normalizeFacet(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return text || undefined;
}

export function normalizeFacets(raw: unknown): Facets {
  const out: Facets = {};
  if (!raw || typeof raw !== "object") return out;
  for (const name of FACET_NAMES) {
    const value = normalizeFacet((raw as Record<string, unknown>)[name]);
    if (value) out[name] = value;
  }
  return out;
}

const words = (text: string | undefined) => (text ? text.split(" ") : []);
const hasAny = (text: string | undefined, list: string[]) => words(text).some((word) => list.includes(word));
const ACTION_POUR = ["pour", "pours", "pouring", "fill", "fills", "filling", "drip", "drips", "stream", "streaming", "refill"];
const ACTION_PRESS = ["press", "presses", "pressing", "push", "pushing", "tap", "tapping", "touch", "touching", "click", "switch", "flip"];
const ACTION_OPEN = ["open", "opens", "opening", "close", "closes", "closing", "lift", "lifting", "unzip", "zip", "fold", "unfold"];
const ACTION_SCOOP = ["scoop", "scooping", "sprinkle", "sprinkling", "spoon", "stir"];
const ACTION_ADD = ["add", "adds", "adding", "put", "putting", "insert", "inserting", "place", "placing", "load", "loading", "plug", "plugging", "attach", "attaching"];
const ACTION_USE = ["use", "using", "hold", "holding", "wear", "wearing", "apply", "applying", "spray", "spraying", "wipe", "wiping", "demonstrate", "carry", "carrying", "sit", "sleep", "rotate", "turn", "adjust", "adjusting", "spread"];
const OBJECT_LOOSE = ["powder", "grounds", "leaves", "granules", "sugar", "salt", "flakes", "seeds", "loose", "material", "spice", "spices", "coffee", "tea"];
const OBJECT_ITEM = ["item", "items", "pod", "pods", "capsule", "capsules", "bag", "bags", "sachet", "cartridge", "battery", "batteries", "cable", "plug", "filter"];
const PART_OPENABLE = ["lid", "cover", "door", "flap", "zipper", "cap", "compartment", "drawer", "latch"];

// The generic cue a label's facets amount to, or undefined when they say nothing the cue list covers.
export function cueForFacets(facets: Facets): CueName | undefined {
  const { action, object, part, shot } = facets;
  if (hasAny(action, ACTION_POUR)) return "liquid_pouring";
  if (hasAny(action, ACTION_SCOOP)) return "loose_material_or_spoon";
  if (hasAny(action, ACTION_ADD)) return hasAny(object, OBJECT_LOOSE) && !hasAny(object, OBJECT_ITEM) ? "loose_material_or_spoon" : "item_placed_in_container";
  if (hasAny(action, ACTION_OPEN) || (hasAny(part, PART_OPENABLE) && action !== undefined && !hasAny(action, ACTION_PRESS))) return "lid_or_cover_handled";
  if (hasAny(action, ACTION_PRESS)) return "button_pressed";
  if (hasAny(action, ACTION_USE)) return "product_in_use";
  if (words(part).includes("label") || words(part).includes("logo")) return "label_or_text_visible";
  if (hasAny(object, ["packaging", "package", "box"]) || hasAny(shot, ["packaging", "unboxing"])) return "packaging_visible";
  if (hasAny(shot, ["closeup", "close", "detail", "macro"])) return "product_closeup";
  return undefined;
}

// The cues that can show these facets, best first. "Add tea" may be loose tea or tea bags, so both count.
export function cuesForFacets(facets: Facets): CueName[] {
  const primary = cueForFacets(facets);
  if (!primary) return [];
  if (hasAny(facets.action, ACTION_ADD) && !hasAny(facets.action, ACTION_SCOOP)) {
    const loose = hasAny(facets.object, OBJECT_LOOSE) && !hasAny(facets.object, OBJECT_ITEM);
    if (loose) return ["loose_material_or_spoon", "item_placed_in_container"];
  }
  return [primary];
}

const CUE_FACETS: Record<CueName, Facets> = {
  liquid_pouring: { action: "pour", object: "liquid" },
  loose_material_or_spoon: { action: "scoop", object: "loose material" },
  item_placed_in_container: { action: "place", object: "item", target: "container" },
  button_pressed: { action: "press", part: "button" },
  lid_or_cover_handled: { action: "open", part: "lid" },
  product_in_use: { action: "use", object: "product" },
  product_closeup: { shot: "closeup" },
  label_or_text_visible: { part: "label" },
  packaging_visible: { object: "packaging" },
};
export const facetsForCue = (cue: CueName): Facets => ({ ...CUE_FACETS[cue] });

// --- Reading ----------------------------------------------------------------------------------

export type ParsedLabels = { labels: FootageLabel[]; problems: string[]; version: 1 | 2 | 0 };

const LEGACY_KEY = /^(.*)\|(-?\d+(?:\.\d+)?)\|(\d+(?:\.\d+)?)$/;

// Reads a labels file of either version. Bad entries are dropped and listed; the rest still count.
export function parseFootageLabels(raw: unknown): ParsedLabels {
  const problems: string[] = [];
  if (!raw || typeof raw !== "object") return { labels: [], problems: ["labels file ignored: not an object"], version: 0 };
  const data = raw as { format?: unknown; labels?: unknown };
  const list = Array.isArray(data.labels) ? data.labels : [];
  const labels: FootageLabel[] = [];

  if (data.format === LEGACY_LABELS_FORMAT) {
    for (const item of list) {
      const entry = item as Record<string, unknown> | null;
      const key = entry && typeof entry.key === "string" ? LEGACY_KEY.exec(entry.key) : null;
      if (!entry || !key || !isCueName(entry.cue) || typeof entry.present !== "boolean") {
        problems.push(`label ignored: ${JSON.stringify(item)}`);
        continue;
      }
      const start = Number(key[2]);
      const duration = Number(key[3]);
      labels.push({
        sourceVideo: key[1],
        startSeconds: start,
        endSeconds: start + duration,
        facets: facetsForCue(entry.cue),
        cue: entry.cue,
        present: entry.present,
        ...(typeof entry.note === "string" ? { note: entry.note } : {}),
        legacy: true,
      });
    }
    return { labels, problems, version: 1 };
  }

  if (data.format !== FOOTAGE_LABELS_FORMAT) {
    return { labels: [], problems: [`labels file ignored: format is not ${FOOTAGE_LABELS_FORMAT} or ${LEGACY_LABELS_FORMAT}`], version: 0 };
  }
  for (const item of list) {
    const entry = item as Record<string, unknown> | null;
    const facets = normalizeFacets(entry?.facets);
    const cue = isCueName(entry?.cue) ? (entry?.cue as CueName) : undefined;
    const valid =
      !!entry && typeof entry.sourceVideo === "string" && entry.sourceVideo.length > 0 && typeof entry.present === "boolean" &&
      Number.isFinite(entry.startSeconds) && Number.isFinite(entry.endSeconds) &&
      (entry.startSeconds as number) >= 0 && (entry.endSeconds as number) > (entry.startSeconds as number) &&
      (Object.keys(facets).length > 0 || cue !== undefined) &&
      (entry.cue === undefined || cue !== undefined) &&
      (entry.fingerprint === undefined || typeof entry.fingerprint === "string");
    if (!valid) {
      problems.push(`label ignored: ${JSON.stringify(item)}`);
      continue;
    }
    labels.push({
      sourceVideo: entry.sourceVideo as string,
      ...(typeof entry.fingerprint === "string" ? { fingerprint: entry.fingerprint } : {}),
      startSeconds: entry.startSeconds as number,
      endSeconds: entry.endSeconds as number,
      facets,
      ...(cue ? { cue } : {}),
      present: entry.present as boolean,
      ...(typeof entry.note === "string" ? { note: entry.note } : {}),
    });
  }
  return { labels, problems, version: 2 };
}

// --- Turning labels into per-window evidence -----------------------------------------------------------------

export type LabelOutcome = { label: FootageLabel; applied: number; reason?: string };

// What a label says about one window, with its facets (matched semantically by the planner).
export type LabelFact = {
  key: string;
  facets: Facets;
  present: boolean;
  // the part of the label inside this window
  startSeconds?: number;
  endSeconds?: number;
  // the whole labelled stretch, which may run into the neighbouring window
  spanStart?: number;
  spanEnd?: number;
  note?: string;
};

export type AppliedLabels = {
  // What the matcher reads (moment-tags.ts): one entry per window and cue, in file order.
  humanLabels: HumanLabel[];
  // One per window a label reaches, even when its facets name no generic cue.
  facts: LabelFact[];
  outcomes: LabelOutcome[];
  warnings: string[];
};

const overlap = (aStart: number, aEnd: number, bStart: number, bEnd: number) => Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));

// `fingerprints` maps a source path to the current fingerprint of that file (omit a source that cannot be checked).
export function applyFootageLabels(labels: FootageLabel[], moments: MomentRef[], fingerprints: Record<string, string> = {}): AppliedLabels {
  const humanLabels: HumanLabel[] = [];
  const facts: LabelFact[] = [];
  const outcomes: LabelOutcome[] = [];
  const warnings: string[] = [];
  const sources = new Set(moments.map((moment) => moment.sourceVideo));
  const describe = (label: FootageLabel) => `${label.sourceVideo} ${label.startSeconds}-${label.endSeconds}s`;

  for (const label of labels) {
    const reject = (reason: string) => {
      outcomes.push({ label, applied: 0, reason });
      warnings.push(`Label ignored (${reason}): ${describe(label)}`);
    };
    if (!sources.has(label.sourceVideo)) {
      reject("source video not found in the footage scan");
      continue;
    }
    const current = fingerprints[label.sourceVideo];
    if (!label.legacy && label.fingerprint !== undefined && current !== undefined && label.fingerprint !== current) {
      reject("the video file has changed since it was labelled");
      continue;
    }
    const cue = label.cue ?? cueForFacets(label.facets);
    if (!label.legacy && label.fingerprint === undefined) warnings.push(`Label has no fingerprint, so a changed video cannot be detected: ${describe(label)}`);
    if (!label.legacy && label.fingerprint !== undefined && current === undefined) warnings.push(`The video file could not be checked against the label's fingerprint: ${describe(label)}`);

    let applied = 0;
    for (const moment of moments) {
      if (moment.sourceVideo !== label.sourceVideo) continue;
      const end = moment.startSeconds + moment.durationSeconds;
      const shared = overlap(label.startSeconds, label.endSeconds, moment.startSeconds, end);
      let reaches: boolean;
      if (label.legacy) reaches = Math.abs(label.startSeconds - moment.startSeconds) < 1e-6 && Math.abs(label.endSeconds - end) < 1e-6;
      else if (label.present) reaches = shared >= MIN_LABEL_OVERLAP_SECONDS - 1e-9 || shared >= (label.endSeconds - label.startSeconds) / 2 - 1e-9;
      else reaches = shared / moment.durationSeconds >= MIN_NEGATIVE_COVERAGE - 1e-9;
      if (!reaches) continue;
      const startSeconds = Math.max(label.startSeconds, moment.startSeconds);
      const endSeconds = Math.min(label.endSeconds, end);
      // "Not there" with a destination, part or object says something narrower than "no such action":
      // it must not sink every window with that action, so it stays a fact only (matched by facets).
      const narrowNegative = !label.present && !label.cue && !label.legacy && (["object", "target", "part"] as const).some((slot) => label.facets[slot]);
      if (cue && !narrowNegative) {
        humanLabels.push({ key: momentKey(moment), cue, present: label.present, ...(label.note ? { note: label.note } : {}), startSeconds, endSeconds });
      }
      facts.push({
        key: momentKey(moment),
        facets: Object.keys(label.facets).length > 0 ? label.facets : cue ? facetsForCue(cue) : {},
        present: label.present,
        startSeconds,
        endSeconds,
        spanStart: label.startSeconds,
        spanEnd: label.endSeconds,
        ...(label.note ? { note: label.note } : {}),
      });
      applied++;
    }
    outcomes.push({ label, applied, ...(applied === 0 ? { reason: label.present ? "no window shares enough footage with it" : "it does not cover most of any window" } : {}) });
    if (applied === 0) warnings.push(`Label reaches no window (${label.present ? "too little overlap" : "covers under 60% of every window"}): ${describe(label)}`);
  }
  return { humanLabels, facts, outcomes, warnings };
}

// Current fingerprints of source files (size and modification time, like the footage scan). A file that
// cannot be read is left out, so its labels are applied without the check.
export async function statFingerprints(sources: string[], resolve: (source: string) => string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const source of sources) {
    try {
      const info = await stat(resolve(source));
      out[source] = fingerprintOf(info.size, info.mtimeMs);
    } catch {
      // unchecked
    }
  }
  return out;
}
