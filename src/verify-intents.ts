// E3: which visual intents of a script would be checked with the Vision model, and how.
//
//   PRODUCT_ID=<id> [VARIANT=<name>] npx tsx src/verify-intents.ts [--top=K] [--json]        plan only: nothing is asked
//   PRODUCT_ID=<id> [VARIANT=<name>] npx tsx src/verify-intents.ts --run [--crop=wide|tight]  asks the model, fills the cache
//
// Only two generic checks exist (is a hand touching the product; is it holding the product or its box). The plan reads the
// variant's (or the product's) script.json, analysis/moments.json, moment-tags.json (and the variant's moment-tags.extra.json),
// moment-labels.json, analysis/<id>/actions-analysis.json and, if it exists, analysis/intent-checks.json (answers already
// cached). Only --run calls the model and writes analysis/intent-checks.json (atomically; nothing else is touched).

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadConfig, resolveProjectPath } from "./config";
import { partTermsFrom, parseMoments } from "./create-moment-edit-plan";
import { cropBox, cropFilter, detectActiveRegion, type CropBox } from "./crop-region";
import { applyFootageLabels, parseFootageLabels, statFingerprints } from "./footage-labels";
import {
  CHECK_PROMPT_VERSION, INTENT_CHECKS_FORMAT, addAnswer, dropChangedSources, describeVerificationPlan, emptyChecks, isStaleChecks, normalizeChecks, parseChecksFile, selectVerifications, summarizePlan,
  type CropMode, type IntentChecksFile, type PlanSummary, type VerificationRequest,
} from "./intent-checks";
import { buildVerificationPrompt, parseVerificationAnswer } from "./intent-questions";
import { buildWindowIndex, rankWindowsForIntent, type DescribedClip, type MatchContext } from "./intent-matching";
import { mergeSupplementalTags } from "./moment-plan";
import { askOllama, extractFrame, runFfmpegProcess, type FfmpegResult } from "./moment-vision";
import { parseTagsFile, type HumanLabel, type MomentTagsFile } from "./moment-tags";
import { extractIntents } from "./visual-intents";

export const CHECKS_FILE = "intent-checks.json";

export type VerifyOptions = {
  productName: string;
  productFacts?: string[];
  productId: string;
  scriptFile: string;
  analysisDirectory: string;
  extraTagsFile?: string;
  resolveSource?: (source: string) => string;
  top?: number;
};

export type VerificationPlan = { requests: VerificationRequest[]; text: string; warnings: string[]; summary: PlanSummary };

async function readJson(file: string): Promise<unknown | undefined> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`${file} could not be read: ${(error as Error).message}`);
  }
}

// Reads the cached evidence, builds the intents of the script and the checks worth asking. Reads files; writes nothing, calls no model.
export async function planVerification(options: VerifyOptions): Promise<VerificationPlan> {
  const warnings: string[] = [];
  const script = (await readJson(options.scriptFile)) as { script?: { fullNarration?: unknown } } | undefined;
  if (!script) throw new Error(`Script not found: ${options.scriptFile}`);
  const narration = script.script?.fullNarration;
  if (typeof narration !== "string" || !narration.trim()) throw new Error("Missing script.fullNarration");

  const momentsFile = path.join(options.analysisDirectory, "moments.json");
  const rawMoments = await readJson(momentsFile);
  if (!rawMoments) throw new Error(`${momentsFile} not found. Run the footage scan first: PRODUCT_ID=<id> npx tsx src/scan-footage.ts`);
  const { moments } = parseMoments(rawMoments, momentsFile);
  const usable = moments.filter((m) => m.usable !== false);

  let tags: MomentTagsFile | undefined;
  const rawTags = await readJson(path.join(options.analysisDirectory, "moment-tags.json"));
  if (rawTags !== undefined) {
    const parsed = parseTagsFile(rawTags);
    if (parsed.status === "ok") tags = parsed.file;
    else warnings.push(`moment-tags.json ignored: ${parsed.reason}`);
  } else warnings.push("No moment-tags.json: there is no automatic evidence yet.");
  if (options.extraTagsFile) {
    const rawExtra = await readJson(options.extraTagsFile);
    if (rawExtra !== undefined) {
      const parsed = parseTagsFile(rawExtra);
      if (parsed.status === "ok") {
        const merged = mergeSupplementalTags(tags, parsed.file);
        tags = merged.merged;
        warnings.push(...merged.warnings);
      }
    }
  }

  const sources = [...new Set(moments.map((m) => m.sourceVideo))];
  const fingerprints = options.resolveSource ? await statFingerprints(sources, options.resolveSource) : {};
  let labels: HumanLabel[] = [];
  let labelFacts: MatchContext["labelFacts"] = [];
  const rawLabels = await readJson(path.join(options.analysisDirectory, "moment-labels.json"));
  if (rawLabels !== undefined) {
    const parsed = parseFootageLabels(rawLabels);
    const applied = applyFootageLabels(parsed.labels, moments, fingerprints);
    labels = applied.humanLabels;
    labelFacts = applied.facts;
    warnings.push(...parsed.problems, ...applied.warnings);
  }

  const rawQuality = await readJson(path.join(options.analysisDirectory, options.productId, "actions-analysis.json"));
  const clips = Array.isArray(rawQuality)
    ? (rawQuality as DescribedClip[]).filter((c) => typeof c?.sourceVideo === "string" && Number.isFinite(c.startSeconds) && Number.isFinite(c.durationSeconds))
    : [];

  let checks: IntentChecksFile | undefined;
  const rawChecks = await readJson(path.join(options.analysisDirectory, CHECKS_FILE));
  if (rawChecks !== undefined) {
    const parsed = parseChecksFile(rawChecks);
    if (parsed.status === "ok") {
      checks = parsed.file;
      warnings.push(...parsed.problems);
    } else warnings.push(`${CHECKS_FILE} ignored: ${parsed.reason} (expected ${INTENT_CHECKS_FORMAT})`);
  }

  const partTerms = partTermsFrom(options.productFacts);
  const productTerms = new Set(options.productName.toLowerCase().match(/[a-z][a-z0-9]{2,}/g) ?? []);
  const context: MatchContext = { tags, labels, labelFacts, clips, checks, productTerms, partTerms };
  const sentenceIntents = extractIntents(narration, partTerms);
  const index = buildWindowIndex(usable, context);
  const ordered = [...usable].sort((a, b) => a.priority - b.priority || a.id - b.id);
  const ranks = sentenceIntents.map((entry) => entry.intents.map((intent) => rankWindowsForIntent(intent, ordered, index, context)));
  const requests = selectVerifications({ intents: sentenceIntents, ranks, moments: usable, tags, checks, top: options.top });
  const summary = summarizePlan(requests);
  const text = [describeVerificationPlan(requests), ...(warnings.length ? ["", "Notes:", ...warnings.map((w) => `  - ${w}`)] : [])].join("\n");
  return { requests, text, warnings, summary };
}

// --- Asking the model (only with --run) --------------------------------------------------------------

export type RunDeps = {
  // The picture shown to the model for one frame (a JPEG, base64). Cropping, when asked for, happens inside.
  getImage: (sourceVideo: string, seconds: number) => Promise<string>;
  ask: (image: string, prompt: string) => Promise<string>;
  save: (file: IntentChecksFile) => Promise<void>;
  log?: (line: string) => void;
};

export type RunReport = { asked: number; reused: number; failed: number; unclear: number; seconds: number; file: IntentChecksFile };

// Asks every frame of every request that has no usable answer yet, saving the cache after each answer so an interrupted run
// continues where it stopped. A failed frame stays unanswered (unknown), never "no".
export async function runVerification(requests: VerificationRequest[], start: IntentChecksFile, deps: RunDeps, now: () => number = Date.now): Promise<RunReport> {
  let file = start;
  let asked = 0, reused = 0, failed = 0, unclear = 0;
  const began = now();
  for (const request of requests) {
    const cached = file.entries[`${request.windowKey}#${request.question.id}`];
    for (const seconds of request.frames) {
      if (cached?.frames.some((f) => Math.abs(f.seconds - seconds) < 0.05 && f.answer !== null)) {
        reused++;
        continue;
      }
      try {
        const image = await deps.getImage(request.sourceVideo, seconds);
        const answer = parseVerificationAnswer(await deps.ask(image, buildVerificationPrompt(request.question)), request.question);
        if (answer === null) throw new Error("the reply was not a usable answer");
        if (answer === "unclear") unclear++;
        file = addAnswer(file, { key: request.windowKey, id: request.momentId }, request.question, { seconds, answer });
        await deps.save(file);
        asked++;
        deps.log?.(`window #${request.momentId} ${seconds.toFixed(2)} s: ${answer}`);
      } catch (error) {
        failed++;
        deps.log?.(`window #${request.momentId} ${seconds.toFixed(2)} s: no answer (${(error as Error).message})`);
      }
    }
  }
  return { asked, reused, failed, unclear, seconds: (now() - began) / 1000, file };
}

// Cuts a crop around where a hand acts: pictures a moment before and after show the movement (as in the experiments:
// 270 x 480 working pictures, 0.3 s either side, looking backwards instead near the end of the video), then one frame is cut out.
const WORK_WIDTH = 270;
const WORK_HEIGHT = 480;
const LOOK = 0.3;

export function makeCroppedImageGetter(videoFor: (source: string) => string, mode: "wide" | "tight", run: (args: string[], timeoutMs: number) => Promise<FfmpegResult> = runFfmpegProcess("ffmpeg")) {
  const raw = async (video: string, seconds: number) => {
    const result = await run(["-v", "error", "-ss", `${Math.max(0, seconds).toFixed(3)}`, "-i", video, "-frames:v", "1", "-vf", `scale=${WORK_WIDTH}:${WORK_HEIGHT}`, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], 30_000);
    if (result.code !== 0 || result.stdout.length < WORK_WIDTH * WORK_HEIGHT * 3) throw new Error("no picture for the crop");
    return { width: WORK_WIDTH, height: WORK_HEIGHT, data: result.stdout };
  };
  return async (source: string, seconds: number): Promise<string> => {
    const video = videoFor(source);
    let box: CropBox | undefined;
    try {
      const now = await raw(video, seconds);
      let before: Awaited<ReturnType<typeof raw>>;
      let after: Awaited<ReturnType<typeof raw>>;
      try {
        [before, after] = await Promise.all([raw(video, seconds - LOOK), raw(video, seconds + LOOK)]);
      } catch {
        [before, after] = await Promise.all([raw(video, seconds - 2 * LOOK), raw(video, seconds - LOOK)]);
      }
      box = cropBox(detectActiveRegion(before, now, after), WORK_WIDTH / WORK_HEIGHT, mode);
    } catch {
      box = undefined; // no crop possible: the whole frame is used
    }
    const args = ["-v", "error", "-ss", `${seconds.toFixed(3)}`, "-i", video, "-frames:v", "1", ...(box ? ["-vf", cropFilter(box)] : ["-vf", "scale=320:-2"]), "-f", "image2pipe", "-vcodec", "mjpeg", "-"];
    const result = await run(args, 30_000);
    if (result.code !== 0 || result.stdout.length === 0) throw new Error(`no picture at ${seconds}s`);
    return result.stdout.toString("base64");
  };
}

// --- Command line -------------------------------------------------------------------------------------

export type VerifyArguments = { top?: number; json: boolean; run: boolean; crop: CropMode };

export function parseVerifyArguments(argv: string[]): VerifyArguments {
  let top: number | undefined;
  let json = false;
  let run = false;
  let crop: CropMode = "off";
  for (const argument of argv) {
    if (argument === "--json") json = true;
    else if (argument === "--run") run = true;
    else if (argument === "--dry-run") run = false;
    else if (argument.startsWith("--crop=")) {
      const value = argument.slice("--crop=".length);
      if (value !== "wide" && value !== "tight" && value !== "off") throw new Error(`Invalid crop "${value}" (use wide, tight or off)`);
      crop = value;
    } else if (argument.startsWith("--top=")) {
      const value = Number(argument.slice("--top=".length));
      if (argument.length === "--top=".length || !Number.isInteger(value) || value < 1) throw new Error(`Invalid top "${argument.slice(6)}" (use a whole number, 1 or more)`);
      top = value;
    } else throw new Error(`Unknown argument: ${argument}`);
  }
  return { ...(top !== undefined ? { top } : {}), json, run, crop };
}

async function saveAtomic(file: string, content: IntentChecksFile): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(normalizeChecks(content), null, 2)}\n`);
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function main(): Promise<void> {
  const { top, json, run, crop } = parseVerifyArguments(process.argv.slice(2));
  const config = loadConfig();
  const analysisDirectory = resolveProjectPath(config.paths.analysisDirectory);
  const result = await planVerification({
    productName: config.product.name,
    productFacts: config.product.features,
    productId: config.project.id,
    scriptFile: resolveProjectPath(config.media.scriptFile),
    analysisDirectory,
    extraTagsFile: path.join(path.dirname(resolveProjectPath(config.media.planFile)), "moment-tags.extra.json"),
    resolveSource: resolveProjectPath,
    top,
  });
  console.log(json ? JSON.stringify({ summary: result.summary, requests: result.requests }, null, 2) : result.text);
  if (!run) return;

  const model = config.models.vision;
  const checksPath = path.join(analysisDirectory, CHECKS_FILE);
  const parsed = (await readJson(checksPath).then((raw) => (raw === undefined ? undefined : parseChecksFile(raw)))) ?? undefined;
  let start = parsed && parsed.status === "ok" ? parsed.file : emptyChecks(model, crop);
  if (parsed && parsed.status === "invalid") throw new Error(`${CHECKS_FILE} exists but is not usable (${parsed.reason}); it was not touched. Move it away to start again.`);
  if (isStaleChecks(start, model, crop, CHECK_PROMPT_VERSION)) {
    console.log("The cached answers were made with other settings (model, wording or crop); they are not reused.");
    start = emptyChecks(model, crop);
  }
  const sources = [...new Set(result.requests.map((r) => r.sourceVideo))];
  const fingerprints = await statFingerprints(sources, resolveProjectPath);
  start = dropChangedSources(start, fingerprints).file;
  start = { ...start, sources: { ...start.sources, ...fingerprints } };
  const getImage = crop === "off"
    ? (source: string, seconds: number) => extractFrame(resolveProjectPath(source), seconds, {})
    : makeCroppedImageGetter(resolveProjectPath, crop);
  const report = await runVerification(result.requests, start, {
    getImage,
    ask: (image, prompt) => askOllama(image, prompt, { model, ollamaUrl: config.models.ollamaUrl }),
    save: (file) => saveAtomic(checksPath, file),
    log: (line) => console.log(line),
  });
  await saveAtomic(checksPath, report.file);
  console.log(`\nAsked ${report.asked} frame(s), reused ${report.reused}, failed ${report.failed}, unclear ${report.unclear}, ${report.seconds.toFixed(0)} s. Saved ${checksPath}`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
