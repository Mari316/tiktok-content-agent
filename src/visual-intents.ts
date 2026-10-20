// E2: what each part of the script asks to see, as separate ordered visual intents. Pure: no files, no AI.
//
// An intent is one thing done on camera: an action, the object it moves, where it goes (target) and the
// product part involved, e.g. "fill the water reservoir" (pour, liquid, reservoir) or "press a button"
// (press, part: button). A sentence with several actions ("fill the reservoir and press a button")
// becomes several intents, in the order they are said. Nothing here knows any product: the words come
// from the generic lexicon (facet-lexicon.ts), plus, optionally, terms taken from the product's own
// description.

import {
  ACTION_OF_WORD,
  SETTING_NOUNS,
  WORD_CLASSES,
  classOfPhrase,
  contentWords,
  type SlotName,
} from "./facet-lexicon.js";
import { cueForFacets, cuesForFacets } from "./footage-labels.js";
import type { CueName } from "./visual-cues.js";
import { splitScript } from "./visual-requirements.js";

export type VisualIntent = {
  sentenceIndex: number;
  intentIndex: number;
  // The words of the clause this intent comes from.
  clause: string;
  action: string;
  object?: string;
  target?: string;
  part?: string;
  // What a setting refers to ("brew strength" for a control), when the part is a control.
  detail?: string;
  // Word positions in the sentence (end exclusive), used to time the intent inside its sentence.
  wordStart: number;
  wordEnd: number;
  // The generic cue the facets amount to, if any (evidence from the Vision panel is read through it).
  cue?: CueName;
  // Every cue that can show it, best first (the first is `cue`).
  cues?: CueName[];
  // A mention of a product part or of a property printed on the packaging, in a sentence with no action of its own
  // (feature-mentions.ts). `featureTerm` is the stem of the word; it is matched against the person's labels only.
  feature?: "part" | "claim";
  featureTerm?: string;
};

export type SentenceIntents = { sentenceIndex: number; sentence: string; intents: VisualIntent[] };
export type Clause = { action?: string; object?: string; target?: string; part?: string; detail?: string };

const PREPOSITIONS = new Set(["into", "in", "inside", "onto", "on", "to", "over", "through", "under", "from", "with", "at", "by", "for", "of", "between", "around", "toward", "towards", "up", "down", "out", "about", "like", "near", "beside", "against"]);
const TARGET_PREPOSITIONS = new Set(["into", "inside", "in", "onto", "on", "to", "over", "toward", "towards", "under"]);
const CONNECTORS = new Set([",", ";", "and", "then", "before", "after", "while", "so"]);
const NOT_A_TARGET = new Set(["liking", "taste", "preference", "preferences", "needs", "need", "desire", "style", "likings", "mood", "place", "use"]);
const PURCHASE_WORDS = new Set(["cart", "basket", "checkout"]);
const BREW_SETTING = /\bbrew(?:s|ed|ing)?\s+(?:strength|setting|settings|level|time)\b/g;

// Two-word verbs of a script, joined into one word so the lexicon can see them: "look at the box" (show) and
// "take the bottle out", "take out of the box" (take something out, which means holding it). Only the SCRIPT is read
// this way: a description of a clip that says "looking at the camera" is not a shot of showing the product.
const LOOK_AT = /\b(?:look|looks|looked|looking)\s+(?:(?:closely|carefully|right)\s+)?at\b/g;
const TAKE_OUT = /\b(?:take|takes|took|taking)\s+((?:(?!(?:and|then|so|before|after|while)\b)[a-z']+\s+){0,3}?)out\b/g;
// "take the stress out of your morning" takes nothing out of anything: abstract things are not shots.
const ABSTRACT_THINGS = /\b(?:stress|worry|worries|guesswork|hassle|pain|mess|fun|effort|work|struggle|pressure|time|doubt|risk|waiting|confusion|frustration)\b/;
const joinPhrasalVerbs = (text: string): string =>
  text.replace(LOOK_AT, "look_at").replace(TAKE_OUT, (match: string, between: string) => (ABSTRACT_THINGS.test(between) ? match : `take_out ${between}`.trimEnd() + " "));

// Light that falls on the product ("hold it up to the light") is the room, not a part of the product (an indicator light).
const AMBIENT_LIGHT_WORDS = new Set(["light", "lights", "sun", "sunlight", "daylight", "natural", "bright", "soft", "warm", "golden", "window", "morning", "strong", "good"]);
const isAmbientLight = (phrase: string | undefined): boolean => {
  const words = contentWords(phrase ?? "");
  return words.length > 0 && words.every((w) => AMBIENT_LIGHT_WORDS.has(w)) && words.some((w) => /^(light|lights|sunlight|daylight|sun)$/.test(w));
};

const tokenize = (text: string, phrasal = false): string[] =>
  (phrasal ? joinPhrasalVerbs(text.toLowerCase()) : text.toLowerCase()).replace(BREW_SETTING, (match) => match.replace(/\bbrew\w*/, "brew_")).replace(/[’]/g, "'").match(/[a-z0-9_']+|[,;.!?]/g) ?? [];

// "adds to that feel" means contributes to; it puts nothing anywhere ("add the tea to the pitcher" has an object between them).
const ADD_WORDS = new Set(["add", "adds", "added", "adding"]);
// After one of these, a word that is not an -ing form is a noun: "in place", "in use", "out of place", "at hand".
const NOUN_AFTER = new Set(["in", "into", "of", "at"]);

const isVerb = (tokens: string[], index: number): boolean => {
  const word = tokens[index];
  if (!ACTION_OF_WORD.has(word)) return false;
  // "is used to pour": the purpose clause carries the action, not "used"
  if (tokens[index + 1] === "to" && (word === "used" || word === "uses")) return false;
  if (tokens[index + 1] === "to" && ADD_WORDS.has(word)) return false;
  // a leading noun use: "the setting", "a turn", "the touch": treated as a verb only after a non-article
  const previous = tokens[index - 1];
  if (previous && NOUN_AFTER.has(previous) && !word.endsWith("ing")) return false;
  if (previous && ["the", "a", "an", "this", "that", "its", "their"].includes(previous) && !["brewing", "pouring"].includes(word)) return false;
  return true;
};

function phraseAfter(tokens: string[], from: number, stopAtPreposition: boolean): { words: string[]; next: number } {
  const words: string[] = [];
  let i = from;
  while (i < tokens.length && !/^[,;.!?]$/.test(tokens[i])) {
    if (stopAtPreposition && PREPOSITIONS.has(tokens[i])) break;
    if (!stopAtPreposition && PREPOSITIONS.has(tokens[i]) && words.length > 0) break;
    if (tokens[i] === "and" && words.length > 0 && !stopAtPreposition) break;
    words.push(tokens[i]);
    i++;
  }
  return { words, next: i };
}

const clean = (words: string[]): string | undefined => {
  const kept = contentWords(words.join(" ").replace(/_/g, " ")).join(" ").trim();
  return kept || undefined;
};

// The facets of one clause of text (a script clause or a description of a clip).
export function parseClause(text: string, partTerms: ReadonlySet<string> = new Set()): Clause {
  const tokens = tokenize(text);
  const verbAt = tokens.findIndex((_, index) => isVerb(tokens, index));
  if (verbAt === -1) return {};
  const action = ACTION_OF_WORD.get(tokens[verbAt]) as string;
  const afterVerb = phraseAfter(tokens, verbAt + 1, true);
  let objectPhrase = clean(afterVerb.words);
  let targetPhrase: string | undefined;
  let i = afterVerb.next;
  while (i < tokens.length && !/^[,;.!?]$/.test(tokens[i]) && tokens[i] !== "and") {
    if (TARGET_PREPOSITIONS.has(tokens[i]) && targetPhrase === undefined) {
      const target = phraseAfter(tokens, i + 1, true);
      const phrase = clean(target.words);
      const last = phrase ? contentWords(phrase)[contentWords(phrase).length - 1] : undefined;
      // "to wake it", "to your liking" are purposes, not places: with "to" the place must be a known kind of thing
      const placeLike = tokens[i] !== "to" || classOfPhrase(phrase) !== undefined;
      if (phrase && last && !NOT_A_TARGET.has(last) && placeLike && !isAmbientLight(phrase)) targetPhrase = phrase;
      i = Math.max(target.next, i + 1);
    } else i++;
  }

  const clause: Clause = { action };
  const headClass = classOfPhrase(objectPhrase);
  const head = contentWords(objectPhrase).slice(-1)[0];
  if (objectPhrase && head && SETTING_NOUNS.has(head)) {
    clause.part = "control";
    clause.detail = objectPhrase;
    objectPhrase = undefined;
  } else if (objectPhrase && (headClass === "control" || headClass === "indicator" || headClass === "openable" || headClass === "closure" || headClass === "handle" || headClass === "connector" || (head !== undefined && partTerms.has(head) && headClass === undefined))) {
    clause.part = objectPhrase;
    objectPhrase = undefined;
  } else if (objectPhrase && action === "pour" && (headClass === "reservoir" || headClass === "vessel" || headClass === "drinkware")) {
    // "fill the water reservoir": what is filled is the destination, and what goes in is a liquid
    targetPhrase = targetPhrase ?? objectPhrase;
    objectPhrase = contentWords(objectPhrase).filter((w) => classOfPhrase(w) === "liquid").join(" ") || "liquid";
  }
  if (objectPhrase) clause.object = objectPhrase;
  if (targetPhrase) {
    const targetClass = classOfPhrase(targetPhrase);
    if (!clause.part && (targetClass === "control" || targetClass === "openable" || targetClass === "closure" || targetClass === "indicator" || targetClass === "handle" || targetClass === "connector") && action !== "pour" && action !== "insert") clause.part = targetPhrase;
    else clause.target = targetPhrase;
  }
  return clause;
}

// Every intent of the script, sentence by sentence. `partTerms` are extra words that name product parts
// (taken from the product's own description), so a part the generic lexicon does not know can still be recognised.
export function extractIntents(narration: string, partTerms: ReadonlySet<string> = new Set()): SentenceIntents[] {
  return splitScript(narration).map((sentence, sentenceIndex) => {
    const tokens = tokenize(sentence, true);
    const wordIndex: number[] = []; // token index -> word index (punctuation has none)
    let words = 0;
    tokens.forEach((token, i) => {
      wordIndex[i] = /^[,;.!?]$/.test(token) ? -1 : words++;
    });
    const verbs = tokens.map((_, index) => index).filter((index) => isVerb(tokens, index));
    // a boundary sits at the last connector between two verbs
    const starts = [0];
    for (let v = 1; v < verbs.length; v++) {
      let boundary = -1;
      for (let i = verbs[v] - 1; i > verbs[v - 1]; i--) {
        if (CONNECTORS.has(tokens[i])) {
          boundary = i;
          break;
        }
      }
      if (boundary !== -1) starts.push(boundary + 1);
    }
    const intents: VisualIntent[] = [];
    starts.forEach((start, index) => {
      const end = index + 1 < starts.length ? starts[index + 1] : tokens.length;
      const text = tokens.slice(start, end).join(" ").replace(/\bbrew_/g, "brew");
      // "add it to your cart" is a purchase call, not something done on camera
      if (tokens.slice(start, end).some((token) => PURCHASE_WORDS.has(token))) return;
      const clause = parseClause(text, partTerms);
      if (!clause.action) return;
      const firstWord = wordIndex.slice(start, end).find((w) => w >= 0) ?? 0;
      const nextStart = index + 1 < starts.length ? wordIndex.slice(starts[index + 1]).find((w) => w >= 0) ?? words : words;
      const facets = { action: clause.action, object: clause.object, target: clause.target, part: clause.part };
      intents.push({
        sentenceIndex,
        intentIndex: intents.length,
        clause: text.replace(/\blook_at\b/g, "look at").replace(/\btake_out\b/g, "take out").replace(/\s+([,;.!?])/g, "$1"),
        action: clause.action,
        ...(clause.object ? { object: clause.object } : {}),
        ...(clause.target ? { target: clause.target } : {}),
        ...(clause.part ? { part: clause.part } : {}),
        ...(clause.detail ? { detail: clause.detail } : {}),
        wordStart: intents.length === 0 ? 0 : firstWord,
        wordEnd: nextStart,
        ...(cueForFacets(facets) ? { cue: cueForFacets(facets), cues: cuesForFacets(facets) } : {}),
      });
    });
    // the last intent runs to the end of the sentence, the first from its start
    if (intents.length > 0) intents[intents.length - 1].wordEnd = words;
    return { sentenceIndex, sentence, intents };
  });
}

export const SLOTS: SlotName[] = ["object", "target", "part"];
export const PART_CLASS_NAMES = Object.keys(WORD_CLASSES);
