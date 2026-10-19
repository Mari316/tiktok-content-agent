// Stage T1-d: ask the local Vision model about the moments found by T0 and keep the answers.
//
//   PRODUCT_ID=<id> [VARIANT=<name>] npx tsx src/tag-moments.ts [--budget=N] [--force]
//
// Reads  analysis/moments.json (T0), the script of the product or variant, and, if you made
//        one, analysis/moment-labels.json (human labels, never written by this program).
// Writes analysis/moment-tags.json: the model's answers per moment, saved after every moment,
//        so an interrupted run resumes where it stopped. Moments are taken in T0 priority order;
//        nothing is dropped because it is quiet. A budget only limits how many are done now.
// The answers are uncertain evidence: what they amount to is decided in moment-tags.ts, and a
// button press is never verified without a human label. Nothing else is changed: not the
// candidates, the action analysis, the plans, the modes or the renderer.

import { readFile, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { loadConfig, resolveProjectPath } from "./config";
import { MOMENTS_FILE, writeJsonAtomic } from "./scan-footage";
import { CUES, CUE_NAMES, getCue, type CueName } from "./visual-cues";
import { extractRequirements, summarizeRequirements, type VisualRequirement } from "./visual-requirements";
import {
  MOMENT_TAGS_FORMAT,
  appendFrame,
  cueEvidence,
  emptyFile,
  matchRequirements,
  momentKey,
  normalizeFile,
  parseLabelsFile,
  parseTagsFile,
  selectSecondFrameTargets,
  type SecondFrameTarget,
  summarizeMatches,
  upsertTag,
  type HumanLabel,
  type Level,
  type MomentRef,
  type MomentTagsFile,
  type RequirementMatch,
} from "./moment-tags";
import { PANEL_VERSION, analyzeMoment, confirmationFrameSeconds, type VisionDeps, type VisionOptions } from "./moment-vision";

export const TAGS_FILE = "moment-tags.json";
export const LABELS_FILE = "moment-labels.json";
const MOMENTS_FORMAT = "moments/1";

export type TaggingOptions = {
  analysisDirectory: string;
  // Absolute path of the source video as listed in moments.json.
  resolve: (source: string) => string;
  vision: VisionOptions;
  deps?: VisionDeps;
  // At most this many moments are analysed in this run.
  budget?: number;
  // Analyse again even moments that already have answers.
  force?: boolean;
  // Optional, off by default: the most second frames the file may hold in total. They go only to
  // moments that can change an answer about an unmet script requirement (see selectSecondFrameTargets).
  secondFrames?: number;
  // Narration of the script, for the requirements part of the report.
  narration?: string;
  productName?: string;
  log?: (line: string) => void;
};

export type Failure = { id: number; source: string; status: string; reason: string };

export type SecondPassSummary = {
  limit: number;
  alreadyInFile: number;
  selected: SecondFrameTarget[];
  done: number;
  failed: Failure[];
  skipped?: string;
};

export type TaggingSummary = {
  secondPass?: SecondPassSummary;
  totalMoments: number;
  analyzedNow: number;
  failed: Failure[];
  fatal?: string;
  budgetReached: boolean;
  pendingAfter: number;
  analyzedTotal: number;
  seconds: number;
  tagsFile: string;
  report: string;
};

// --- Reading moments.json --------------------------------------------------------------------

type Loaded = { moments: MomentRef[] };

async function loadMoments(file: string): Promise<Loaded> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`${file} not found. Run the footage scan first: PRODUCT_ID=<id> npx tsx src/scan-footage.ts`);
    }
    throw error;
  }
  let data: { format?: string; moments?: unknown };
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON.`);
  }
  if (data.format !== MOMENTS_FORMAT || !Array.isArray(data.moments)) throw new Error(`${file} is not a ${MOMENTS_FORMAT} file.`);
  const moments: MomentRef[] = [];
  for (const raw of data.moments as Array<Record<string, unknown>>) {
    const ok =
      Number.isInteger(raw?.id) && typeof raw.sourceVideo === "string" && Number.isFinite(raw.startSeconds) &&
      Number.isFinite(raw.durationSeconds) && Number.isFinite(raw.priority) && typeof raw.quiet === "boolean";
    if (!ok) throw new Error(`${file} has a moment without id, source, time, priority or quiet flag.`);
    moments.push({
      id: raw.id as number,
      sourceVideo: raw.sourceVideo as string,
      startSeconds: raw.startSeconds as number,
      durationSeconds: raw.durationSeconds as number,
      priority: raw.priority as number,
      quiet: raw.quiet as boolean,
      ...(Number.isFinite(raw.peakSeconds) ? { peakSeconds: raw.peakSeconds as number } : {}),
      ...(typeof raw.usable === "boolean" ? { usable: raw.usable } : {}),
    });
  }
  return { moments };
}

// --- The tags file ----------------------------------------------------------------------------

const sameCues = (a: CueName[], b: CueName[]) => a.length === b.length && [...a].sort().join() === [...b].sort().join();
const fingerprintOf = (size: number, mtimeMs: number) => `${size}:${Math.round(mtimeMs)}`;

type Stored = { file: MomentTagsFile; sources: Record<string, string> };

async function removeStaleTemporaries(directory: string): Promise<void> {
  for (const name of await readdir(directory)) {
    if (name.startsWith(`${TAGS_FILE}.tmp-`)) await rm(path.join(directory, name), { force: true });
  }
}

// Loads our own file. Another program's file is never touched; a damaged or outdated one of ours
// is set aside (not deleted) and a fresh one is started.
async function loadStored(
  tagsPath: string,
  options: { model: string; cues: CueName[]; log: (line: string) => void }
): Promise<Stored> {
  const fresh = (): Stored => ({ file: emptyFile(options.model, PANEL_VERSION, options.cues), sources: {} });
  let text: string;
  try {
    text = await readFile(tagsPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fresh();
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    await rename(tagsPath, `${tagsPath}.corrupt-${Date.now()}`);
    options.log(`Damaged ${TAGS_FILE} moved aside; starting again.`);
    return fresh();
  }
  if (!raw || typeof raw !== "object" || (raw as { format?: unknown }).format !== MOMENT_TAGS_FORMAT) {
    throw new Error(`Refusing to overwrite ${tagsPath}: it is not a moment tags file written by this program.`);
  }
  const parsed = parseTagsFile(raw);
  if (parsed.status === "invalid") {
    await rename(tagsPath, `${tagsPath}.corrupt-${Date.now()}`);
    options.log(`Unreadable ${TAGS_FILE} (${parsed.reason}) moved aside; starting again.`);
    return fresh();
  }
  const sources = (raw as { sources?: unknown }).sources;
  const file = parsed.file;
  if (file.panelVersion !== PANEL_VERSION || file.model !== options.model || !sameCues(file.cues, options.cues)) {
    await rename(tagsPath, `${tagsPath}.stale-${Date.now()}`);
    options.log(`${TAGS_FILE} was made with another model or cue panel; set aside, analysing again.`);
    return fresh();
  }
  return { file, sources: sources && typeof sources === "object" ? (sources as Record<string, string>) : {} };
}

// A moment is done once it has a stored answer. A "don't know" for some cues is a legitimate
// answer and is not asked again; only a moment with no usable answer at all is retried.
function pendingList(moments: MomentRef[], file: MomentTagsFile): MomentRef[] {
  return [...moments].sort((a, b) => a.priority - b.priority || a.id - b.id).filter((moment) => !isAnalyzed(file, moment));
}

// --- Run ----------------------------------------------------------------------------------------

export async function runTagging(options: TaggingOptions): Promise<TaggingSummary> {
  const started = Date.now();
  const log = options.log ?? (() => undefined);
  const cues = options.vision.cues ?? [...CUE_NAMES];
  const directory = options.analysisDirectory;
  const tagsPath = path.join(directory, TAGS_FILE);

  const { moments } = await loadMoments(path.join(directory, MOMENTS_FILE));
  await removeStaleTemporaries(directory);

  // Human labels are only read.
  let labels: HumanLabel[] = [];
  try {
    const parsed = parseLabelsFile(JSON.parse(await readFile(path.join(directory, LABELS_FILE), "utf8")));
    labels = parsed.labels;
    for (const problem of parsed.problems) log(`Labels: ${problem}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") log(`Labels file ignored: ${(error as Error).message}`);
  }

  const stored = await loadStored(tagsPath, { model: options.vision.model, cues, log });
  let file = stored.file;

  // A source video that changed since its moments were analysed makes those answers void.
  const fingerprints: Record<string, string> = {};
  for (const source of new Set(moments.map((moment) => moment.sourceVideo))) {
    try {
      const info = await stat(options.resolve(source));
      fingerprints[source] = fingerprintOf(info.size, info.mtimeMs);
    } catch {
      // unknown: the analysis below reports the failure
    }
  }
  for (const [key, tag] of Object.entries(file.tags)) {
    const known = stored.sources[tag.sourceVideo];
    if (known && fingerprints[tag.sourceVideo] && known !== fingerprints[tag.sourceVideo]) {
      const { [key]: _removed, ...rest } = file.tags;
      file = { ...file, tags: rest };
    }
  }

  let queue = options.force
    ? [...moments].sort((a, b) => a.priority - b.priority || a.id - b.id)
    : pendingList(moments, file);
  const pendingBefore = queue.length;
  const budget = options.budget !== undefined && options.budget >= 0 ? Math.floor(options.budget) : Infinity;
  queue = queue.slice(0, budget);

  const failed: Failure[] = [];
  let fatal: string | undefined;
  let analyzedNow = 0;
  let dirty = false;

  for (const [index, moment] of queue.entries()) {
    const label = `${moment.sourceVideo.split("/").pop()} ${moment.startSeconds.toFixed(1)}-${(moment.startSeconds + moment.durationSeconds).toFixed(1)}s`;
    const result = await analyzeMoment(moment, options.resolve(moment.sourceVideo), options.vision, options.deps);
    if (result.tag) {
      file = upsertTag(file, result.tag);
      if (result.status === "ok") analyzedNow++;
      else failed.push({ id: moment.id, source: moment.sourceVideo, status: result.status, reason: result.problems[result.problems.length - 1] ?? result.status });
      dirty = true;
      await writeJsonAtomic(tagsPath, { ...file, sources: { ...stored.sources, ...fingerprints } });
      const frame = result.tag.frames[0].answers;
      const yes = CUE_NAMES.filter((cue) => frame[cue] === true).join(", ") || "-";
      log(`[${index + 1}/${queue.length}] moment ${moment.id} (${label}): ${result.status}, yes: ${yes}, ${(result.milliseconds / 1000).toFixed(1)} s`);
    } else {
      failed.push({ id: moment.id, source: moment.sourceVideo, status: result.status, reason: result.problems[result.problems.length - 1] ?? result.status });
      log(`[${index + 1}/${queue.length}] moment ${moment.id} (${label}): ${result.status}, left for a retry`);
    }
    if (result.fatal) {
      fatal = result.problems[result.problems.length - 1] ?? "the model is not available";
      log(`Stopping: ${fatal}`);
      break;
    }
  }
  // The file is rewritten only when something changed (a stale source was dropped, or new answers).
  if (!dirty && JSON.stringify(Object.keys(file.tags)) !== JSON.stringify(Object.keys(stored.file.tags))) {
    await writeJsonAtomic(tagsPath, { ...normalizeFile(file), sources: { ...stored.sources, ...fingerprints } });
  }

  const pendingAfter = options.force
    ? pendingBefore - analyzedNow
    : pendingList(moments, file).length;
  const requirements = options.narration ? extractRequirements(options.narration, options.productName ?? "") : undefined;

  // Optional second pass (off unless --second-frames=N): one more frame, only where it can change
  // an answer about a script requirement that is still unmet. First frames are never touched.
  let secondPass: SecondPassSummary | undefined;
  if (options.secondFrames !== undefined && options.secondFrames > 0) {
    const limit = Math.floor(options.secondFrames);
    const alreadyInFile = Object.values(file.tags).reduce((sum, tag) => sum + tag.frames.filter((frame) => frame.role === "confirmation").length, 0);
    secondPass = { limit, alreadyInFile, selected: [], done: 0, failed: [] };
    if (fatal) secondPass.skipped = "the first pass stopped on a fatal error";
    else if (pendingAfter > 0) secondPass.skipped = `${pendingAfter} moment(s) still need their first frame`;
    else if (!requirements) secondPass.skipped = "no script, so there are no requirements to serve";
    else {
      secondPass.selected = selectSecondFrameTargets(requirements, moments, file, labels, {
        limit: limit - alreadyInFile,
        pickSecond: (moment, first) => confirmationFrameSeconds(moment, first),
      });
      const byKey = new Map(moments.map((moment) => [momentKey(moment), moment]));
      for (const [index, target] of secondPass.selected.entries()) {
        const moment = byKey.get(target.key) as MomentRef;
        const label = `moment ${moment.id} at ${target.seconds.toFixed(2)} s`;
        const result = await analyzeMoment(moment, options.resolve(moment.sourceVideo), { ...options.vision, cues: target.cues }, options.deps, "confirmation", target.seconds);
        if (result.status === "ok" && result.tag) {
          file = appendFrame(file, target.key, result.tag.frames[0]);
          secondPass.done++;
          await writeJsonAtomic(tagsPath, { ...file, sources: { ...stored.sources, ...fingerprints } });
          const yes = target.cues.filter((cue) => result.tag?.frames[0].answers[cue] === true).join(", ") || "-";
          log(`[second ${index + 1}/${secondPass.selected.length}] ${label} (${target.reason}): yes: ${yes}, ${(result.milliseconds / 1000).toFixed(1)} s`);
        } else {
          secondPass.failed.push({ id: moment.id, source: moment.sourceVideo, status: result.status, reason: result.problems[result.problems.length - 1] ?? result.status });
          log(`[second ${index + 1}/${secondPass.selected.length}] ${label}: ${result.status}, left for a retry`);
        }
        if (result.fatal) {
          fatal = result.problems[result.problems.length - 1] ?? "the model is not available";
          log(`Stopping: ${fatal}`);
          break;
        }
      }
    }
  }

  let report = buildReport({ moments, file, labels, requirements, cues, model: options.vision.model });
  if (secondPass) report += `\n\n${describeSecondPass(secondPass, moments)}`;
  return {
    ...(secondPass ? { secondPass } : {}),
    totalMoments: moments.length,
    analyzedNow,
    failed,
    ...(fatal ? { fatal } : {}),
    budgetReached: queue.length < pendingBefore && !fatal,
    pendingAfter,
    analyzedTotal: moments.filter((moment) => isAnalyzed(file, moment)).length,
    seconds: (Date.now() - started) / 1000,
    tagsFile: tagsPath,
    report,
  };
}

// --- Report ----------------------------------------------------------------------------------------

function isAnalyzed(file: MomentTagsFile | undefined, moment: MomentRef): boolean {
  const tag = file?.tags[momentKey(moment)];
  return !!tag && tag.frames.some((frame) => Object.values(frame.answers).some((answer) => typeof answer === "boolean"));
}

const pad = (value: string | number, width: number) => String(value).padEnd(width);
const shortName = (source: string) => source.split("/").pop() ?? source;
const range = (m: { startSeconds: number; durationSeconds: number }) => `${m.startSeconds.toFixed(1)}-${(m.startSeconds + m.durationSeconds).toFixed(1)}s`;

export type ReportInput = {
  moments: MomentRef[];
  file: MomentTagsFile | undefined;
  labels: HumanLabel[];
  requirements?: VisualRequirement[];
  cues: CueName[];
  model: string;
};

export function buildReport(input: ReportInput): string {
  const { moments, file, labels, requirements, cues } = input;
  const lines: string[] = [];
  const analyzed = moments.filter((moment) => isAnalyzed(file, moment));
  const total = moments.length;
  const seconds = (list: MomentRef[]) => list.reduce((sum, moment) => sum + moment.durationSeconds, 0);
  const unanalyzed = moments.filter((moment) => !isAnalyzed(file, moment));

  lines.push(`Moment tags (model ${input.model}, cue panel v${PANEL_VERSION})`);
  lines.push(
    `Coverage: ${analyzed.length} of ${total} moments analysed (${total ? Math.round((analyzed.length / total) * 100) : 0}%), ` +
      `${seconds(analyzed).toFixed(1)} s of ${seconds(moments).toFixed(1)} s of footage. ` +
      `Still open: ${unanalyzed.length} (${unanalyzed.filter((m) => m.quiet).length} quiet).`
  );

  lines.push("", "Answers per cue over the analysed moments (the model's own words, not facts):");
  lines.push(`  ${pad("cue", 26)}${pad("trust", 11)}${pad("yes", 5)}${pad("no", 5)}unknown   evidence`);
  for (const cue of cues) {
    let yes = 0;
    let no = 0;
    let unknown = 0;
    const levels: Partial<Record<Level, number>> = {};
    for (const moment of moments) {
      const tag = file?.tags[momentKey(moment)];
      const evidence = cueEvidence(cue, tag, labels.filter((label) => label.key === momentKey(moment)));
      levels[evidence.level] = (levels[evidence.level] ?? 0) + 1;
      if (!isAnalyzed(file, moment)) continue;
      if (evidence.yes > 0) yes++;
      else if (evidence.no > 0) no++;
      else unknown++;
    }
    const interesting = (["verified", "confirmed", "likely", "possible", "unverified", "excluded"] as Level[])
      .filter((level) => levels[level])
      .map((level) => `${level} ${levels[level]}`)
      .join(", ");
    lines.push(`  ${pad(cue, 26)}${pad(getCue(cue).tier, 11)}${pad(yes, 5)}${pad(no, 5)}${pad(unknown, 10)}${interesting || "-"}`);
  }

  if (requirements) {
    const matches = matchRequirements(requirements, moments, file, labels);
    const summary = summarizeMatches(matches, moments, file);
    const need = summarizeRequirements(requirements);
    lines.push("", `Script requirements (${need.sentences} sentences: ${need.needingShot} need a specific shot, ${need.generic} only the product, ${need.nonvisual} cannot be shown):`);
    matches.forEach((match, index) => lines.push(...describeRequirement(requirements[index], match)));
    lines.push(
      "",
      `Open questions: ${summary.unknown.length} requirement(s) unknown because moments are unanalysed, ` +
        `${summary.notFound.length} not found, ${summary.needingHumanLabel.length} need a human label.`
    );
  } else {
    lines.push("", "No script was found, so there are no requirements to match.");
  }
  lines.push(
    "",
    `Human labels loaded: ${labels.length} (${LABELS_FILE} is never changed by this program).`,
    `A label looks like {"key": "<source>|<start>|<duration>", "cue": "button_pressed", "present": true} in a file with {"format": "moment-labels/1", "labels": [...]}.`
  );
  return lines.join("\n");
}

function describeSecondPass(pass: SecondPassSummary, moments: MomentRef[]): string {
  const lines = [`Second frames (limit ${pass.limit} in total, ${pass.alreadyInFile} already in the file):`];
  if (pass.skipped) return [...lines, `  skipped: ${pass.skipped}`].join("\n");
  if (pass.selected.length === 0) return [...lines, "  nothing to do: no unmet requirement has a moment worth another frame"].join("\n");
  const byKey = new Map(moments.map((moment) => [moment.id, moment]));
  for (const target of pass.selected) {
    const moment = byKey.get(target.momentId);
    lines.push(
      `  #${target.momentId} ${moment ? `${shortName(moment.sourceVideo)} ${range(moment)}` : ""} at ${target.seconds.toFixed(2)} s: ${target.reason}, ` +
        `asks ${target.cues.join(", ")} (sentence ${target.sentenceIndexes.map((i) => i + 1).join(", ")}, new time ${target.addedCoverage.toFixed(1)} s)`
    );
  }
  lines.push(`  done ${pass.done}, failed ${pass.failed.length}`);
  return lines.join("\n");
}

function describeRequirement(requirement: VisualRequirement, match: RequirementMatch): string[] {
  const head = `  ${requirement.sentenceIndex + 1}. "${requirement.sentence}"`;
  if (match.status === "not_needed") {
    return [head, `     ${requirement.kind === "nonvisual" ? "cannot be shown: no literal shot needed" : "only the product: any clear product shot fits"}`];
  }
  const cues = requirement.cues.map((entry) => `${entry.cue}${entry.role === "supporting" ? " (hint)" : ""} [${entry.tier}]`).join(" or ");
  const out = [head, `     looking for: ${cues}`];
  const top = match.ranked.filter((moment) => moment.score > 0).slice(0, 3);
  const status =
    match.status === "unknown" ? `unknown (${match.totalMoments - match.analyzedMoments} of ${match.totalMoments} moments not analysed yet)`
    : match.status === "not_found" ? "not found in any analysed moment"
    : match.status === "unverified" ? "unverified: the model said yes, but this cue cannot be trusted"
    : match.status;
  out.push(`     status: ${status}`);
  for (const moment of top) {
    out.push(`       #${moment.id} ${shortName(moment.sourceVideo)} ${range(moment)}${moment.quiet ? " (quiet)" : ""}: ${moment.cue} ${moment.level}`);
  }
  if (match.needsHumanLabel) out.push("     needs a human label to be confirmed");
  return out;
}

// --- Command line --------------------------------------------------------------------------------------

export function parseArguments(argv: string[]): { budget?: number; force: boolean; secondFrames?: number } {
  let budget: number | undefined;
  let force = false;
  let secondFrames: number | undefined;
  for (const argument of argv) {
    if (argument === "--force") force = true;
    else if (argument.startsWith("--second-frames=")) {
      const text = argument.slice("--second-frames=".length);
      const value = Number(text);
      if (text === "" || !Number.isInteger(value) || value < 0) throw new Error(`Invalid second-frames "${text}" (use a whole number, 0 or more)`);
      secondFrames = value;
    } else if (argument.startsWith("--budget=")) {
      const value = Number(argument.slice("--budget=".length));
      if (argument.length === "--budget=".length || !Number.isInteger(value) || value < 0) throw new Error(`Invalid budget "${argument.slice(9)}" (use a whole number, 0 or more)`);
      budget = value;
    } else throw new Error(`Unknown argument: ${argument}`);
  }
  return { ...(budget !== undefined ? { budget } : {}), force, ...(secondFrames !== undefined ? { secondFrames } : {}) };
}

async function main() {
  const { budget, force, secondFrames } = parseArguments(process.argv.slice(2));
  const config = loadConfig();
  let narration: string | undefined;
  try {
    narration = JSON.parse(await readFile(resolveProjectPath(config.media.scriptFile), "utf8"))?.script?.fullNarration;
  } catch {
    narration = undefined;
  }
  const summary = await runTagging({
    analysisDirectory: resolveProjectPath(config.paths.analysisDirectory),
    resolve: resolveProjectPath,
    vision: { model: config.models.vision, ollamaUrl: config.models.ollamaUrl },
    budget,
    force,
    secondFrames,
    narration: typeof narration === "string" ? narration : undefined,
    productName: config.product.name,
    log: (line) => console.log(line),
  });
  console.log(`\n${summary.report}\n`);
  console.log(
    `Analysed now ${summary.analyzedNow}, failed ${summary.failed.length}, still pending ${summary.pendingAfter}` +
      `${summary.budgetReached ? " (budget reached)" : ""}. Time ${summary.seconds.toFixed(1)} s.`
  );
  console.log(`Saved: ${summary.tagsFile}`);
  if (summary.fatal) process.exitCode = 2;
  else if (summary.failed.length > 0 || (summary.secondPass?.failed.length ?? 0) > 0) process.exitCode = 1;
}

void CUES;

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
