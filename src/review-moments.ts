// E1: a read-only review queue for a script. It writes nothing.
//
//   PRODUCT_ID=<id> [VARIANT=<name>] npx tsx src/review-moments.ts [--limit=N] [--json]
//
// Shows which sentences of the script have no confirmed footage, the windows worth a look, and a
// ready-to-edit label for each. Human labels stay optional: answering the queue only makes future
// plans better, and nothing requires it. Reads the variant's (or the product's) script.json,
// analysis/moments.json, moment-tags.json (and the variant's moment-tags.extra.json) and
// moment-labels.json (version 1 or 2).

import { readFile } from "node:fs/promises";
import path from "node:path";
import { loadConfig, resolveProjectPath } from "./config";
import { applyFootageLabels, parseFootageLabels, statFingerprints } from "./footage-labels";
import { mergeSupplementalTags } from "./moment-plan";
import { parseMoments } from "./create-moment-edit-plan";
import { parseTagsFile, type MomentTagsFile } from "./moment-tags";
import { buildReviewQueue, formatReviewQueue, type ReviewQueue } from "./review-queue";

export type ReviewRunOptions = {
  productName: string;
  scriptFile: string;
  analysisDirectory: string;
  extraTagsFile?: string;
  resolveSource?: (source: string) => string;
  candidatesPerItem?: number;
};

export type ReviewRunResult = { queue: ReviewQueue; text: string; warnings: string[] };

async function readJson(file: string): Promise<unknown | undefined> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`${file} could not be read: ${(error as Error).message}`);
  }
}

export async function runReview(options: ReviewRunOptions): Promise<ReviewRunResult> {
  const warnings: string[] = [];
  const script = (await readJson(options.scriptFile)) as { script?: { fullNarration?: unknown } } | undefined;
  if (!script) throw new Error(`Script not found: ${options.scriptFile}`);
  const narration = script.script?.fullNarration;
  if (typeof narration !== "string" || !narration.trim()) throw new Error("Missing script.fullNarration");

  const momentsFile = path.join(options.analysisDirectory, "moments.json");
  const rawMoments = await readJson(momentsFile);
  if (!rawMoments) throw new Error(`${momentsFile} not found. Run the footage scan first: PRODUCT_ID=<id> npx tsx src/scan-footage.ts`);
  const { moments } = parseMoments(rawMoments, momentsFile);

  let tags: MomentTagsFile | undefined;
  const rawTags = await readJson(path.join(options.analysisDirectory, "moment-tags.json"));
  if (rawTags !== undefined) {
    const parsed = parseTagsFile(rawTags);
    if (parsed.status === "ok") tags = parsed.file;
    else warnings.push(`moment-tags.json ignored: ${parsed.reason}`);
  } else warnings.push("No moment-tags.json: no automatic evidence yet, so every visual requirement is listed.");
  if (options.extraTagsFile) {
    const rawExtra = await readJson(options.extraTagsFile);
    if (rawExtra !== undefined) {
      const parsed = parseTagsFile(rawExtra);
      if (parsed.status === "ok") {
        const merged = mergeSupplementalTags(tags, parsed.file);
        tags = merged.merged;
        warnings.push(...merged.warnings);
      } else warnings.push(`${options.extraTagsFile} ignored: ${parsed.reason}`);
    }
  }

  const sources = [...new Set(moments.map((moment) => moment.sourceVideo))];
  const fingerprints = options.resolveSource ? await statFingerprints(sources, options.resolveSource) : {};
  let humanLabels: ReturnType<typeof applyFootageLabels>["humanLabels"] = [];
  const rawLabels = await readJson(path.join(options.analysisDirectory, "moment-labels.json"));
  if (rawLabels !== undefined) {
    const parsed = parseFootageLabels(rawLabels);
    warnings.push(...parsed.problems);
    const applied = applyFootageLabels(parsed.labels, moments, fingerprints);
    humanLabels = applied.humanLabels;
    warnings.push(...applied.warnings);
  }

  const queue = buildReviewQueue({
    narration,
    productName: options.productName,
    moments,
    tags,
    labels: humanLabels,
    fingerprints,
    resolveSource: options.resolveSource,
    candidatesPerItem: options.candidatesPerItem,
  });
  const text = [formatReviewQueue(queue), ...(warnings.length ? ["", "Notes:", ...warnings.map((warning) => `  - ${warning}`)] : [])].join("\n");
  return { queue, text, warnings };
}

export function parseReviewArguments(argv: string[]): { limit?: number; json: boolean } {
  let limit: number | undefined;
  let json = false;
  for (const argument of argv) {
    if (argument === "--json") json = true;
    else if (argument.startsWith("--limit=")) {
      const value = Number(argument.slice("--limit=".length));
      if (argument.length === "--limit=".length || !Number.isInteger(value) || value < 1) throw new Error(`Invalid limit "${argument.slice(8)}" (use a whole number, 1 or more)`);
      limit = value;
    } else throw new Error(`Unknown argument: ${argument}`);
  }
  return { ...(limit !== undefined ? { limit } : {}), json };
}

async function main() {
  const { limit, json } = parseReviewArguments(process.argv.slice(2));
  const config = loadConfig();
  const result = await runReview({
    productName: config.product.name,
    scriptFile: resolveProjectPath(config.media.scriptFile),
    analysisDirectory: resolveProjectPath(config.paths.analysisDirectory),
    extraTagsFile: path.join(path.dirname(resolveProjectPath(config.media.planFile)), "moment-tags.extra.json"),
    resolveSource: resolveProjectPath,
    candidatesPerItem: limit,
  });
  console.log(json ? JSON.stringify(result.queue, null, 2) : result.text);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
