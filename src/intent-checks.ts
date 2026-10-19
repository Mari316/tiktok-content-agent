// E3: the cache of Vision answers, and the choice of what is worth checking. Pure functions; no files, no AI.
//
// analysis/intent-checks.json (intent-checks/2) keeps what the Vision model answered to one of the two validated
// questions (contact, held) about a window, frame by frame. The key is the window plus the question, never the script,
// so a later script reuses the answers without any AI call.

import { aggregateAnswers, buildQuestions, questionById, verificationFrames, VERIFICATION_QUESTIONS, type FrameAnswer, type OptionKind, type QuestionKind, type Verdict, type VerificationQuestion } from "./intent-questions.js";
import { momentKey, type MomentRef, type MomentTagsFile } from "./moment-tags.js";
import type { IntentRank } from "./intent-matching.js";
import type { VisualIntent } from "./visual-intents.js";

export const INTENT_CHECKS_FORMAT = "intent-checks/2";
// Version of how questions are asked (wording, frames, parsing). A change makes older answers void.
export const CHECK_PROMPT_VERSION = 2;
// Seconds the model needs for the first question about a new image (measured: about 13 s); further questions about the
// same image are about a second.
export const SECONDS_PER_NEW_IMAGE = 13;
export const SECONDS_PER_FOLLOW_UP = 1;

export type CropMode = "off" | "wide" | "tight";

export type CheckEntry = {
  key: string;
  windowKey: string;
  momentId?: number;
  questionId: string;
  questionKind: QuestionKind;
  frames: FrameAnswer[];
};

export type IntentChecksFile = {
  format: typeof INTENT_CHECKS_FORMAT;
  model: string;
  promptVersion: number;
  // whether the frames were cropped around the action before they were shown to the model (answers differ)
  crop: CropMode;
  // fingerprint of every source video at the time it was checked (a changed file voids its answers)
  sources: Record<string, string>;
  entries: Record<string, CheckEntry>;
};

export const entryKey = (windowKey: string, questionId: string) => `${windowKey}#${questionId}`;

export function emptyChecks(model: string, crop: CropMode = "off", promptVersion = CHECK_PROMPT_VERSION): IntentChecksFile {
  return { format: INTENT_CHECKS_FORMAT, model, promptVersion, crop, sources: {}, entries: {} };
}

const byKey = (a: CheckEntry, b: CheckEntry) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

// The same content always gives the same bytes: entries sorted by key, frames by time.
export function normalizeChecks(file: IntentChecksFile): IntentChecksFile {
  const entries = Object.values(file.entries)
    .map((entry) => ({ ...entry, frames: [...entry.frames].sort((a, b) => a.seconds - b.seconds) }))
    .sort(byKey);
  return { ...file, sources: Object.fromEntries(Object.entries(file.sources).sort(([a], [b]) => (a < b ? -1 : 1))), entries: Object.fromEntries(entries.map((e) => [e.key, e])) };
}

export type ParsedChecks = { status: "ok"; file: IntentChecksFile; problems: string[] } | { status: "invalid"; reason: string };

// Tolerant reader: bad entries are dropped and listed.
export function parseChecksFile(raw: unknown): ParsedChecks {
  if (!raw || typeof raw !== "object") return { status: "invalid", reason: "not an object" };
  const data = raw as Partial<IntentChecksFile> & { entries?: Record<string, unknown> };
  if (data.format !== INTENT_CHECKS_FORMAT) return { status: "invalid", reason: `format is not ${INTENT_CHECKS_FORMAT}` };
  if (typeof data.model !== "string" || !Number.isInteger(data.promptVersion)) return { status: "invalid", reason: "model or promptVersion is missing" };
  const crop: CropMode = data.crop === "wide" || data.crop === "tight" ? data.crop : "off";
  const problems: string[] = [];
  const entries: Record<string, CheckEntry> = {};
  for (const [name, value] of Object.entries(data.entries && typeof data.entries === "object" ? data.entries : {})) {
    const entry = value as Partial<CheckEntry> | null;
    if (!entry || typeof entry.windowKey !== "string" || typeof entry.questionId !== "string" || (entry.questionKind !== "contact" && entry.questionKind !== "held") || !Array.isArray(entry.frames)) {
      problems.push(`entry ${name} dropped: incomplete`);
      continue;
    }
    const frames: FrameAnswer[] = [];
    for (const frame of entry.frames) {
      if (!frame || !Number.isFinite((frame as FrameAnswer).seconds)) {
        problems.push(`entry ${name}: a frame without a time was dropped`);
        continue;
      }
      const answer = (frame as FrameAnswer).answer;
      frames.push({ seconds: (frame as FrameAnswer).seconds, answer: typeof answer === "string" ? answer : null });
    }
    const key = entryKey(entry.windowKey, entry.questionId);
    if (key !== name) problems.push(`entry ${name} re-keyed as ${key}`);
    entries[key] = { key, windowKey: entry.windowKey, ...(Number.isInteger(entry.momentId) ? { momentId: entry.momentId } : {}), questionId: entry.questionId, questionKind: entry.questionKind, frames };
  }
  const sources = data.sources && typeof data.sources === "object" ? (Object.fromEntries(Object.entries(data.sources).filter(([, v]) => typeof v === "string")) as Record<string, string>) : {};
  return { status: "ok", file: normalizeChecks({ format: INTENT_CHECKS_FORMAT, model: data.model, promptVersion: data.promptVersion as number, crop, sources, entries }), problems };
}

export const isStaleChecks = (file: IntentChecksFile, model: string, crop: CropMode = "off", promptVersion = CHECK_PROMPT_VERSION) =>
  file.model !== model || file.promptVersion !== promptVersion || file.crop !== crop;

// Adds or extends one entry without touching the others (a new frame joins the frames already answered).
export function addAnswer(file: IntentChecksFile, window: { key: string; id?: number }, question: Pick<VerificationQuestion, "id" | "kind">, frame: FrameAnswer): IntentChecksFile {
  const key = entryKey(window.key, question.id);
  const existing = file.entries[key];
  const frames = existing ? [...existing.frames.filter((f) => Math.abs(f.seconds - frame.seconds) >= 1e-6), frame] : [frame];
  const entry: CheckEntry = { key, windowKey: window.key, ...(window.id !== undefined ? { momentId: window.id } : {}), questionId: question.id, questionKind: question.kind, frames };
  return normalizeChecks({ ...file, entries: { ...file.entries, [key]: entry } });
}

// Source files that changed since they were checked lose their answers.
export function dropChangedSources(file: IntentChecksFile, current: Record<string, string>): { file: IntentChecksFile; dropped: string[] } {
  const changed = Object.keys(file.sources).filter((source) => current[source] !== undefined && current[source] !== file.sources[source]);
  if (changed.length === 0) return { file, dropped: [] };
  const entries = Object.fromEntries(Object.entries(file.entries).filter(([, e]) => !changed.some((source) => e.windowKey.startsWith(`${source}|`))));
  return { file: normalizeChecks({ ...file, sources: Object.fromEntries(Object.entries(file.sources).filter(([s]) => !changed.includes(s))), entries }), dropped: changed };
}

// What the cached answers of one entry amount to (never above "likely").
export function verdictOf(entry: CheckEntry | undefined): Verdict | undefined {
  const question = entry ? questionById(entry.questionId) : undefined;
  return entry && question ? aggregateAnswers(question, entry.frames) : undefined;
}

// What the cache says about a window: one verdict per question.
export type WindowChecks = Partial<Record<QuestionKind, Verdict>>;
export function windowChecks(file: IntentChecksFile | undefined, windowKey: string): WindowChecks {
  const out: WindowChecks = {};
  if (!file) return out;
  for (const question of VERIFICATION_QUESTIONS) {
    const verdict = verdictOf(file.entries[entryKey(windowKey, question.id)]);
    if (verdict && verdict.level !== "unknown") out[question.kind] = verdict;
  }
  return out;
}

// --- What is worth checking -------------------------------------------------------------------------

export type Need = { reason: string };

// An intent needs a check when it is about holding, showing, picking up or unboxing, and nothing better than a weak
// match backs it yet.
export function needsVerification(intent: VisualIntent, ranks: IntentRank[]): Need | undefined {
  if (buildQuestions(intent).length === 0) return undefined;
  const best = ranks[0];
  if (!best || best.score <= 0) return { reason: "no evidence yet" };
  if (best.level === "verified") return undefined;
  if (best.source === "verification" && best.level === "likely") return undefined;
  if (best.level === "possible" || best.level === "likely") return { reason: `only a ${best.level} match (${best.source})` };
  const second = ranks[1];
  if (second && second.score > 0 && best.score - second.score < 0.05 && second.key !== best.key) return { reason: "the best windows are tied" };
  return undefined;
}

export type VerificationRequest = {
  question: VerificationQuestion;
  windowKey: string;
  momentId: number;
  sourceVideo: string;
  frames: number[];
  // how many of the planned frames already have a usable answer in the cache
  cachedFrames: number;
  intents: Array<{ sentenceIndex: number; intentIndex: number; intent: VisualIntent; wanted: OptionKind[]; reason: string }>;
};

export type SelectionInput = {
  intents: Array<{ sentenceIndex: number; intents: VisualIntent[] }>;
  // Windows ranked best first for each intent: indexed [sentence][intent]
  ranks: IntentRank[][][];
  moments: MomentRef[];
  tags?: MomentTagsFile;
  checks?: IntentChecksFile;
  top?: number;
};

// Candidate windows for an intent: the best by score, and, when there is little evidence, windows where the Vision panel
// already saw a person using the product. Nothing else is looked at.
export function selectVerifications(input: SelectionInput): VerificationRequest[] {
  const top = Math.max(1, input.top ?? 3);
  const byWindow = new Map(input.moments.map((m) => [momentKey(m), m]));
  const requests = new Map<string, VerificationRequest>();
  input.intents.forEach((sentence, s) =>
    sentence.intents.forEach((intent, k) => {
      const questions = buildQuestions(intent);
      if (questions.length === 0) return;
      const ranks = input.ranks[s]?.[k] ?? [];
      const need = needsVerification(intent, ranks);
      if (!need) return;
      const chosen: Array<{ key: string; focus?: { start: number; end: number } }> = ranks
        .filter((r) => r.score > 0)
        .slice(0, top)
        .map((r) => ({ key: r.key, ...(r.startSeconds !== undefined ? { focus: { start: r.startSeconds, end: r.endSeconds as number } } : {}) }));
      for (const moment of input.moments) {
        if (chosen.length >= top) break;
        const key = momentKey(moment);
        if (chosen.some((c) => c.key === key)) continue;
        if (input.tags?.tags[key]?.frames.some((f) => f.answers.product_in_use === true)) chosen.push({ key });
      }
      for (const candidate of chosen) {
        const window = byWindow.get(candidate.key);
        if (!window) continue;
        const frames = verificationFrames(window, candidate.focus);
        for (const asked of questions) {
          const id = entryKey(candidate.key, asked.question.id);
          const mine = { sentenceIndex: sentence.sentenceIndex, intentIndex: k, intent, wanted: asked.wanted, reason: need.reason };
          const existing = requests.get(id);
          if (existing) {
            existing.intents.push(mine);
            continue;
          }
          const cached = input.checks?.entries[id];
          const cachedFrames = cached ? frames.filter((t) => cached.frames.some((f) => Math.abs(f.seconds - t) < 0.05 && f.answer !== null)).length : 0;
          requests.set(id, { question: asked.question, windowKey: candidate.key, momentId: window.id, sourceVideo: window.sourceVideo, frames, cachedFrames, intents: [mine] });
        }
      }
    })
  );
  return [...requests.values()];
}

export type PlanSummary = { requests: number; intents: number; frames: number; cachedFrames: number; callsNeeded: number; estimatedSeconds: number };

export function summarizePlan(requests: VerificationRequest[]): PlanSummary {
  const frames = requests.reduce((sum, r) => sum + r.frames.length, 0);
  const cachedFrames = requests.reduce((sum, r) => sum + r.cachedFrames, 0);
  // the first question about an image costs a full encoding, further questions about the same image almost nothing
  const seen = new Set<string>();
  let seconds = 0;
  for (const request of requests) {
    request.frames.forEach((t, i) => {
      if (i < request.cachedFrames) return; // (the cached frames are the first ones counted; exact frames matter little here)
      const image = `${request.windowKey}@${t}`;
      seconds += seen.has(image) ? SECONDS_PER_FOLLOW_UP : SECONDS_PER_NEW_IMAGE;
      seen.add(image);
    });
  }
  const intents = new Set(requests.flatMap((r) => r.intents.map((i) => `${i.sentenceIndex}.${i.intentIndex}`))).size;
  return { requests: requests.length, intents, frames, cachedFrames, callsNeeded: frames - cachedFrames, estimatedSeconds: seconds };
}

export function describeVerificationPlan(requests: VerificationRequest[], mode: "plan" | "run" = "plan"): string {
  const summary = summarizePlan(requests);
  const lines = [
    `Verification plan: ${summary.requests} window check(s) for ${summary.intents} intent(s); ` +
      `${summary.callsNeeded} Vision call(s) needed (${summary.cachedFrames} of ${summary.frames} frames already cached), about ${Math.ceil(summary.estimatedSeconds / 60)} min.`,
    mode === "plan" ? "Nothing is asked of the model: this is the plan only (add --run to ask)." : "These are the checks that will be asked.",
    "Only two generic checks exist: is a hand touching the product, and is it holding the product or its box. Questions about small parts are never asked.",
  ];
  for (const question of VERIFICATION_QUESTIONS) {
    const mine = requests.filter((r) => r.question.id === question.id);
    if (mine.length === 0) continue;
    lines.push("", `Question: ${question.text}`, ...question.options.map((o) => `    ${o.id}. ${o.text}`));
    for (const request of mine) {
      lines.push(`  window #${request.momentId} ${request.sourceVideo.split("/").pop()}: frames at ${request.frames.map((t) => `${t.toFixed(2)} s`).join(", ")}${request.cachedFrames ? ` (${request.cachedFrames} cached)` : ""}`);
      for (const item of request.intents) lines.push(`      for sentence ${item.sentenceIndex + 1} "${item.intent.clause}": hopes for ${item.wanted.join(" / ")}; why: ${item.reason}`);
    }
  }
  return lines.join("\n");
}
