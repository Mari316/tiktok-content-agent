import { access, constants, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { loadConfig, resolveProjectPath } from "./config.js";
import {
  WORDS_PER_MINUTE_MAX, WORDS_PER_MINUTE_MIN,
  parseAndValidateScript, revisionInstructions, wordRange,
  voiceDurationRevisionInstructions,
  MIN_VOICE_DURATION_SECONDS, MAX_VOICE_DURATION_SECONDS,
  type ModelScript, type WordRange
} from "./script-validation.js";

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const DEFAULT_MODEL = "qwen2.5:7b";
const DEFAULT_OLLAMA_ORIGIN = "http://127.0.0.1:11434";
const MIN_DURATION_SECONDS = 15;
const MAX_DURATION_SECONDS = 35;
const MAX_GENERATION_ATTEMPTS = 6;

// A 7B model cannot count words precisely, so the validator window must be wide.
// Kokoro WAV duration is the real timing authority and recalibrates every round.
const WORD_COUNT_TOLERANCE = 8;
// If every strict attempt fails, accept the best claim-safe candidate whose word
// count is within this distance of the target and let the WAV measurement decide.
const FALLBACK_WORD_TOLERANCE = 14;

// Measured at Kokoro speed 0.9: ~69 words ~ 26.4s (about 2.6 words/second).
// For a 23-26s window the midpoint (24.5s) is ~64 words.
const INITIAL_WORD_TARGET = 64;

const MAX_VOICE_ATTEMPTS = 5;
const MAX_CLAIM_FAILURES = 3;
const OLLAMA_TIMEOUT_MS = 180_000;
const OLLAMA_NUM_CTX = 8192;
const OLLAMA_TEMPERATURE = 0.6;
const OLLAMA_NUM_PREDICT = 700;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
type CliOptions = { product: string; features: string[]; duration: number; output?: string };

type ScriptFile = {
  productName: string;
  features: string[];
  targetDurationSeconds: number;
  speakingPaceWpm: { min: number; max: number };
  targetWordCount: WordRange;
  wordCount: number;
  attempts: number;
  model: string;
  createdAt: string;
  coverTitle: string;
  description: string;
  hashtags: string[];
  script: {
    hook: string;
    body: string;
    cta: string;
    fullNarration: string;
    ttsNarration?: string;
  };
  actualVoiceDurationSeconds?: number;
};

type GeneratedScript = { script: ModelScript; wordCount: number; attempts: number };

// ---------------------------------------------------------------------------
// CLI helpers
// ---------------------------------------------------------------------------
function printUsage(): never {
  console.error(
    "Usage:\nAutomatic: PRODUCT_ID=moroccanoil npm run script\n" +
    "Manual: npm run script -- --product <name> --features <list> --duration <15-35> [--output <file.json>]"
  );
  process.exit(1);
}

function parseArgs(argv: string[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) throw new Error(`Unexpected argument: ${arg}`);
    const key = arg.slice(2), value = argv[i + 1];
    if (!key || !value || value.startsWith("--")) throw new Error(`Missing value for --${key}`);
    result[key] = value;
    i++;
  }
  return result;
}

function parseFeatures(raw: string): string[] {
  const features = raw.split(",").map(x => x.trim()).filter(Boolean);
  if (!features.length) throw new Error("Provide at least one product feature.");
  return features;
}

function parseDuration(raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < MIN_DURATION_SECONDS || value > MAX_DURATION_SECONDS)
    throw new Error(`Duration must be a whole number between ${MIN_DURATION_SECONDS} and ${MAX_DURATION_SECONDS}.`);
  return value;
}

function parseCli(argv: string[]): CliOptions {
  const flags = parseArgs(argv);
  for (const key of Object.keys(flags))
    if (!["product", "features", "duration", "output"].includes(key)) throw new Error(`Unknown flag --${key}`);
  if (!flags.product?.trim() || !flags.features || !flags.duration) printUsage();
  return {
    product: flags.product.trim(),
    features: parseFeatures(flags.features),
    duration: parseDuration(flags.duration),
    output: flags.output?.trim()
  };
}

function slugify(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "product";
}

function defaultOutputPath(product: string): string {
  return path.resolve("scripts", `${slugify(product)}-script.json`);
}

async function fileExists(filePath: string): Promise<boolean> {
  try { await access(filePath, constants.F_OK); return true; } catch { return false; }
}

// ---------------------------------------------------------------------------
// Ollama
// ---------------------------------------------------------------------------
// Priority: environment variable > project.config.json (models.*) > built-in default.
let configuredOllama: { model?: string; origin?: string } | undefined;

function configOllama(): { model?: string; origin?: string } {
  if (!configuredOllama) {
    try {
      const { models } = loadConfig();
      configuredOllama = { model: models?.text?.trim(), origin: models?.ollamaUrl?.trim() };
    } catch {
      // Manual mode must keep working without a readable config.
      configuredOllama = {};
    }
  }
  return configuredOllama;
}

function ollamaOrigin(): string {
  const raw = process.env.OLLAMA_HOST?.trim() || configOllama().origin;
  if (!raw) return DEFAULT_OLLAMA_ORIGIN;
  return (raw.startsWith("http://") || raw.startsWith("https://") ? raw : `http://${raw}`).replace(/\/+$/, "");
}

function ollamaModel(): string {
  return process.env.OLLAMA_MODEL?.trim() || configOllama().model || DEFAULT_MODEL;
}

function systemPrompt(): string {
  return [
    "You write English TikTok Shop video scripts meant to be spoken on camera.",

    "Open with a distinctive hook: a specific observation, a pattern interrupt, or a concrete moment.",
    "Do not use generic advertising openings.",
    "Banned openings and phrases: Are you tired of, Introducing, Looking for the perfect, Don't miss out, Game changer, Must have, Limited time, Amazing deal.",

    "Tone: natural, conversational, energetic, like telling a friend.",
    "Use short, easy-to-speak sentences.",
    "Avoid robotic sales language and repetitive slogans.",

    "FACTUAL ACCURACY RULES:",
    "Use only verified facts explicitly provided for the current product.",
    "Never invent product features, materials, prices, discounts, coupons, stock, shipping, or availability.",
    "Never infer additional product benefits from the product name, category, appearance, or intended use.",
    "Do not turn a product's intended purpose into a guaranteed result.",

    "STRICT MEDICAL CLAIMS BLOCK — applies to every product without exception:",
    "Do not assert, suggest, imply, question, or quote that this product diagnoses, treats, cures, prevents, relieves, or reduces pain, soreness, disease, symptoms, or medical conditions.",
    "No therapeutic outcomes: no claims about spine, hip or joint alignment, posture correction, nerve or back pressure, blood circulation, inflammation, recovery, rehabilitation, mobility restoration, or clinical effectiveness.",
    "No medical-use recommendations such as post-surgery recovery or replacing medical advice. Do not imply a healthcare professional endorses the product.",
    "Never promise better sleep or guaranteed physical improvements. Avoid before/after medical outcomes and personal pain-relief testimonials.",
    "These prohibitions still apply even if a manufacturer, listing, customer review, or style example makes the claim.",
    "Do not launder a medical claim through a question, customer quote, testimonial, hedging words such as 'may' or 'helps', or a hashtag.",
    "Ordinary material, shape, care and intended-use descriptions are allowed when supported by the provided product facts.",
    "Do not invent guarantees, before-and-after outcomes, or personal experiences.",

    "SAFE PRODUCT MARKETING:",
    "Focus on the product's verified characteristics, design, intended use, and practical demonstrations.",
    "Make the product appealing through natural language, not exaggerated claims.",
    "Describe how the product is used without promising what results it will produce.",
    "Use engaging hooks that do not rely on fear, medical problems, or unsupported promises.",

    "These accuracy rules apply to the hook, body, CTA, cover title, and description.",

    "End with a clear, natural TikTok Shop call to action.",
    "Return JSON only, matching the required schema."
  ].join(" ");
}

async function chatWithOllama(userContent: string, instruction: string = systemPrompt()): Promise<unknown> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), OLLAMA_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(`${ollamaOrigin()}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        model: ollamaModel(),
        stream: false,
        format: "json",
        think: false,
        // num_ctx matters: the default context can silently truncate the start of a long
        // prompt (the rules), which makes the model ignore length and claim constraints.
        options: {
          num_ctx: OLLAMA_NUM_CTX,
          temperature: OLLAMA_TEMPERATURE,
          num_predict: OLLAMA_NUM_PREDICT
        },
        messages: [
          { role: "system", content: instruction },
          { role: "user", content: userContent }
        ]
      })
    });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError")
      throw new Error(`Ollama timed out after ${OLLAMA_TIMEOUT_MS / 1000}s.`);
    throw new Error(`Could not reach Ollama at ${ollamaOrigin()}. Start it with: ollama serve`);
  } finally {
    clearTimeout(timeout);
  }

  if (!response.ok) {
    const detail = await response.text();
    if (response.status === 404)
      throw new Error(`Ollama model ${ollamaModel()} was not found. Pull it with: ollama pull ${ollamaModel()}`);
    throw new Error(`Ollama HTTP ${response.status}: ${detail.slice(0, 400) || response.statusText}`);
  }

  const payload = (await response.json()) as { message?: { content?: string }; error?: string };
  if (payload.error) throw new Error(`Ollama error: ${payload.error}`);
  if (!payload.message?.content) throw new Error("Ollama returned an empty message.");
  return extractJsonObject(payload.message.content);
}

function extractJsonObject(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{"), end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) return JSON.parse(trimmed.slice(start, end + 1));
    throw new Error("Ollama did not return JSON.");
  }
}

// ---------------------------------------------------------------------------
// Product facts
// ---------------------------------------------------------------------------
// Product files can distinguish physical facts from manufacturer benefit claims.
// The latter are context, NOT authorization to make medical advertising claims.
function productClaimSources(features: string[]): {
  factualDetails: string[];
  manufacturerBenefits: string[];
} {
  const factualDetails: string[] = [];
  const manufacturerBenefits: string[] = [];
  let section: "facts" | "benefits" = "facts";

  for (const raw of features) {
    const line = raw.trim();
    if (!line) continue;
    if (/^manufacturer[- ]reported benefits(?: requiring careful claim review)?:?$/i.test(line)) {
      section = "benefits";
      continue;
    }
    if (/^(?:verified product specifications|product description|product features|specifications):?$/i.test(line)) {
      section = "facts";
      continue;
    }
    (section === "benefits" ? manufacturerBenefits : factualDetails).push(line);
  }

  return { factualDetails, manufacturerBenefits };
}

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------
function relaxRange(range: WordRange): WordRange {
  return {
    min: Math.max(1, range.midpoint - WORD_COUNT_TOLERANCE),
    max: range.midpoint + WORD_COUNT_TOLERANCE,
    midpoint: range.midpoint
  };
}

// LLMs are much better at following a sentence structure than at counting words.
function lengthPlan(midpoint: number): string[] {
  const hookWords = Math.max(6, Math.round(midpoint * 0.17));
  const ctaWords = Math.max(6, Math.round(midpoint * 0.15));
  const bodyWords = Math.max(20, midpoint - hookWords - ctaWords);
  const bodySentences = Math.max(3, Math.min(5, Math.round(bodyWords / 11)));
  const perBodySentence = Math.round(bodyWords / bodySentences);
  return [
    "LENGTH PLAN (follow this structure, it controls the total length):",
    `- hook: exactly 1 short sentence, about ${hookWords} words.`,
    `- body: exactly ${bodySentences} sentences, about ${perBodySentence} words each (about ${bodyWords} words total).`,
    `- cta: exactly 1 short sentence, about ${ctaWords} words.`,
    `- The whole script must be about ${midpoint} words. Do NOT exceed ${midpoint + WORD_COUNT_TOLERANCE} words.`
  ];
}

function baseUserPrompt(product: string, features: string[], duration: number, range: WordRange): string {
  const { factualDetails } = productClaimSources(features);
  const relaxed = relaxRange(range);
  return [
    `Product name: ${product}`, "",
    "PRODUCT FACTS (for non-medical product descriptions):",
    ...factualDetails.map(x => `- ${x}`), "",
    // Manufacturer-reported benefit claims are deliberately NOT given to the writer.
    "Build a friendly product-demo script using 3-5 DISTINCT real features. Focus on what the viewer sees, materials, shape, setup, care and use.",
    "Safe hook examples of STRUCTURE only: Here is one detail I like about this design; Watch how this works; Here is what makes this different. Never copy these words exactly.",
    "Use a simple shop CTA. Do not invent personal experiences or medical problems.",
    "Never imply relief from pain, illness, symptoms, better sleep, corrected posture/alignment, pressure on nerves, circulation, or recovery, even if the manufacturer states them.",
    "Do not use medical outcomes as hooks or questions.",
    "Never convert an unverified outcome or manufacturer health claim into a promise, question, testimonial, or caption.",
    "",
    `Target audio duration: ${duration} seconds at the configured Kokoro speaking speed.`,
    `Hook + body + CTA combined should contain about ${range.midpoint} spoken words (acceptable: ${relaxed.min}-${relaxed.max}).`,
    ...lengthPlan(range.midpoint),
    "Write hook, then body, then CTA.",
    "Do not generate fullNarration; it is assembled automatically.",
    "Cover title: short and specific.",
    "Description: 1-2 natural caption sentences.",
    "Exactly 5 relevant hashtags.",
    "Use only verified product facts.", "",
    "JSON schema:",
    JSON.stringify({
      coverTitle: "string, max about 8 words",
      description: "string, 1-2 sentences",
      hashtags: ["#one", "#two", "#three", "#four", "#five"],
      hook: "string",
      body: "string",
      cta: "string"
    })
  ].join("\n");
}

// ---------------------------------------------------------------------------
// TTS punctuation pass
// ---------------------------------------------------------------------------
async function prepareTtsNarration(fullNarration: string): Promise<string> {
  const prompt = [
    "Prepare this English TikTok Shop narration for expressive Kokoro text-to-speech.",
    "Keep every original word in exactly the same order.",
    "Do not add, remove, replace, or repeat any words.",
    "Only adjust punctuation and sentence breaks.",
    "Use natural pauses, occasional ellipses, and expressive punctuation.",
    "Do not overuse ellipses or exclamation marks.",
    "Make it sound conversational, warm, and engaging.",
    "Return JSON only: {\"ttsNarration\": \"...\"}",
    "",
    "Original narration:",
    fullNarration
  ].join("\n");

  try {
    const result = (await chatWithOllama(prompt)) as { ttsNarration?: string };
    const prepared = result.ttsNarration?.trim();
    if (!prepared) return fullNarration;

    // Check that the model has not changed the actual words.
    const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join(" ") ?? "";
    if (words(prepared) !== words(fullNarration)) {
      console.warn("Model changed narration words. Using original text.");
      return fullNarration;
    }
    return prepared;
  } catch (error) {
    console.warn("TTS punctuation preparation failed. Using original text.", error);
    return fullNarration;
  }
}

// ---------------------------------------------------------------------------
// Claim safety gate
// ---------------------------------------------------------------------------
// Lightweight regex gate: blocks only clear, high-risk medical marketing promises.
// No second LLM reviewer (subjective "implied benefit" judgments rejected ordinary
// product descriptions). Hashtags are intentionally never examined here.
function validateProductClaims(script: ModelScript): string[] {
  const text = [script.coverTitle, script.description, script.hook, script.body, script.cta].join("\n");
  const criticalPatterns: Array<[RegExp, string]> = [
    [/\b(?:cure|cures|cured|curing|treat|treats|treated|treating|heal|heals|healed|healing|prevent|prevents|prevented|preventing)\b[^.!?\n]{0,70}\b(?:arthritis|sciatica|disease|illness|condition|infection|injury|inflammation|symptoms?|chronic pain)\b/i, "Explicit disease or medical-condition treatment/prevention promise"],
    [/\b(?:reliev(?:e|es|ed|ing)|eliminat(?:e|es|ed|ing)|alleviat(?:e|es|ed|ing)|cure[sd]?|get rid of|say goodbye to|pain[- ]?free|stop|stops|end|ends)\b[^.!?\n]{0,65}\b(?:pain|aches?|soreness|sciatica|arthritis|symptoms?)\b/i, "Explicit pain or symptom relief promise"],
    [/\b(?:pain|aches?|soreness|sciatica|arthritis|symptoms?)\b[^.!?\n]{0,45}\b(?:gone|disappear|disappears|cured|eliminated|relieved)\b/i, "Explicit promise that pain or symptoms disappear"],
    [/\b(?:guaranteed|guarantees|clinically proven|medically approved|doctor[- ]recommended|fda[- ]approved)\b[^.!?\n]{0,70}\b(?:treatment|healing|pain|recovery|sleep|medical|therapy|health|results?)\b/i, "Unsupported medical guarantee or clinical endorsement"],
    [/\b(?:recover|recovers|recovery|rehabilitation|rehab)\b[^.!?\n]{0,45}\b(?:surgery|surgical|injury|operation)\b/i, "Explicit surgical or injury recovery promise"],
  ];

  const issues: string[] = [];
  for (const [pattern, reason] of criticalPatterns) {
    const match = text.match(pattern);
    if (match) issues.push(`${reason} (matched: "${match[0].trim()}")`);
  }
  return issues;
}

// ---------------------------------------------------------------------------
// Script generation
// ---------------------------------------------------------------------------
async function generateValidScript(
  product: string, features: string[], duration: number, range: WordRange,
  extraRevision?: string, previousScript?: ModelScript
): Promise<GeneratedScript> {
  const examples = await readFile(path.resolve("prompts", "tiktok-examples.txt"), "utf8");
  const initialPrompt = [
    baseUserPrompt(product, features, duration, range), "",
    "STYLE EXAMPLES: Use only their conversational pacing and structure, NEVER their facts, health promises or length.",
    "Do not copy lines or claims from examples.", examples,
    ...(extraRevision
      ? ["", "REVISE TO MATCH MEASURED VOICE DURATION:", extraRevision, "Previous script JSON:", JSON.stringify(previousScript)]
      : [])
  ].join("\n");

  const { factualDetails } = productClaimSources(features);
  const relaxedRange = relaxRange(range);
  // Very wide range, used only to parse a candidate whose sole problem is word count.
  const lenientRange: WordRange = { min: 1, max: 1000, midpoint: range.midpoint };

  let userContent = initialPrompt;
  let lastIssues: string[] = [];
  let claimFailures = 0;
  // Best claim-safe candidate whose only flaw is word count (closest to target wins).
  let fallback: GeneratedScript | undefined;

  for (let attempt = 1; attempt <= MAX_GENERATION_ATTEMPTS; attempt++) {
    const raw = await chatWithOllama(userContent);

    const result = parseAndValidateScript(raw, relaxedRange);
    if (!result.ok) {
      lastIssues = result.issues;
      console.error(`Script validation ${attempt}/${MAX_GENERATION_ATTEMPTS}: ${result.issues.join("; ")}`);

      // Try to keep a usable candidate even though the word count is off.
      const lenient = parseAndValidateScript(raw, lenientRange);
      if (lenient.ok && validateProductClaims(lenient.script).length === 0) {
        const distance = Math.abs(lenient.wordCount - range.midpoint);
        const bestDistance = fallback ? Math.abs(fallback.wordCount - range.midpoint) : Infinity;
        if (distance < bestDistance) {
          fallback = { script: lenient.script, wordCount: lenient.wordCount, attempts: attempt };
        }
      }

      userContent = [initialPrompt, revisionInstructions(result.issues, raw, relaxedRange)].join("\n\n");
      continue;
    }

    const claimIssues = validateProductClaims(result.script);
    if (claimIssues.length === 0) {
      console.log("Product claims validation: APPROVED");
      return { script: result.script, wordCount: result.wordCount, attempts: attempt };
    }

    lastIssues = claimIssues;
    claimFailures++;
    console.error(`Product claims validation ${claimFailures}/${MAX_CLAIM_FAILURES}: REJECTED\n- ${claimIssues.join("\n- ")}`);
    if (claimFailures >= MAX_CLAIM_FAILURES) {
      throw new Error(`Product claims validation failed after ${MAX_CLAIM_FAILURES} reviews. Audio and final files preserved. Issues: ${claimIssues.join("; ")}`);
    }

    // Targeted edit rather than complete regeneration: keep verified facts and natural wording.
    userContent = [
      "You are editing one TikTok Shop ad. Return the FULL corrected JSON with the same fields.",
      "Make the SMALLEST changes needed to fix the listed issues. Keep the original structure and safe text.",
      "If a hook relies on pain or a medical problem, REPLACE it with a hook about an actual product feature.",
      "Never replace a prohibited benefit with a new benefit or invent a characteristic.",
      "Only these physical facts and uses may support new product statements:",
      ...factualDetails.map((fact) => `- ${fact}`),
      "No treatment, pain, soreness, medical use, alignment correction, nerve pressure, recovery or promised better sleep.",
      `Keep hook + body + CTA at about ${range.midpoint} words (${relaxedRange.min}-${relaxedRange.max} is acceptable).`,
      "ISSUES TO FIX:", ...claimIssues.map((issue) => `- ${issue}`),
      "SCRIPT TO EDIT:", JSON.stringify(result.script),
    ].join("\n");
  }

  // Strict attempts are exhausted. Kokoro measures real duration later,
  // so a claim-safe script that is only a few words off is still worth trying.
  if (fallback && Math.abs(fallback.wordCount - range.midpoint) <= FALLBACK_WORD_TOLERANCE) {
    console.warn(
      `Using fallback script: ${fallback.wordCount} words (target ${range.midpoint}). ` +
      "Kokoro duration will decide whether it is accepted."
    );
    return fallback;
  }

  throw new Error(`Script failed after ${MAX_GENERATION_ATTEMPTS} writing attempts. Audio and final files preserved. Issues: ${lastIssues.join("; ")}`);
}

async function makeScriptFile(
  options: CliOptions, range: WordRange, script: ModelScript,
  wordCount: number, attempts: number, actualDuration?: number
): Promise<ScriptFile> {
  const ttsNarration = await prepareTtsNarration(script.fullNarration);
  return {
    productName: options.product,
    features: options.features,
    targetDurationSeconds: options.duration,
    speakingPaceWpm: { min: WORDS_PER_MINUTE_MIN, max: WORDS_PER_MINUTE_MAX },
    targetWordCount: range,
    wordCount,
    attempts,
    model: ollamaModel(),
    createdAt: new Date().toISOString(),
    coverTitle: script.coverTitle,
    description: script.description,
    hashtags: script.hashtags,
    script: {
      hook: script.hook,
      body: script.body,
      cta: script.cta,
      fullNarration: script.fullNarration,
      ttsNarration
    },
    ...(actualDuration === undefined ? {} : { actualVoiceDurationSeconds: actualDuration })
  };
}

// ---------------------------------------------------------------------------
// Voice duration
// ---------------------------------------------------------------------------
async function wavDuration(filePath: string): Promise<number> {
  // WAV from Kokoro is PCM. ffprobe reads its real duration without touching the audio.
  const { stdout } = await execFileAsync("ffprobe", [
    "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", filePath
  ]);
  const duration = Number(stdout.trim());
  if (!Number.isFinite(duration) || duration <= 0) throw new Error(`Invalid WAV duration: ${stdout}`);
  return duration;
}

async function automaticProductMode(
  options: CliOptions,
  voiceOutput: string,
  voiceId: string,
  voiceSpeed: number
): Promise<void> {
  const outputPath = path.resolve(options.output!);
  const voicePath = path.resolve(voiceOutput);
  await mkdir(path.dirname(outputPath), { recursive: true });
  await mkdir(path.dirname(voicePath), { recursive: true });
  const temporaryScript = `${outputPath}.working.json`;
  const temporaryVoice = `${voicePath}.working.wav`;

  // Midpoint of the accepted voice window (e.g. 24.5s for 23-26s).
  const targetSeconds = (MIN_VOICE_DURATION_SECONDS + MAX_VOICE_DURATION_SECONDS) / 2;
  let range: WordRange = {
    min: Math.max(1, INITIAL_WORD_TARGET - 1),
    max: INITIAL_WORD_TARGET + 1,
    midpoint: INITIAL_WORD_TARGET
  };
  console.log(`Kokoro calibrated word target: ${INITIAL_WORD_TARGET} words (voice speed ${voiceSpeed})`);

  let revision: string | undefined;
  let previous: ModelScript | undefined;
  let totalAttempts = 0;

  try {
    for (let round = 1; round <= MAX_VOICE_ATTEMPTS; round++) {
      console.log(`\nVoice duration attempt ${round}/${MAX_VOICE_ATTEMPTS}; target ${MIN_VOICE_DURATION_SECONDS}-${MAX_VOICE_DURATION_SECONDS}s`);

      const result = await generateValidScript(options.product, options.features, options.duration, range, revision, previous);
      totalAttempts += result.attempts;

      const candidate = await makeScriptFile(options, range, result.script, result.wordCount, totalAttempts);
      await writeFile(temporaryScript, `${JSON.stringify(candidate, null, 2)}\n`, "utf8");

      await execFileAsync(
        ".venv/bin/python",
        ["src/generate-voice.py", "--input", temporaryScript, "--output", temporaryVoice, "--voice", voiceId, "--speed", String(voiceSpeed)],
        { maxBuffer: 10 * 1024 * 1024 }
      );

      const seconds = await wavDuration(temporaryVoice);
      console.log(`Kokoro: ${seconds.toFixed(2)} seconds (${result.wordCount} words)`);

      if (seconds >= MIN_VOICE_DURATION_SECONDS && seconds <= MAX_VOICE_DURATION_SECONDS) {
        candidate.actualVoiceDurationSeconds = Number(seconds.toFixed(3));
        await writeFile(temporaryScript, `${JSON.stringify(candidate, null, 2)}\n`, "utf8");
        // Replace final files only after a successful duration check.
        await rename(temporaryScript, outputPath);
        await rename(temporaryVoice, voicePath);
        console.log(`SUCCESS: ${seconds.toFixed(2)}s. Saved ${outputPath} and ${voicePath}`);
        return;
      }

      if (round === MAX_VOICE_ATTEMPTS) break;

      // Recalibrate from the measured audio (words per second), aiming at the window midpoint.
      const estimated = Math.max(15, Math.round(result.wordCount * targetSeconds / seconds));
      const direction = seconds > MAX_VOICE_DURATION_SECONDS ? "shorter" : "longer";
      revision = [
        voiceDurationRevisionInstructions(result.script.fullNarration, seconds),
        `Important: keep the approved factual meaning and write approximately ${estimated} spoken words.`,
        `The previous ${result.wordCount}-word narration took ${seconds.toFixed(2)} seconds; make it ${direction}.`,
        "Change as little wording as possible; do not add medical promises or unsupported features."
      ].join("\n");
      range = {
        min: Math.max(1, estimated - 1),
        max: estimated + 1,
        midpoint: estimated
      };
      console.log(`Next Kokoro word target: ${estimated} words (based on measured WAV)`);
      previous = result.script;
    }

    throw new Error(`Could not reach ${MIN_VOICE_DURATION_SECONDS}-${MAX_VOICE_DURATION_SECONDS}s in ${MAX_VOICE_ATTEMPTS} voice attempts. Existing script and voice were preserved.`);
  } finally {
    await rm(temporaryScript, { force: true });
    await rm(temporaryVoice, { force: true });
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------
async function main(): Promise<void> {
  const productId = process.env.PRODUCT_ID?.trim();
  if (productId) {
    const config = loadConfig();
    const options: CliOptions = {
      product: config.product.name,
      features: config.product.features,
      duration: config.editing.targetDurationSeconds,
      output: resolveProjectPath(config.media.scriptFile)
    };
    console.log(`Selected product: ${options.product}`);
    await automaticProductMode(
      options,
      resolveProjectPath(config.media.voiceFile),
      config.voice.voiceId,
      config.voice.speed
    );
    return;
  }

  const options = parseCli(process.argv.slice(2));
  const range = wordRange(options.duration);
  const outputPath = path.resolve(options.output ?? defaultOutputPath(options.product));
  if (await fileExists(outputPath))
    throw new Error(`Output file already exists: ${outputPath}\nChoose a different output path.`);

  const { script, wordCount, attempts } = await generateValidScript(options.product, options.features, options.duration, range);
  const file = await makeScriptFile(options, range, script, wordCount, attempts);
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(file, null, 2)}\n`, "utf8");
  console.log(`Wrote ${outputPath} (${wordCount} words, ${attempts} attempt(s))`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});