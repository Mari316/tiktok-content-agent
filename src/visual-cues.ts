// Stage T1-a: the visual cues a Vision model may be asked about, and how far each answer can be
// trusted. Pure data and helpers: no files, no AI.
//
// The cues are generic (liquid being poured, loose material added, a button pressed...), not tied to
// one product. How much to believe each cue comes from measurements (see `evidence`); a cue that
// has never been measured is treated as uncertain until it is.
//
// Trust tiers
//   reliable   a "yes" counts as evidence; a "no" proves nothing (the model also misses things)
//   uncertain  a "yes" is only a hint until confirmed (second frame, other wording)
//   untrusted  a "yes" never confirms anything; only a human label can

export type CueName =
  | "liquid_pouring"
  | "loose_material_or_spoon"
  | "item_placed_in_container"
  | "button_pressed"
  | "lid_or_cover_handled"
  | "product_in_use"
  | "product_closeup"
  | "label_or_text_visible"
  | "packaging_visible";

export type Tier = "reliable" | "uncertain" | "untrusted";

// How a "yes" may be confirmed beyond the first answer.
export type Confirmation = "none" | "second-frame" | "human";

// Highest confidence the system may reach on its own for a requirement that rests on this cue.
export type Ceiling = "confirmed" | "likely" | "unverified";

export type CueEvidence = {
  source: string;
  positives: number;
  found: number;
  negatives: number;
  falseAlarms: number;
  note: string;
};

export type Cue = {
  name: CueName;
  // Neutral yes/no question for the model (never mentions what the script wants).
  question: string;
  tier: Tier;
  // null = never measured.
  evidence: CueEvidence | null;
};

const BENCHMARK = "Stage 0e/0f micro-benchmark, 16 Iced Tea Maker windows, one frame each";

const REGISTRY: readonly Cue[] = Object.freeze([
  {
    name: "liquid_pouring",
    question: "A liquid is clearly being poured or is streaming into or out of a container.",
    tier: "reliable",
    evidence: {
      source: BENCHMARK,
      positives: 2,
      found: 1,
      negatives: 14,
      falseAlarms: 0,
      note: "No false alarms, but pouring water into the machine was missed: absence proves nothing.",
    },
  },
  {
    name: "loose_material_or_spoon",
    question: "Loose material (leaves, grounds, powder, granules) or a spoon scooping it is clearly visible.",
    tier: "uncertain",
    evidence: {
      source: BENCHMARK,
      positives: 2,
      found: 2,
      negatives: 14,
      falseAlarms: 0,
      note: "Correct on both benchmark examples, but the neutral-prompt run on all 43 Iced Tea Maker moments (T1-e) gave one yes, and it was false (pouring water); the real scooping frame was missed. Two examples were too few to trust it.",
    },
  },
  {
    name: "item_placed_in_container",
    question: "Small separate items (paper bags, pods, capsules) are being placed into a container.",
    tier: "uncertain",
    evidence: {
      source: BENCHMARK,
      positives: 2,
      found: 2,
      negatives: 14,
      falseAlarms: 3,
      note: "False alarms on ice cubes and a white filter basket: needs confirmation.",
    },
  },
  {
    name: "button_pressed",
    question: "A finger is pressing a physical button on the product.",
    tier: "untrusted",
    evidence: {
      source: BENCHMARK,
      positives: 1,
      found: 1,
      negatives: 15,
      falseAlarms: 12,
      note: "Answered yes for almost every window with a hand in view, with one frame or four.",
    },
  },
  { name: "lid_or_cover_handled", question: "A hand is clearly opening or closing a lid, cover or door.", tier: "uncertain", evidence: null },
  { name: "product_in_use", question: "The product is clearly being used by a person.", tier: "uncertain", evidence: null },
  { name: "product_closeup", question: "A close-up of the product's surface, material or one of its parts fills the frame.", tier: "uncertain", evidence: null },
  { name: "label_or_text_visible", question: "A label, logo or printed text on the product is legible.", tier: "uncertain", evidence: null },
  { name: "packaging_visible", question: "The product's box or packaging is clearly visible.", tier: "uncertain", evidence: null },
]);

export const CUES: readonly Cue[] = REGISTRY;

export const CUE_NAMES: readonly CueName[] = Object.freeze(REGISTRY.map((cue) => cue.name));

export function getCue(name: CueName): Cue {
  const cue = REGISTRY.find((item) => item.name === name);
  if (!cue) throw new Error(`Unknown visual cue: ${name}`);
  return cue;
}

export function isCueName(value: unknown): value is CueName {
  return typeof value === "string" && (CUE_NAMES as readonly string[]).includes(value);
}

export function confirmationFor(tier: Tier): Confirmation {
  return tier === "reliable" ? "none" : tier === "uncertain" ? "second-frame" : "human";
}

// What the system itself may conclude from a "yes" answer for this cue.
export function maxAutomaticConfidence(name: CueName): Ceiling {
  const tier = getCue(name).tier;
  return tier === "reliable" ? "confirmed" : tier === "uncertain" ? "likely" : "unverified";
}

const ORDER: Record<Ceiling, number> = { unverified: 0, likely: 1, confirmed: 2 };

// Best ceiling among alternative cues (any of them may satisfy a requirement).
export function bestCeiling(names: CueName[]): Ceiling | null {
  if (names.length === 0) return null;
  return names.map(maxAutomaticConfidence).reduce((best, next) => (ORDER[next] > ORDER[best] ? next : best));
}
