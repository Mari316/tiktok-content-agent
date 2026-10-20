// Stage T2: an edit plan built from the script and the full-footage moments (T0) with their Vision
// evidence (T1). A separate command: the existing planner and renderer are not touched.
//
//   PRODUCT_ID=<id> VARIANT=<name> npx tsx src/create-moment-edit-plan.ts
//
// Reads  the variant's script.json and voice.wav (copy the product's into the variant folder first),
//        analysis/moments.json, analysis/moment-tags.json (read only), analysis/moment-labels.json
//        and analysis/<id>/actions-analysis.json if they exist, and the variant's own
//        moment-tags.extra.json if it exists (supplemental tags, merged in memory only).
// Writes smart-edit-plan.json (the format the renderer plays) and moment-plan-report.txt in the
//        variant folder, and nothing else. A VARIANT is required and an existing plan is never replaced.

import { spawn } from "node:child_process";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { loadConfig, resolveProjectPath } from "./config";
import {
  buildMomentPlan,
  mergeSupplementalTags,
  validateInsideSources,
  type MomentPlan,
  type QualityClip,
} from "./moment-plan";
import { parseTagsFile, type HumanLabel, type MomentRef, type MomentTagsFile } from "./moment-tags";
import { applyFootageLabels, parseFootageLabels, statFingerprints } from "./footage-labels";
import { splitScript } from "./visual-requirements";
import type { AppearanceData, SimilarityConfig } from "./shot-similarity";
import { isStaleChecks, parseChecksFile, type IntentChecksFile } from "./intent-checks";
import { mapTimingsToSentences, timingsForNarration, type SentenceSpan } from "./voice-timings";

export const PLAN_FILE = "smart-edit-plan.json";
export const REPORT_FILE = "moment-plan-report.txt";
export const EXTRA_TAGS_FILE = "moment-tags.extra.json";
const MOMENTS_FORMAT = "moments/1";

export type PlanRunOptions = {
  productId: string;
  productName: string;
  analysisDirectory: string;
  scriptFile: string;
  voiceFile: string;
  // The path written into the plan for the renderer (as the planner writes config.media.voiceFile).
  voiceFileInPlan: string;
  planFile: string;
  extraTagsFile?: string;
  limits: { minDuration: number; maxDuration: number };
  audioDuration?: (file: string) => Promise<number>;
  // Where a source video from moments.json lives, to check human labels' fingerprints (optional).
  resolveSource?: (source: string) => string;
  // The product's own description lines (config.product.features): words in them can name product parts.
  productFacts?: string[];
  // Limits for "identical" and "looks alike" footage (config.editing.similarity); defaults are conservative.
  similarity?: Partial<Record<keyof SimilarityConfig, unknown>>;
  log?: (line: string) => void;
};

export type PlanRunResult = { plan: MomentPlan; planFile: string; reportFile: string; report: string; audioDuration: number };

export function ffprobeDuration(file: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      const value = Number(out.trim());
      if (code === 0 && Number.isFinite(value) && value > 0) resolve(value);
      else reject(new Error(`ffprobe could not read the duration of ${file}: ${err.trim() || out.trim()}`));
    });
  });
}

async function readJson(file: string): Promise<unknown | undefined> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`${file} could not be read: ${(error as Error).message}`);
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

async function writeTextAtomic(file: string, text: string): Promise<void> {
  const temporary = `${file}.tmp-${process.pid}-${Date.now()}`;
  const handle = await open(temporary, "wx");
  try {
    await handle.writeFile(text, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

export type LoadedMoments = { moments: MomentRef[]; sourceDurations: Map<string, number> };

export function parseMoments(raw: unknown, file: string): LoadedMoments {
  const data = raw as { format?: string; moments?: unknown; sources?: unknown } | undefined;
  if (!data || data.format !== MOMENTS_FORMAT || !Array.isArray(data.moments)) throw new Error(`${file} is not a ${MOMENTS_FORMAT} file.`);
  const moments: MomentRef[] = [];
  for (const item of data.moments as Array<Record<string, unknown>>) {
    const ok =
      Number.isInteger(item?.id) && typeof item.sourceVideo === "string" && Number.isFinite(item.startSeconds) &&
      Number.isFinite(item.durationSeconds) && Number.isFinite(item.priority) && typeof item.quiet === "boolean";
    if (!ok) throw new Error(`${file} has a moment without id, source, time, priority or quiet flag.`);
    moments.push({
      id: item.id as number,
      sourceVideo: item.sourceVideo as string,
      startSeconds: item.startSeconds as number,
      durationSeconds: item.durationSeconds as number,
      priority: item.priority as number,
      quiet: item.quiet as boolean,
      ...(Number.isFinite(item.peakSeconds) ? { peakSeconds: item.peakSeconds as number } : {}),
      ...(typeof item.usable === "boolean" ? { usable: item.usable as boolean } : {}),
    });
  }
  const sourceDurations = new Map<string, number>();
  for (const source of Array.isArray(data.sources) ? (data.sources as Array<Record<string, unknown>>) : []) {
    if (typeof source.sourceVideo === "string" && Number.isFinite(source.durationSeconds)) sourceDurations.set(source.sourceVideo, source.durationSeconds as number);
  }
  for (const moment of moments) {
    // The windows cover the whole video, so the last window ends where the video ends.
    const end = moment.startSeconds + moment.durationSeconds;
    if (!sourceDurations.has(moment.sourceVideo) || (sourceDurations.get(moment.sourceVideo) as number) < end - 0.05) sourceDurations.set(moment.sourceVideo, end);
  }
  return { moments, sourceDurations };
}

export function describePlan(plan: MomentPlan, audioDuration: number): string {
  const lines: string[] = [`Moment edit plan: ${plan.clips.length} shots, ${audioDuration.toFixed(2)} s, playback speed 1.0`, ""];
  lines.push(plan.timingSource === "voice-timings" ? "Sentences (exact voice timings):" : "Sentences (timing estimated from word counts):");
  for (const sentence of plan.sentences) {
    lines.push(
      `  ${sentence.sentenceIndex + 1}. [${sentence.start.toFixed(1)}-${sentence.end.toFixed(1)} s] ${sentence.kind}, evidence ${sentence.status}, ` +
        `${sentence.shots} shot(s), ${sentence.evidenceShots} with evidence${sentence.needsHumanLabel ? ", needs a human label" : ""}`
    );
    lines.push(`     "${sentence.sentence}"`);
    for (const intent of sentence.intents) {
      const facets = [intent.object ? `object: ${intent.object}` : "", intent.target ? `into: ${intent.target}` : "", intent.part ? `part: ${intent.part}${intent.detail ? ` (${intent.detail})` : ""}` : ""].filter(Boolean).join(", ");
      if (intent.feature) lines.push(intent.feature === "claim" ? `     mentions a claim printed on the packaging: "${intent.featureTerm}" (possible only, never proof)` : `     mentions the part: ${intent.featureTerm}`);
      else lines.push(`     wants: ${intent.action}${facets ? ` (${facets})` : ""}`);
    }
  }
  lines.push("", "Shots:");
  let cursor = 0;
  plan.clips.forEach((clip, index) => {
    lines.push(
      `  ${String(index + 1).padStart(2)}. ${cursor.toFixed(2)}-${(cursor + clip.outputDurationSeconds).toFixed(2)} s  sentence ${clip.evidence.sentenceIndex + 1}  ` +
        `${path.basename(clip.sourceVideo)} ${clip.sourceStartSeconds.toFixed(2)}+${clip.durationSeconds.toFixed(2)}  [${clip.evidence.basis}${clip.evidence.level ? ` ${clip.evidence.level}` : ""}]`
    );
    lines.push(`      ${clip.action}`);
    cursor += clip.outputDurationSeconds;
  });
  lines.push("", plan.pictureData ? "Repeated or look-alike footage (picture difference: 0 identical, larger = more different):" : "Repeated footage (no cached pictures: judged by closeness in the source video only):");
  if (plan.repeats.length === 0) lines.push("  none");
  for (const pair of plan.repeats) {
    lines.push(
      `  shots ${pair.a} and ${pair.b}: ${pair.kind === "duplicate" ? "REPEATS THE SAME FOOTAGE" : "look alike"}${pair.consecutive ? " (consecutive)" : ""}` +
        `, ${pair.sameFile ? `same file, ${pair.gap?.toFixed(2)} s apart` : "different files"}${pair.distance !== undefined ? `, picture difference ${pair.distance}` : ""}`
    );
  }
  const bases = ["evidence", "fallback", "generic"].map((basis) => `${plan.clips.filter((clip) => clip.evidence.basis === basis).length} ${basis}`);
  lines.push("", `Shots by basis: ${bases.join(", ")}.`);
  const sources = new Map<string, number>();
  for (const clip of plan.clips) sources.set(path.basename(clip.sourceVideo), (sources.get(path.basename(clip.sourceVideo)) ?? 0) + 1);
  lines.push(`Sources used: ${[...sources].map(([name, count]) => `${name} x${count}`).join(", ")}.`);
  if (plan.warnings.length) lines.push("", "Warnings:", ...plan.warnings.map((warning) => `  - ${warning}`));
  return lines.join("\n");
}

// Words of the product description that may name a part of the product (a part the generic lexicon lacks).
export function partTermsFrom(facts: string[] | undefined): Set<string> {
  const stop = new Set(["with", "that", "this", "from", "your", "designed", "makes", "uses", "brand", "product", "type", "verified", "specifications", "description", "name", "benefits", "full", "multiple", "servings", "home"]);
  const terms = new Set<string>();
  for (const line of facts ?? []) {
    if (/^\s*(?:product name|product description)\s*:/i.test(line)) continue;
    for (const word of line.toLowerCase().match(/[a-z]{4,}/g) ?? []) if (!stop.has(word)) terms.add(word);
  }
  return terms;
}

export async function runMomentPlan(options: PlanRunOptions): Promise<PlanRunResult> {
  const log = options.log ?? (() => undefined);
  const reportFile = path.join(path.dirname(options.planFile), REPORT_FILE);
  for (const file of [options.planFile, reportFile]) {
    if (await exists(file)) throw new Error(`Refusing to overwrite ${file}: choose a new VARIANT.`);
  }

  const scriptRaw = (await readJson(options.scriptFile)) as
    | { script?: { fullNarration?: unknown; ttsNarration?: unknown }; voiceTimings?: unknown }
    | undefined;
  if (!scriptRaw) throw new Error(`Script not found: ${options.scriptFile}. Copy the product's script.json and voice.wav into the variant folder first.`);
  const narration = scriptRaw.script?.fullNarration;
  if (typeof narration !== "string" || !narration.trim()) throw new Error("Missing script.fullNarration");
  if (!(await exists(options.voiceFile))) throw new Error(`Voice file not found: ${options.voiceFile}`);
  const audioDuration = await (options.audioDuration ?? ffprobeDuration)(options.voiceFile);

  const momentsFile = path.join(options.analysisDirectory, "moments.json");
  const rawMoments = await readJson(momentsFile);
  if (!rawMoments) throw new Error(`${momentsFile} not found. Run the footage scan first: PRODUCT_ID=<id> npx tsx src/scan-footage.ts`);
  const { moments, sourceDurations } = parseMoments(rawMoments, momentsFile);

  const warnings: string[] = [];

  // Exact times of the spoken sentences, when the script carries them and they fit this voice file.
  let sentenceSpans: SentenceSpan[] | undefined;
  if (scriptRaw.voiceTimings !== undefined) {
    const spoken = typeof scriptRaw.script?.ttsNarration === "string" && scriptRaw.script.ttsNarration.trim() ? scriptRaw.script.ttsNarration : narration;
    const timings = timingsForNarration(scriptRaw.voiceTimings, spoken);
    if (!timings) warnings.push("script.json has voiceTimings that do not match its narration; the word-count estimate is used.");
    else if (Math.abs(timings.totalSeconds - audioDuration) > 0.05) {
      warnings.push(`voiceTimings last ${timings.totalSeconds.toFixed(3)} s but the voice file lasts ${audioDuration.toFixed(3)} s; the word-count estimate is used.`);
    } else {
      sentenceSpans = mapTimingsToSentences(timings, splitScript(narration));
      if (!sentenceSpans) warnings.push("voiceTimings could not be matched to the script's sentences; the word-count estimate is used.");
    }
  }

  let tags: MomentTagsFile | undefined;
  const rawTags = await readJson(path.join(options.analysisDirectory, "moment-tags.json"));
  if (rawTags !== undefined) {
    const parsed = parseTagsFile(rawTags);
    if (parsed.status === "ok") tags = parsed.file;
    else warnings.push(`moment-tags.json ignored: ${parsed.reason}`);
  } else {
    warnings.push("No moment-tags.json: no visual evidence is available, every shot will be a fallback product shot.");
  }
  if (options.extraTagsFile) {
    const rawExtra = await readJson(options.extraTagsFile);
    if (rawExtra !== undefined) {
      const parsed = parseTagsFile(rawExtra);
      if (parsed.status === "ok") {
        const merged = mergeSupplementalTags(tags, parsed.file);
        tags = merged.merged;
        warnings.push(...merged.warnings);
        if (!merged.warnings.length) log(`Supplemental tags merged in memory from ${options.extraTagsFile} (${Object.keys(parsed.file.tags).length} moment(s)).`);
      } else warnings.push(`${options.extraTagsFile} ignored: ${parsed.reason}`);
    }
  }
  let labels: HumanLabel[] = [];
  let labelFacts: ReturnType<typeof applyFootageLabels>["facts"] = [];
  const rawLabels = await readJson(path.join(options.analysisDirectory, "moment-labels.json"));
  if (rawLabels !== undefined) {
    const parsed = parseFootageLabels(rawLabels);
    warnings.push(...parsed.problems);
    const fingerprints = options.resolveSource ? await statFingerprints([...new Set(moments.map((moment) => moment.sourceVideo))], options.resolveSource) : {};
    const applied = applyFootageLabels(parsed.labels, moments, fingerprints);
    labels = applied.humanLabels;
    labelFacts = applied.facts;
    warnings.push(...applied.warnings);
  }
  // Cached answers of the two generic Vision checks. Optional: without them the plan is the same as before.
  let checks: IntentChecksFile | undefined;
  const rawChecks = await readJson(path.join(options.analysisDirectory, "intent-checks.json"));
  if (rawChecks !== undefined) {
    const parsed = parseChecksFile(rawChecks);
    if (parsed.status === "ok") {
      checks = parsed.file;
      warnings.push(...parsed.problems);
    } else warnings.push(`intent-checks.json ignored: ${parsed.reason}`);
  }
  void isStaleChecks;
  // Cached pictures of the footage, to keep shots from repeating each other. Optional: without them only closeness in time counts.
  let appearance: AppearanceData | undefined;
  const rawScan = (await readJson(path.join(options.analysisDirectory, "footage-scan.json"))) as { sources?: Record<string, { samples?: Array<{ t: number; appearance: number[] }> }> } | undefined;
  if (rawScan?.sources && typeof rawScan.sources === "object") {
    appearance = {};
    for (const [source, entry] of Object.entries(rawScan.sources)) {
      const samples = (entry?.samples ?? []).filter((sample) => Number.isFinite(sample?.t) && Array.isArray(sample?.appearance));
      if (samples.length > 0) appearance[source] = samples.map((sample) => ({ t: sample.t, appearance: sample.appearance }));
    }
    if (Object.keys(appearance).length === 0) appearance = undefined;
  }
  if (!appearance) warnings.push("No footage-scan.json pictures: repeated footage can only be judged by closeness in the source video, not by how it looks.");
  const rawQuality = await readJson(path.join(options.analysisDirectory, options.productId, "actions-analysis.json"));
  const analyzedClips: QualityClip[] = Array.isArray(rawQuality)
    ? (rawQuality as QualityClip[]).filter((clip) => typeof clip?.sourceVideo === "string" && Number.isFinite(clip.startSeconds) && Number.isFinite(clip.durationSeconds))
    : [];

  const plan = buildMomentPlan({
    narration,
    productName: options.productName,
    audioDuration,
    moments,
    tags,
    labels,
    analyzedClips,
    labelFacts,
    checks,
    appearance,
    similarity: options.similarity,
    partTerms: partTermsFrom(options.productFacts),
    sourceDurations: Object.fromEntries(sourceDurations),
    sentenceSpans,
    limits: options.limits,
  });
  plan.warnings.unshift(...warnings);
  validateInsideSources(plan.clips, sourceDurations);

  const report = describePlan(plan, audioDuration);
  await mkdir(path.dirname(options.planFile), { recursive: true });
  const body = {
    audioFile: options.voiceFileInPlan,
    totalDurationSeconds: audioDuration,
    generatedBy: "create-moment-edit-plan",
    timingSource: plan.timingSource,
    pictureData: plan.pictureData,
    repeats: plan.repeats,
    clips: plan.clips,
    sentences: plan.sentences,
    warnings: plan.warnings,
  };
  await writeTextAtomic(options.planFile, `${JSON.stringify(body, null, 2)}\n`);
  await writeTextAtomic(reportFile, `${report}\n`);
  return { plan, planFile: options.planFile, reportFile, report, audioDuration };
}

async function main() {
  const config = loadConfig();
  if (!config.run.variant) {
    throw new Error("A VARIANT is required, so the new plan cannot replace the product's own plan. Example: PRODUCT_ID=iceteamaker VARIANT=t2-001");
  }
  if (config.run.videoMode === "music-only") throw new Error("create-moment-edit-plan.ts builds voiceover plans only.");
  const planFile = resolveProjectPath(config.media.planFile);
  const result = await runMomentPlan({
    productId: config.project.id,
    productName: config.product.name,
    analysisDirectory: resolveProjectPath(config.paths.analysisDirectory),
    scriptFile: resolveProjectPath(config.media.scriptFile),
    voiceFile: resolveProjectPath(config.media.voiceFile),
    voiceFileInPlan: config.media.voiceFile,
    resolveSource: resolveProjectPath,
    productFacts: config.product.features,
    similarity: config.editing.similarity,
    planFile,
    extraTagsFile: path.join(path.dirname(planFile), EXTRA_TAGS_FILE),
    limits: { minDuration: config.editing.clipDurationSeconds.min, maxDuration: config.editing.clipDurationSeconds.max },
    log: (line) => console.log(line),
  });
  console.log(`\n${result.report}\n`);
  console.log(`Saved: ${result.planFile}`);
  console.log(`Report: ${result.reportFile}`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
