// E3: the two Vision checks that were validated on two different products, and how their answers are read.
// Pure: no files, no AI, no product names.
//
// What the small local Vision model does reliably is COARSE: is a hand touching the product, and is it holding
// the product itself or its box (13 of 14 and 9 of 9 on a perfume, with and without cropping). What it does NOT do
// is tell small parts apart (a strength dial from a power button from a display window); questions about parts are
// therefore not asked here at all, and nothing the model says about small controls can influence a shot.
//
// Both menus are generic: they name no product, no part, no script word. The answers are never confirmed or verified:
// one frame is "possible", two independent agreeing frames are "likely", disagreement is "unknown".

import { createHash } from "node:crypto";
import { classOfPhrase, contentWords } from "./facet-lexicon.js";
import type { VisualIntent } from "./visual-intents.js";

export const QUESTION_VERSION = 2;
export const MIN_FRAME_GAP = 1;
export const FRAMES_PER_CHECK = 3;

export type QuestionKind = "contact" | "held";
export type OptionKind = "touching" | "near" | "no_hand" | "product" | "box" | "nothing";
export type QuestionOption = { id: string; text: string; kind: OptionKind };

// One question about a window, the same for every product and script, so one answer is cached once per window and frame.
export type VerificationQuestion = {
  id: string;
  version: number;
  kind: QuestionKind;
  text: string;
  options: QuestionOption[];
};

// A question together with what the intent hopes to hear.
export type IntentQuestion = { question: VerificationQuestion; wanted: OptionKind[] };

const hash = (text: string): string => createHash("sha1").update(text).digest("hex");

function menu(kind: QuestionKind, text: string, options: Array<{ text: string; kind: OptionKind }>): VerificationQuestion {
  const lettered = options.map((o, i) => ({ id: String.fromCharCode(65 + i), text: o.text, kind: o.kind }));
  return { id: hash(`v${QUESTION_VERSION}|${kind}|${text}|${lettered.map((o) => o.text).join("|")}`).slice(0, 16), version: QUESTION_VERSION, kind, text, options: lettered };
}

// What is the situation between the hands and the product (validated: 13/14, touching 9/9, no hand 3/3).
export const CONTACT_QUESTION = menu("contact", "What is the situation between the hands and the product in this frame?", [
  { text: "a hand is touching or holding the product", kind: "touching" },
  { text: "a hand is visible but is not touching the product", kind: "near" },
  { text: "no hand is visible", kind: "no_hand" },
]);
// What is in the hand: the product, its packaging, or nothing (validated: product or box 9/9 on frames with a hand).
export const HELD_QUESTION = menu("held", "What is the hand holding or touching in this frame?", [
  { text: "the product itself", kind: "product" },
  { text: "the product's box or packaging", kind: "box" },
  { text: "nothing", kind: "nothing" },
]);
export const VERIFICATION_QUESTIONS: readonly VerificationQuestion[] = [CONTACT_QUESTION, HELD_QUESTION];

// --- Which intents these checks can say something about ------------------------------------------

const HOLDING_VERBS = new Set(["hold", "holds", "holding", "grab", "grabs", "grabbing", "grasp", "grasps", "grasping", "pick", "picks", "picking", "carry", "carries", "carrying"]);
const UNBOXING_VERBS = new Set(["unbox", "unboxes", "unboxing", "unwrap", "unwraps", "unwrapping"]);

const SIDE_WORDS = new Set(["front", "back", "side", "sides", "top", "bottom", "label", "labels", "inside", "outside", "edge", "corner"]);

export type Wish = { contact: boolean; held?: "product" | "box" };

const words = (text: string) => text.toLowerCase().replace(/[’]/g, "'").match(/[a-z0-9']+/g) ?? [];

// What an intent hopes these checks will show. Holding, picking up, showing and unboxing the product or its box;
// anything about a part (a button, a dial, a window, a lid...) is NOT covered, on purpose.
export function verificationWish(intent: Pick<VisualIntent, "action" | "clause" | "object" | "part" | "target">): Wish | undefined {
  if (intent.part) return undefined;
  const clauseWords = words(intent.clause);
  const takeOut = /\btake out\b/.test(intent.clause.toLowerCase());
  const isPackaging = (text: string) => classOfPhrase(text) === "packaging" || contentWords(text).some((w) => classOfPhrase(w) === "packaging");
  // "show the front of the box": the object is only a side, so the box named in the clause is what is meant
  const onlyASide = contentWords(intent.object ?? "").length > 0 && contentWords(intent.object ?? "").every((w) => SIDE_WORDS.has(w));
  // "take it out of the box": the box is where it comes from, so what is held is the product (unless the box itself is taken out)
  const packaging = takeOut ? isPackaging(intent.object ?? "") : isPackaging(intent.object ?? "") || ((!intent.object || onlyASide) && clauseWords.some((w) => isPackaging(w)));
  const holding = takeOut || clauseWords.some((w) => HOLDING_VERBS.has(w));
  const unboxing = clauseWords.some((w) => UNBOXING_VERBS.has(w));
  if (unboxing) return { contact: true, held: "box" };
  if (intent.action === "open" && packaging) return { contact: true, held: "box" };
  if (intent.action === "use" && holding) return { contact: true, held: packaging ? "box" : "product" };
  if (intent.action === "show" && intent.object) return { contact: false, held: packaging ? "box" : "product" };
  return undefined;
}

// The checks that could settle an intent (zero when it is about nothing these checks can tell).
export function buildQuestions(intent: VisualIntent): IntentQuestion[] {
  const wish = verificationWish(intent);
  if (!wish) return [];
  const out: IntentQuestion[] = [];
  if (wish.contact) out.push({ question: CONTACT_QUESTION, wanted: ["touching"] });
  if (wish.held) out.push({ question: HELD_QUESTION, wanted: [wish.held] });
  return out;
}

export const questionById = (id: string): VerificationQuestion | undefined => VERIFICATION_QUESTIONS.find((q) => q.id === id);

// The text sent to the Vision model with one frame. Neutral: it never says what the script wants.
export function buildVerificationPrompt(question: VerificationQuestion): string {
  return [
    "You are looking at one frame from a short video clip showing a product.",
    `Question: ${question.text}`,
    "Options:",
    ...question.options.map((o) => `${o.id}. ${o.text}`),
    `Answer ONLY with a JSON object: { "answer": "<one option letter>" }. Use "unclear" if you cannot tell. Do not guess.`,
  ].join("\n");
}

// One answer: an option letter, "unclear", or null when the reply was not usable (unknown, never a "no").
export function parseVerificationAnswer(raw: string, question: Pick<VerificationQuestion, "options">): string | null {
  let value: unknown;
  const text = typeof raw === "string" ? raw.trim() : "";
  try {
    value = JSON.parse(text);
  } catch {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    try {
      value = start >= 0 && end > start ? JSON.parse(text.slice(start, end + 1)) : undefined;
    } catch {
      value = undefined;
    }
  }
  const answer = value && typeof value === "object" ? (value as Record<string, unknown>).answer : undefined;
  if (typeof answer !== "string") return null;
  const cleaned = answer.trim();
  if (/^unclear$/i.test(cleaned)) return "unclear";
  const letter = cleaned.toUpperCase();
  return question.options.some((o) => o.id === letter) ? letter : null;
}

// Frames around the action: the focus (a seen or labelled time, otherwise the strongest motion) and others at least
// MIN_FRAME_GAP seconds away, all inside the window. Deterministic.
export function verificationFrames(window: { startSeconds: number; durationSeconds: number; peakSeconds?: number }, focus?: { center?: number; start?: number; end?: number }, count = FRAMES_PER_CHECK, minGap = MIN_FRAME_GAP): number[] {
  const first = window.startSeconds + 0.05;
  const last = window.startSeconds + window.durationSeconds - 0.05;
  const clamp = (value: number) => Math.round(Math.min(last, Math.max(first, value)) * 1000) / 1000;
  const middle = window.startSeconds + window.durationSeconds / 2;
  const center = focus?.center ?? (focus?.start !== undefined && focus?.end !== undefined ? (focus.start + focus.end) / 2 : Number.isFinite(window.peakSeconds) ? (window.peakSeconds as number) : middle);
  const picked: number[] = [clamp(center)];
  for (const candidate of [center - minGap, center + minGap, center - 2 * minGap, center + 2 * minGap, first, last, middle]) {
    if (picked.length >= count) break;
    const seconds = clamp(candidate);
    if (picked.every((p) => Math.abs(p - seconds) >= minGap - 1e-9)) picked.push(seconds);
  }
  return picked.sort((a, b) => a - b);
}

export type FrameAnswer = { seconds: number; answer: string | null };

export type Verdict = {
  // what most frames agree on, or "unknown" (a tie, "unclear" only, or nothing usable)
  kind: OptionKind | "unknown";
  // never above "likely": one usable frame is "possible", two independent agreeing frames are "likely"
  level: "possible" | "likely" | "unknown";
  votes: number;
  usedFrames: number;
};

// What the answers of several frames amount to. "unclear" and unusable replies say nothing; a tie, or one vote against
// another, settles nothing; frames closer than the gap show the same moment and count once.
export function aggregateAnswers(question: Pick<VerificationQuestion, "options">, frames: FrameAnswer[], minGap = MIN_FRAME_GAP): Verdict {
  const usable = frames.filter((f): f is { seconds: number; answer: string } => f.answer !== null && f.answer !== "unclear").sort((a, b) => a.seconds - b.seconds);
  const unknown: Verdict = { kind: "unknown", level: "unknown", votes: 0, usedFrames: usable.length };
  if (usable.length === 0) return unknown;
  const counts = new Map<string, number>();
  for (const answer of new Set(usable.map((f) => f.answer))) {
    let last = -Infinity;
    let votes = 0;
    for (const frame of usable) {
      if (frame.answer !== answer) continue;
      if (frame.seconds - last >= minGap - 1e-9) {
        votes++;
        last = frame.seconds;
      }
    }
    counts.set(answer, votes);
  }
  const ranked = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const [top, second] = ranked;
  if (second && second[1] === top[1]) return unknown;
  const option = question.options.find((o) => o.id === top[0]);
  if (!option) return unknown;
  return { kind: option.kind, level: top[1] >= 2 ? "likely" : "possible", votes: top[1], usedFrames: usable.length };
}
