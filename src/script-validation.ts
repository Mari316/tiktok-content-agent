export const WORDS_PER_MINUTE_MIN = 154;
export const WORDS_PER_MINUTE_MAX = 173;

export type WordRange = {
  min: number;
  max: number;
  midpoint: number;
};

export type ModelScript = {
  coverTitle: string;
  description: string;
  hashtags: string[];
  hook: string;
  body: string;
  cta: string;
  fullNarration: string;
};

export type ValidationSuccess = {
  ok: true;
  script: ModelScript;
  wordCount: number;
};

export type ValidationFailure = {
  ok: false;
  issues: string[];
};

export type ValidationResult = ValidationSuccess | ValidationFailure;

const REQUIRED_STRING_FIELDS = [
  "coverTitle",
  "description",
  "hook",
  "body",
  "cta",
] as const;

export function buildFullNarration(hook: string, body: string, cta: string): string {
  return [hook, body, cta]
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join(" ");
}

export function wordRange(durationSeconds: number): WordRange {
  const min = Math.round((WORDS_PER_MINUTE_MIN / 60) * durationSeconds);
  const max = Math.round((WORDS_PER_MINUTE_MAX / 60) * durationSeconds);
  const midpoint = Math.round(
    ((WORDS_PER_MINUTE_MIN + WORDS_PER_MINUTE_MAX) / 2 / 60) * durationSeconds,
  );
  return { min, max, midpoint };
}

export function countWords(text: string): number {
  return spokenWords(text).length;
}

export function spokenWords(text: string): string[] {
  const words = text.trim().match(/\b[\p{L}\p{N}'’-]+\b/gu);
  return (words ?? []).map((word) => word.toLowerCase());
}

export function spokenFingerprint(text: string): string {
  return spokenWords(text).join(" ");
}

export function spokenTextMatches(left: string, right: string): boolean {
  return spokenFingerprint(left) === spokenFingerprint(right);
}

function asTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function validateHashtags(value: unknown): {
  hashtags?: string[];
  issues: string[];
} {
  if (!Array.isArray(value)) {
    return { issues: ["hashtags must be an array of exactly 5 tags."] };
  }
  if (value.length !== 5) {
    return {
      issues: [`hashtags must contain exactly 5 tags, got ${value.length}.`],
    };
  }
  const issues: string[] = [];
  const hashtags = value.map((tag, index) => {
    if (typeof tag !== "string" || tag.trim().length === 0) {
      issues.push(`hashtag ${index + 1} is missing or empty.`);
      return "";
    }
    const trimmed = tag.trim();
    return trimmed.startsWith("#") ? trimmed : `#${trimmed}`;
  });
  if (issues.length > 0) {
    return { issues };
  }
  return { hashtags, issues: [] };
}

export function parseAndValidateScript(
  raw: unknown,
  range: WordRange,
): ValidationResult {
  const issues: string[] = [];
  if (!raw || typeof raw !== "object") {
    return { ok: false, issues: ["Model JSON must be an object."] };
  }
  const record = raw as Record<string, unknown>;
  const strings: Partial<Record<(typeof REQUIRED_STRING_FIELDS)[number], string>> =
    {};

  for (const field of REQUIRED_STRING_FIELDS) {
    const value = asTrimmedString(record[field]);
    if (!value) {
      issues.push(`Missing required field: ${field}.`);
    } else {
      strings[field] = value;
    }
  }

  const hashtagResult = validateHashtags(record.hashtags);
  issues.push(...hashtagResult.issues);

  const hook = strings.hook;
  const body = strings.body;
  const cta = strings.cta;
  const fullNarration =
    hook && body && cta ? buildFullNarration(hook, body, cta) : undefined;

  if (fullNarration) {
    const wordCount = countWords(fullNarration);
    if (wordCount < range.min) {
      issues.push(
        `Narration is too short: ${wordCount} words. Required range is ${range.min}–${range.max} words.`,
      );
    } else if (wordCount > range.max) {
      issues.push(
        `Narration is too long: ${wordCount} words. Required range is ${range.min}–${range.max} words.`,
      );
    }
  }

  if (
    issues.length > 0 ||
    !hook ||
    !body ||
    !cta ||
    !fullNarration ||
    !strings.coverTitle ||
    !strings.description ||
    !hashtagResult.hashtags
  ) {
    return { ok: false, issues };
  }

  return {
    ok: true,
    wordCount: countWords(fullNarration),
    script: {
      coverTitle: strings.coverTitle,
      description: strings.description,
      hashtags: hashtagResult.hashtags,
      hook,
      body,
      cta,
      fullNarration,
    },
  };
}

export function wordAdjustmentFromMidpoint(
  wordCount: number,
  midpoint: number,
): { add: number; remove: number } {
  const delta = midpoint - wordCount;
  if (delta > 0) {
    return { add: delta, remove: 0 };
  }
  if (delta < 0) {
    return { add: 0, remove: -delta };
  }
  return { add: 0, remove: 0 };
}

function previousNarrationWordCount(previousJson: unknown): number | undefined {
  if (!previousJson || typeof previousJson !== "object") {
    return undefined;
  }
  const record = previousJson as Record<string, unknown>;
  const hook = asTrimmedString(record.hook);
  const body = asTrimmedString(record.body);
  const cta = asTrimmedString(record.cta);
  if (!hook || !body || !cta) {
    return undefined;
  }
  return countWords(buildFullNarration(hook, body, cta));
}

function previousScriptForRetry(previousJson: unknown): unknown {
  if (!previousJson || typeof previousJson !== "object") {
    return previousJson;
  }
  const record = previousJson as Record<string, unknown>;
  const hook = asTrimmedString(record.hook);
  const body = asTrimmedString(record.body);
  const cta = asTrimmedString(record.cta);
  return {
    coverTitle: record.coverTitle,
    description: record.description,
    hashtags: record.hashtags,
    hook: record.hook,
    body: record.body,
    cta: record.cta,
    assembledNarration:
      hook && body && cta ? buildFullNarration(hook, body, cta) : undefined,
  };
}

export function revisionInstructions(
  issues: string[],
  previousJson: unknown,
  range: WordRange,
): string {
  const wordCount = previousNarrationWordCount(previousJson);

  const adjustment =
    wordCount === undefined
      ? undefined
      : wordAdjustmentFromMidpoint(wordCount, range.midpoint);

  let lengthInstruction =
    "Previous hook + body + cta word count could not be measured.";
  if (wordCount !== undefined && adjustment) {
    if (adjustment.add > 0) {
      lengthInstruction = [
        `Previous hook + body + cta assembled to ${wordCount} words.`,
        `The assembled narration must land in ${range.min}–${range.max} words.`,
        `Add exactly ${adjustment.add} words across hook, body, and cta so the assembled narration has ${range.midpoint} words.`,
        "Use only provided product facts. Do not invent features, prices, discounts, coupons, or availability.",
      ].join(" ");
    } else if (adjustment.remove > 0) {
      lengthInstruction = [
        `Previous hook + body + cta assembled to ${wordCount} words.`,
        `The assembled narration must land in ${range.min}–${range.max} words.`,
        `Remove exactly ${adjustment.remove} words from hook, body, and cta so the assembled narration has ${range.midpoint} words.`,
        "Do not invent features, prices, discounts, coupons, or availability.",
      ].join(" ");
    } else {
      lengthInstruction = [
        `Previous hook + body + cta assembled to ${wordCount} words.`,
        `Keep the assembled narration at exactly ${range.midpoint} words.`,
        `The allowed range remains ${range.min}–${range.max} words.`,
      ].join(" ");
    }
  }

  return [
    "REVISION REQUIRED. The previous JSON failed validation. Fix every issue below.",
    `Target exactly ${range.midpoint} spoken words in hook + body + cta combined (allowed range ${range.min}–${range.max}).`,
    "Do not generate fullNarration. It is assembled automatically.",
    lengthInstruction,
    "Issues:",
    ...issues.map((issue) => `- ${issue}`),
    "Keep the same product facts only. Do not invent features, prices, discounts, coupons, or availability.",
    "Previous script:",
    JSON.stringify(previousScriptForRetry(previousJson)),
  ]
    .filter((line) => line.length > 0)
    .join("\n");
}

export const MIN_VOICE_DURATION_SECONDS = 23;
export const MAX_VOICE_DURATION_SECONDS = 26;
export const TARGET_VOICE_DURATION_SECONDS = 25;

export function voiceDurationRevisionInstructions(
  narration: string,
  actualDurationSeconds: number
): string {
  const currentWords = countWords(narration);

  if (
    actualDurationSeconds >= MIN_VOICE_DURATION_SECONDS &&
    actualDurationSeconds <= MAX_VOICE_DURATION_SECONDS
  ) {
    return "";
  }

  const estimatedWords = Math.round(
    currentWords *
      (TARGET_VOICE_DURATION_SECONDS / actualDurationSeconds)
  );

  const difference = estimatedWords - currentWords;

  return [
    "Revise the existing TikTok Shop script.",
    `The previous narration contained ${currentWords} words.`,
    `Kokoro generated ${actualDurationSeconds.toFixed(1)} seconds of audio.`,
    `The required audio duration is ${MIN_VOICE_DURATION_SECONDS}–${MAX_VOICE_DURATION_SECONDS} seconds.`,
    `Aim for approximately ${estimatedWords} spoken words.`,
    difference > 0
      ? `Expand the narration by approximately ${difference} words.`
      : `Shorten the narration by approximately ${Math.abs(difference)} words.`,
    "Keep a natural, conversational TikTok Shop style.",
    "Preserve the hook, body, and CTA structure.",
    "Use only verified product information.",
    "Do not invent product features, prices, discounts, or availability.",
    "Do not change the voice speed.",
    "Return the revised script in the original JSON structure."
  ].join("\n");
}

// Share of the text's word n-grams that also occur in the source (0-1).
// Used only to warn when a rewrite is too close to the original.
export function ngramOverlap(text: string, source: string, n = 3): number {
  const grams = (value: string): Set<string> => {
    const words = spokenWords(value);
    const result = new Set<string>();
    for (let i = 0; i + n <= words.length; i++) result.add(words.slice(i, i + n).join(" "));
    return result;
  };
  const own = grams(text);
  if (own.size === 0) return 0;
  const other = grams(source);
  let common = 0;
  for (const gram of own) if (other.has(gram)) common++;
  return common / own.size;
}

// True when the text contains an ellipsis (three or more dots, or the single character).
export function hasEllipsis(text: string): boolean {
  return /\.{3,}|\u2026/.test(text);
}

// --- Product-name check (warning only, no model call) -----------------------
const NAME_STOPWORDS = new Set([
  "the", "a", "an", "of", "for", "and", "with", "by", "in", "to", "de", "du", "la", "le", "des", "el", "von",
]);
// Marketing words that say nothing about which product it is.
const GENERIC_NAME_WORDS = new Set([
  "premium", "professional", "original", "natural", "organic", "portable", "electric", "automatic",
  "wireless", "stainless", "classic", "deluxe", "ultimate", "advanced", "essential", "signature",
  "collection", "edition", "series", "pack", "set", "kit",
]);
// A single word counts as a name only if it is long enough to be a brand or a clear product type.
const DISTINCTIVE_WORD_LENGTH = 7;

function nameTokens(text: string): string[] {
  return (
    text
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .match(/[a-z0-9]+/g) ?? []
  ).filter((word) => !NAME_STOPWORDS.has(word));
}

// Does the narration name the product (brand, product type or a two-word piece of the name)?
// A single short word such as "iced" in "Iced Tea Maker" is not enough on its own.
export function mentionsProduct(narration: string, productName: string): boolean {
  const name = nameTokens(productName);
  if (name.length === 0) return true;
  const spoken = nameTokens(narration);

  for (let i = 0; i + 1 < name.length; i++) {
    const pair = [name[i], name[i + 1]];
    if (pair.every((word) => GENERIC_NAME_WORDS.has(word))) continue;
    for (let j = 0; j + 1 < spoken.length; j++) {
      if (spoken[j] === pair[0] && spoken[j + 1] === pair[1]) return true;
    }
  }
  return name.some(
    (word) => word.length >= DISTINCTIVE_WORD_LENGTH && !GENERIC_NAME_WORDS.has(word) && spoken.includes(word),
  );
}

// --- Unsupported comparisons, absolutes and superlatives (warning only) -----
// Ordinary emotional or selling language is allowed; only claims that the product
// facts cannot support are reported. The result is a log warning, never a rejection.
const PRAISE_PATTERNS: Array<[string, RegExp]> = [
  ["unique", /\bunique\b/],
  ["best", /\bbest\b/],
  ["perfect", /\bperfect(?:ly)?\b/],
  ["ultimate", /\bultimate\b/],
  ["flawless", /\bflawless(?:ly)?\b/],
  ["unmatched", /\bun(?:matched|rivaled|rivalled)\b/],
  ["guaranteed", /\bguarantee[sd]?\b/],
  ["100%", /\b100\s?%/],
  ["unlike other products", /\bunlike (?:typical|other|most|any|regular|ordinary)\b/],
  ["better than", /\bbetter than\b/],
  ["the only", /\bthe only\b/],
  ["#1", /#1\b/],
];

export function findUnsupportedPraise(narration: string, factsText: string): string[] {
  const spoken = narration.toLowerCase();
  const facts = factsText.toLowerCase();
  return PRAISE_PATTERNS.filter(([, pattern]) => pattern.test(spoken) && !pattern.test(facts)).map(([label]) => label);
}
