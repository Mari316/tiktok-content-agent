// Exact sentence timings of a generated voice. Pure functions: no files, no AI.
//
// generate-voice.py voices the narration one sentence at a time and joins the pieces with a short
// silence, so it knows exactly where every sentence starts and ends. Those times are stored in
// script.json (`voiceTimings`) for the edit planner. A sentence is cut after . ! or ? followed by
// white space; the same rule is used in Python (src/generate-voice.py) and tested to agree.

export const VOICE_TIMINGS_FORMAT = "voice-timings/1";

export type VoiceSentenceTiming = {
  index: number;
  text: string;
  // Number of words in the sentence; sentence boundaries may differ from the planner's, words never do.
  words: number;
  startSeconds: number;
  endSeconds: number;
};

export type VoiceTimings = {
  format: typeof VOICE_TIMINGS_FORMAT;
  voiceId: string;
  speed: number;
  sentenceGapSeconds: number;
  sampleRate: number;
  totalSeconds: number;
  sentences: VoiceSentenceTiming[];
  // Present when the voice was trimmed and crossfaded (see generate-voice.py): what was applied and measured.
  processing?: {
    edgeSilenceMs: number;
    crossfadeMs: number;
    thresholdPcm: number;
    seamCrossfadeMs: number[];
    seamSilenceMs: number[];
    scaledToAvoidClipping: boolean;
    note: string;
  };
};

export function splitVoiceSentences(text: string): string[] {
  return text
    .trim()
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

export function countWords(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

const wordList = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];

// Reads timings written by generate-voice.py. Returns undefined unless they are complete, in time
// order, inside the audio, and cover exactly the words of `narration`.
export function timingsForNarration(raw: unknown, narration: string): VoiceTimings | undefined {
  const data = raw as Partial<VoiceTimings> | null;
  if (!data || data.format !== VOICE_TIMINGS_FORMAT || !Array.isArray(data.sentences) || data.sentences.length === 0) return undefined;
  if (typeof data.voiceId !== "string" || !Number.isFinite(data.speed) || !Number.isFinite(data.sentenceGapSeconds)) return undefined;
  if (!Number.isFinite(data.sampleRate) || !Number.isFinite(data.totalSeconds) || (data.totalSeconds as number) <= 0) return undefined;
  let previousEnd = 0;
  const words: string[] = [];
  for (const [position, sentence] of data.sentences.entries()) {
    if (
      sentence.index !== position ||
      typeof sentence.text !== "string" ||
      !Number.isFinite(sentence.startSeconds) ||
      !Number.isFinite(sentence.endSeconds) ||
      sentence.startSeconds < previousEnd - 1e-6 ||
      sentence.endSeconds <= sentence.startSeconds ||
      sentence.words !== countWords(sentence.text)
    ) {
      return undefined;
    }
    previousEnd = sentence.endSeconds;
    words.push(...wordList(sentence.text));
  }
  if (previousEnd > (data.totalSeconds as number) + 1e-3) return undefined;
  if (words.join(" ") !== wordList(narration).join(" ")) return undefined;
  return data as VoiceTimings;
}

export type SentenceSpan = { start: number; end: number };

// Where each of the planner's sentences is spoken, from the exact voice timings. The planner and the
// voice may cut sentences differently, but the words are the same, so every word is placed inside
// its voiced sentence (evenly) and a planner sentence runs from its first word to its last. Gaps
// between voiced sentences are split in the middle, so the spans touch and cover 0 .. totalSeconds.
export function mapTimingsToSentences(timings: VoiceTimings, sentences: string[]): SentenceSpan[] | undefined {
  const counts = sentences.map(countWords);
  const total = counts.reduce((sum, n) => sum + n, 0);
  if (sentences.length === 0 || total !== timings.sentences.reduce((sum, s) => sum + s.words, 0)) return undefined;
  const wordStart: number[] = [];
  const wordEnd: number[] = [];
  for (const sentence of timings.sentences) {
    for (let k = 0; k < sentence.words; k++) {
      wordStart.push(sentence.startSeconds + ((sentence.endSeconds - sentence.startSeconds) * k) / sentence.words);
      wordEnd.push(sentence.startSeconds + ((sentence.endSeconds - sentence.startSeconds) * (k + 1)) / sentence.words);
    }
  }
  const spans: SentenceSpan[] = [];
  let first = 0;
  for (const n of counts) {
    if (n === 0) return undefined;
    spans.push({ start: wordStart[first], end: wordEnd[first + n - 1] });
    first += n;
  }
  for (let i = 0; i < spans.length - 1; i++) {
    const boundary = (spans[i].end + spans[i + 1].start) / 2;
    spans[i].end = boundary;
    spans[i + 1].start = boundary;
  }
  spans[0].start = 0;
  spans[spans.length - 1].end = timings.totalSeconds;
  return spans;
}
