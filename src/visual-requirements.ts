// Stage T1-a: turn the advertising script into visual requirements. Pure: no files, no AI.
//
// Each sentence either needs a literal kind of shot ("pour", "press the button", "close-up of the
// material"), only asks for the product in general, or describes something a camera cannot show
// (scent, notes, sound) and therefore needs no matching shot at all.
//
// A requirement lists alternative cues: it is satisfied when ANY of them is seen. What may be
// concluded automatically depends on how far each cue can be trusted (visual-cues.ts); a
// requirement that rests only on an untrusted cue (for example a button press) can never be
// confirmed by the system, only by a human label.

import { sentenceIntent, type FocusKind } from "./clip-matching.js";
import {
  bestCeiling,
  confirmationFor,
  getCue,
  type Ceiling,
  type Confirmation,
  type CueName,
  type Tier,
} from "./visual-cues.js";

export type RequirementCue = {
  cue: CueName;
  // primary: the sentence names this action or thing; supporting: only a hint.
  role: "primary" | "supporting";
  tier: Tier;
  confirmation: Confirmation;
};

export type RequirementKind = "visual" | "generic" | "nonvisual";

export type VisualRequirement = {
  sentenceIndex: number;
  sentence: string;
  kind: RequirementKind;
  // What the sentence asks to see, from sentenceIntent (most specific first).
  focus: FocusKind[];
  cues: RequirementCue[];
  // True when at least one primary cue is named by the sentence.
  needsLiteralShot: boolean;
  // Best confidence the system can reach by itself; null when the sentence names no cue.
  ceiling: Ceiling | null;
  note: string;
};

export type RequirementSummary = {
  sentences: number;
  needingShot: number;
  generic: number;
  nonvisual: number;
  // Requirements that only a human label can confirm.
  humanOnly: number;
};

// Same sentence split the planner uses to cut the narration.
export function splitScript(narration: unknown): string[] {
  if (typeof narration !== "string") return [];
  return (narration.match(/[^.!?]+[.!?]*/g) ?? []).map((part) => part.trim()).filter(Boolean);
}

type Rule = { cue: CueName; test: (text: string) => boolean };

const ADD_VERB = /\b(?:add|adds|added|adding|put|puts|putting|toss|tosses|drop|drops|dropping|measure|measures|pour in)\b/;
const LOOSE_MATERIAL = /\b(?:tea|coffee|grounds?|leaves|powder|sugar|salt|spices?|seeds?|granules?|flakes?)\b(?!\s*bags?)/;

// Words that make a sentence a purchase call ("add it to your cart"): "add" there is not an action on camera.
const PURCHASE_CALL = /\b(?:cart|basket|checkout)\b/;
// "brew strength" is a setting, not liquid being poured.
const BREW_SETTING = /\bbrew(?:s|ed|ing)?\s+(?:strength|setting|settings|level|time)\b/g;
const LOOSE_ADD_CUES: ReadonlySet<CueName> = new Set<CueName>(["loose_material_or_spoon", "item_placed_in_container"]);

// Action words, written for any product. Each rule yields a primary cue.
const ACTION_RULES: Rule[] = [
  {
    cue: "liquid_pouring",
    test: (t) =>
      /\b(?:pour|pours|poured|pouring|refill|refills|refilled|refilling|brew|brews|brewed|brewing|steep|steeps|steeped|steeping|drip|drips|dripping)\b/.test(t) ||
      /\bfill(?:s|ed|ing)?\s+(?:up\s+)?(?:your\s+|a\s+|the\s+)?(?:water\s+)?(?:glass|cup|mug|pitcher|bottle|carafe|reservoir|tank|jug|kettle|container)\b/.test(t),
  },
  {
    cue: "loose_material_or_spoon",
    test: (t) =>
      /\b(?:scoop|scoops|scooped|scooping|sprinkle|sprinkles|sprinkled|sprinkling|spoon|spoons|spoonful|spoonfuls)\b/.test(t) ||
      (ADD_VERB.test(t) && LOOSE_MATERIAL.test(t)),
  },
  {
    cue: "item_placed_in_container",
    test: (t) => /\b(?:tea\s*bags?|pods?|capsules?|sachets?)\b/.test(t),
  },
  {
    cue: "button_pressed",
    test: (t) => /\b(?:press|presses|pressed|pressing)\b/.test(t) || /\bpush[- ]?button\b/.test(t) || /\bbutton\b/.test(t) || /\b(?:turn|turns|switch|switches)\s+(?:it\s+)?on\b/.test(t),
  },
  {
    cue: "lid_or_cover_handled",
    test: (t) => /\b(?:open|opens|opened|opening|close|closes|closed|closing|lift|lifts|lifted|lifting)\b[^.!?]{0,20}\b(?:lid|cover|top|flap|door)\b/.test(t),
  },
  { cue: "packaging_visible", test: (t) => /\b(?:unbox|unboxes|unboxing|box|packaging|package)\b/.test(t) },
  { cue: "label_or_text_visible", test: (t) => /\b(?:label|logo|brand name)\b/.test(t) },
];

// Fixed order: the order of the registry.
const CUE_ORDER: CueName[] = [
  "liquid_pouring",
  "loose_material_or_spoon",
  "item_placed_in_container",
  "button_pressed",
  "lid_or_cover_handled",
  "product_in_use",
  "product_closeup",
  "label_or_text_visible",
  "packaging_visible",
];

function requirementCue(cue: CueName, role: RequirementCue["role"]): RequirementCue {
  const tier = getCue(cue).tier;
  return { cue, role, tier, confirmation: confirmationFor(tier) };
}

export function extractRequirements(narration: unknown, productName: string): VisualRequirement[] {
  const sentences = splitScript(narration);
  return sentences.map((sentence, index) => {
    const intent = sentenceIntent(sentence, index, sentences.length, productName);
    const text = sentence.toLowerCase().replace(BREW_SETTING, " ");
    const purchase = PURCHASE_CALL.test(text);
    const base = { sentenceIndex: index, sentence, focus: intent.kinds };

    if (!intent.visualizable) {
      return {
        ...base,
        kind: "nonvisual" as const,
        cues: [],
        needsLiteralShot: false,
        ceiling: null,
        note: "Describes something a camera cannot show (scent, notes, sound): no literal shot is needed.",
      };
    }

    const primary = new Set<CueName>(
      ACTION_RULES.filter((rule) => rule.test(text) && !(purchase && LOOSE_ADD_CUES.has(rule.cue))).map((rule) => rule.cue)
    );
    const supporting = new Set<CueName>();

    // Hints from what the sentence asks to see. When the sentence names an action, only the action
    // counts: a close-up of the "button" must not stand in for pressing it.
    const namesAction = primary.size > 0;
    for (const kind of intent.kinds) {
      if (namesAction) break;
      if (kind === "in_use" && intent.strict) primary.add("product_in_use");
      else if ((kind === "detail" || kind === "material") && intent.strict) primary.add("product_closeup");
      else if (kind === "packaging" && intent.strict) primary.add("packaging_visible");
      else if (kind === "branding") (intent.strict ? primary : supporting).add("label_or_text_visible");
    }
    // "add tea" may be loose tea or tea bags: either shot serves.
    if (primary.has("loose_material_or_spoon") && !primary.has("item_placed_in_container")) {
      supporting.add("item_placed_in_container");
    }

    const cues: RequirementCue[] = [
      ...CUE_ORDER.filter((cue) => primary.has(cue)).map((cue) => requirementCue(cue, "primary")),
      ...CUE_ORDER.filter((cue) => supporting.has(cue) && !primary.has(cue)).map((cue) => requirementCue(cue, "supporting")),
    ];
    const needsLiteralShot = cues.some((cue) => cue.role === "primary");

    if (cues.length === 0) {
      return {
        ...base,
        kind: "generic" as const,
        cues,
        needsLiteralShot: false,
        ceiling: null,
        note: "Only asks to see the product: any clear product shot fits.",
      };
    }
    const ceiling = bestCeiling(cues.map((cue) => cue.cue));
    return {
      ...base,
      kind: needsLiteralShot ? ("visual" as const) : ("generic" as const),
      cues,
      needsLiteralShot,
      ceiling,
      note:
        ceiling === "unverified"
          ? "Rests only on a cue the model cannot be trusted with: it can be confirmed by a human label only."
          : needsLiteralShot
            ? "Asks for a specific kind of shot."
            : "Only hints at a shot (a closing call to action): any clear product shot fits.",
    };
  });
}

export function summarizeRequirements(requirements: VisualRequirement[]): RequirementSummary {
  return {
    sentences: requirements.length,
    needingShot: requirements.filter((r) => r.needsLiteralShot).length,
    generic: requirements.filter((r) => r.kind === "generic").length,
    nonvisual: requirements.filter((r) => r.kind === "nonvisual").length,
    humanOnly: requirements.filter((r) => r.needsLiteralShot && r.ceiling === "unverified").length,
  };
}
