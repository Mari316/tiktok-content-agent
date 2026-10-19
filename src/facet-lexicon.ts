// Generic word classes for describing what happens in a shot (E2). Not tied to any product: the same
// classes serve a kitchen appliance, a bag, a pillow, a perfume or a gadget. Words outside the classes
// are still compared as plain words; the classes only let two different words mean the same kind of thing
// (a "tank" and a "reservoir") or clearly different things (a "reservoir" and a "glass").

export type SlotName = "object" | "target" | "part";

// Actions: words that name something done on camera, grouped by what they amount to.
export const ACTION_WORDS: Record<string, string[]> = {
  pour: ["pour", "pours", "poured", "pouring", "fill", "fills", "filled", "filling", "refill", "refills", "refilling", "drip", "drips", "dripping", "brew", "brews", "brewed", "brewing", "steep", "steeps", "steeping"],
  press: ["press", "presses", "pressed", "pressing", "push", "pushes", "pushed", "pushing", "tap", "taps", "tapped", "tapping", "touch", "touches", "touched", "touching", "click", "clicks", "clicking", "flip", "flips"],
  open: ["open", "opens", "opened", "opening", "close", "closes", "closed", "closing", "lift", "lifts", "lifted", "lifting", "unzip", "unzips", "unzipping", "zip", "zips", "zipping", "fold", "folds", "folding", "unfold", "unfolds", "unbox", "unboxes", "unboxing", "unwrap", "unwraps", "unwrapping"],
  insert: ["add", "adds", "added", "adding", "put", "puts", "putting", "insert", "inserts", "inserting", "place", "places", "placed", "placing", "load", "loads", "loading", "plug", "plugs", "plugging", "attach", "attaches", "attaching", "slide", "slides", "sliding", "drop", "drops", "dropping", "toss", "tosses", "tossing"],
  scoop: ["scoop", "scoops", "scooped", "scooping", "sprinkle", "sprinkles", "sprinkling", "spoon", "spoons", "stir", "stirs", "stirring"],
  adjust: ["adjust", "adjusts", "adjusted", "adjusting", "turn", "turns", "turned", "turning", "rotate", "rotates", "rotating", "choose", "chooses", "choosing", "select", "selects", "selecting", "change", "changes", "changing", "customize", "customizes", "dial", "dials"],
  use: ["use", "uses", "using", "hold", "holds", "holding", "wear", "wears", "wearing", "apply", "applies", "applying", "spray", "sprays", "spraying", "wipe", "wipes", "wiping", "carry", "carries", "carrying", "spread", "spreads", "spreading", "wrap", "wraps", "wrapping", "lie", "lies", "lying", "grab", "grabs", "grabbing", "grasp", "grasps", "grasping", "pick", "picks", "picking", "take_out"],
  show: ["show", "shows", "showing", "point", "points", "pointing", "display", "displays", "displaying", "look_at"],
};

export const ACTION_OF_WORD: ReadonlyMap<string, string> = new Map(
  Object.entries(ACTION_WORDS).flatMap(([action, list]) => list.map((word) => [word, action] as [string, string]))
);

// Actions are compatible when they are the same kind, or when one is the general "use" of a product.
const USE_UMBRELLA = new Set(["adjust", "show", "scoop", "press"]);
export function actionCompatibility(wanted: string | undefined, seen: string | undefined): number {
  if (!wanted || !seen) return 0;
  if (wanted === seen) return 1;
  if (seen === "use" && USE_UMBRELLA.has(wanted) && wanted !== "press") return 0.6;
  // touching a control and adjusting a setting are the same movement on camera
  if ((wanted === "adjust" && seen === "press") || (wanted === "press" && seen === "adjust")) return 0.6;
  return 0;
}

// Parts and places, in classes. A word belongs to the first class that lists it.
export const WORD_CLASSES: Record<string, string[]> = {
  control: ["button", "buttons", "dial", "dials", "knob", "knobs", "switch", "control", "controls", "selector", "panel", "touchscreen", "trigger", "pedal"],
  indicator: ["display", "screen", "indicator", "gauge", "window", "light", "lights", "meter", "readout"],
  openable: ["lid", "cover", "door", "flap", "cap", "hatch", "top"],
  closure: ["zipper", "zip", "clasp", "buckle", "velcro", "strap", "straps", "latch", "snap", "drawstring"],
  holder: ["pocket", "pockets", "compartment", "slot", "drawer", "bay", "tray", "basket"],
  reservoir: ["reservoir", "tank", "hopper", "basin", "chamber", "well"],
  vessel: ["pitcher", "jug", "carafe", "kettle", "pot", "jar", "bottle", "container", "bowl"],
  drinkware: ["glass", "cup", "mug", "tumbler", "flute"],
  handle: ["handle", "grip", "hanger", "loop"],
  connector: ["cable", "cord", "plug", "port", "socket", "charger", "outlet", "adapter"],
  body: ["skin", "hair", "wrist", "face", "hand", "hands", "neck", "lips", "nails", "body", "knees", "legs", "back", "head", "arm", "arms"],
  surface: ["table", "counter", "countertop", "floor", "bed", "desk", "shelf", "surface"],
  device: ["machine", "maker", "device", "appliance", "unit", "product", "gadget", "tool", "kit"],
  packaging: ["box", "boxes", "packaging", "package", "packages", "carton", "wrapper", "sleeve", "packet", "casing"],
  liquid: ["water", "tea", "coffee", "milk", "juice", "liquid", "drink", "beverage", "oil", "soup", "sauce", "syrup", "perfume", "lotion"],
  loose: ["powder", "grounds", "leaves", "sugar", "salt", "spices", "spice", "granules", "flakes", "seeds", "loose", "dust"],
  item: ["pod", "pods", "capsule", "capsules", "bag", "bags", "sachet", "cartridge", "battery", "batteries", "filter", "phone", "card", "coin", "key", "item", "items", "ice", "cube", "cubes", "wallet"],
};
const CLASS_OF_WORD: ReadonlyMap<string, string> = new Map(Object.entries(WORD_CLASSES).flatMap(([name, list]) => list.map((word) => [word, name] as [string, string])));

// Settings are not parts themselves: "adjust the strength" means using a control.
export const SETTING_NOUNS = new Set(["strength", "level", "setting", "settings", "temperature", "speed", "volume", "mode", "size", "intensity", "brightness", "timer", "time"]);

const STOP = new Set(["the", "a", "an", "your", "my", "our", "their", "his", "her", "its", "some", "any", "this", "that", "these", "those", "just", "right", "now", "easily", "simply", "also", "then", "really", "slowly", "gently", "quickly", "it", "you", "full", "whole", "little", "bit", "of", "and", "or", "shut", "once", "twice", "away", "off", "together", "again", "up", "out", "back"]);
export const contentWords = (phrase: string | undefined): string[] => (phrase ? phrase.split(" ").filter((w) => w && !STOP.has(w)) : []);

// Which classes the words of a phrase belong to; the last word that has a class decides.
export function classOfPhrase(phrase: string | undefined): string | undefined {
  const found = contentWords(phrase).map((word) => CLASS_OF_WORD.get(word)).filter((c): c is string => !!c);
  return found[found.length - 1];
}

// A word of the product's name or its own terms stands for the whole product.
export function classOfPhraseWithProduct(phrase: string | undefined, productTerms: ReadonlySet<string>): string | undefined {
  const own = classOfPhrase(phrase);
  if (own) return own;
  return contentWords(phrase).some((word) => productTerms.has(word)) ? "device" : undefined;
}

// The part of a machine, container or whole product are not in conflict with each other.
const COMPATIBLE: Array<[string, string, number]> = [
  ["device", "reservoir", 0.6],
  ["device", "holder", 0.6],
  ["device", "vessel", 0.5],
  ["device", "openable", 0.5],
  ["vessel", "reservoir", 0.5],
  ["vessel", "drinkware", 0.3],
  ["control", "indicator", 0],
];
export type Relation = { relation: "match" | "compatible" | "conflict" | "unknown"; credit: number };

// How a wanted phrase relates to a phrase seen in the footage (1 credit = same thing, -1 = a different thing).
export function relatePhrases(wanted: string | undefined, seen: string | undefined, productTerms: ReadonlySet<string> = new Set()): Relation {
  const a = contentWords(wanted);
  const b = contentWords(seen);
  if (a.length === 0 || b.length === 0) return { relation: "unknown", credit: 0 };
  const classA = classOfPhraseWithProduct(wanted, productTerms);
  const classB = classOfPhraseWithProduct(seen, productTerms);
  if (classA && classB) {
    if (classA === classB) return { relation: "match", credit: 1 };
    const compatible = COMPATIBLE.find(([x, y]) => (x === classA && y === classB) || (x === classB && y === classA));
    if (compatible && compatible[2] > 0) return { relation: "compatible", credit: compatible[2] };
    return { relation: "conflict", credit: -1 };
  }
  // At least one phrase has no known class: plain words decide, and only a shared word counts.
  const stem = (word: string) => word.replace(/(ies|es|s)$/, "");
  return a.some((x) => b.some((y) => stem(x) === stem(y))) ? { relation: "match", credit: 1 } : { relation: "unknown", credit: 0 };
}
