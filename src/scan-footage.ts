// Stage T0-c: scan ALL source footage of a product and list its moments.
//
//   PRODUCT_ID=<id> npx tsx src/scan-footage.ts [--force] [--decoder=auto|hardware|software]
//
// Writes two new files next to the other analysis files of the product:
//   footage-scan.json  per-source signals (2 fps motion, brightness, sharpness, picture), cached
//   moments.json       equal windows covering 100% of every source, with priority and flags
// Existing analysis files (candidates, actions, plans) are never touched. No AI is used and the
// result does not depend on SCRIPT_MODE, VIDEO_MODE or VARIANT.

import { mkdir, open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { loadConfig, resolveProjectPath } from "./config";
import {
  QUIET_EVERY,
  QUIET_FRACTION,
  TARGET_WINDOW_SECONDS,
  buildMoments,
  type FootageInput,
  type Moment,
  type Sample,
} from "./footage-scan";
import {
  FRAME_HEIGHT,
  FRAME_WIDTH,
  SAMPLE_FPS,
  hardwareDecoderAvailable,
  probeDuration,
  sampleFrames,
  type Decoder,
  type SamplerOptions,
} from "./footage-sampler";

export const SCAN_FILE = "footage-scan.json";
export const MOMENTS_FILE = "moments.json";
const SCAN_FORMAT = "footage-scan/1";
const MOMENTS_FORMAT = "moments/1";
const HARDWARE_CONCURRENCY = 4;

type SourceScan = {
  fingerprint: string;
  durationSeconds: number;
  decoder: Decoder;
  fallbackReason?: string;
  samples: Sample[];
};

type ScanFile = {
  format: typeof SCAN_FORMAT;
  fps: number;
  frame: { width: number; height: number };
  sources: Record<string, SourceScan>;
};

export type ScanOptions = {
  // Sources as listed in the project configuration (relative paths).
  sources: string[];
  resolve: (source: string) => string;
  analysisDirectory: string;
  decoder?: SamplerOptions["decoder"];
  force?: boolean;
  concurrency?: number;
  ffmpegPath?: string;
  ffprobePath?: string;
  log?: (line: string) => void;
};

export type SourceSummary = {
  sourceVideo: string;
  durationSeconds?: number;
  windows: number;
  decoder?: Decoder;
  cached: boolean;
  seconds: number;
  error?: string;
};

export type ScanSummary = {
  sources: SourceSummary[];
  totalDurationSeconds: number;
  momentCount: number;
  quietCount: number;
  scanned: number;
  cached: number;
  failed: number;
  seconds: number;
  scanFile: string;
  momentsFile: string;
};

// --- Files -----------------------------------------------------------------------------

// Writes through a temporary file and renames it into place, so a crash never leaves a half-written file.
export async function writeJsonAtomic(file: string, data: unknown): Promise<void> {
  const temporary = `${file}.tmp-${process.pid}-${Date.now()}`;
  const handle = await open(temporary, "w");
  try {
    await handle.writeFile(`${JSON.stringify(data)}\n`, "utf8");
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

type Existing<T> =
  | { status: "missing" }
  | { status: "ok"; data: T }
  | { status: "corrupt" }
  | { status: "foreign" };

// Reads one of our own files. Valid JSON in another format is "foreign": it is never overwritten.
async function readOwn<T extends { format: string }>(file: string, format: string): Promise<Existing<T>> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" };
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { status: "corrupt" };
  }
  if (!parsed || typeof parsed !== "object" || (parsed as { format?: unknown }).format !== format) {
    return { status: "foreign" };
  }
  return { status: "ok", data: parsed as T };
}

// Removes temporary files left behind by an interrupted run.
async function removeStaleTemporaries(directory: string): Promise<void> {
  for (const name of await readdir(directory)) {
    if (/^(footage-scan|moments)\.json\.tmp-/.test(name)) await rm(path.join(directory, name), { force: true });
  }
}

const fingerprintOf = (size: number, mtimeMs: number) => `${size}:${Math.round(mtimeMs)}`;

export async function chooseConcurrency(
  mode: SamplerOptions["decoder"] = "auto",
  requested?: number,
  ffmpegPath = "ffmpeg"
): Promise<number> {
  if (requested && requested > 0) return Math.floor(requested);
  if (mode === "software") return 1;
  // Hardware decoding is light on the CPU, so several files can run at once; software decoding
  // already uses every core.
  return (await hardwareDecoderAvailable("videotoolbox", ffmpegPath)) ? HARDWARE_CONCURRENCY : 1;
}

// --- Scan ------------------------------------------------------------------------------

export async function runScan(options: ScanOptions): Promise<ScanSummary> {
  const started = Date.now();
  const log = options.log ?? (() => undefined);
  const directory = options.analysisDirectory;
  const scanPath = path.join(directory, SCAN_FILE);
  const momentsPath = path.join(directory, MOMENTS_FILE);
  await mkdir(directory, { recursive: true });
  await removeStaleTemporaries(directory);

  // Never overwrite a file we do not own; set a damaged one of ours aside.
  const momentsExisting = await readOwn<{ format: string }>(momentsPath, MOMENTS_FORMAT);
  if (momentsExisting.status === "foreign") {
    throw new Error(`Refusing to overwrite ${momentsPath}: it is not a moments file written by this scanner.`);
  }
  const scanExisting = await readOwn<ScanFile>(scanPath, SCAN_FORMAT);
  if (scanExisting.status === "foreign") {
    throw new Error(`Refusing to overwrite ${scanPath}: it is not a footage scan written by this scanner.`);
  }
  let previous: ScanFile | undefined;
  if (scanExisting.status === "corrupt") {
    await rename(scanPath, `${scanPath}.corrupt-${Date.now()}`);
    log(`Damaged ${SCAN_FILE} moved aside; scanning again.`);
  } else if (scanExisting.status === "ok") {
    previous = scanExisting.data;
  }
  const compatible =
    previous && previous.fps === SAMPLE_FPS && previous.frame?.width === FRAME_WIDTH && previous.frame?.height === FRAME_HEIGHT;

  const scan: ScanFile = {
    format: SCAN_FORMAT,
    fps: SAMPLE_FPS,
    frame: { width: FRAME_WIDTH, height: FRAME_HEIGHT },
    sources: {},
  };
  const summaries = new Map<string, SourceSummary>();
  const queue: Array<{ source: string; fingerprint: string }> = [];

  for (const source of options.sources) {
    let fingerprint = "";
    try {
      const info = await stat(options.resolve(source));
      fingerprint = fingerprintOf(info.size, info.mtimeMs);
    } catch {
      summaries.set(source, { sourceVideo: source, windows: 0, cached: false, seconds: 0, error: "file not found" });
      continue;
    }
    const cachedEntry = compatible && !options.force ? previous?.sources[source] : undefined;
    if (cachedEntry && cachedEntry.fingerprint === fingerprint && cachedEntry.samples?.length > 0) {
      scan.sources[source] = cachedEntry;
      summaries.set(source, {
        sourceVideo: source,
        durationSeconds: cachedEntry.durationSeconds,
        windows: 0,
        decoder: cachedEntry.decoder,
        cached: true,
        seconds: 0,
      });
    } else {
      queue.push({ source, fingerprint });
    }
  }

  // Progress is saved after every source, so an interrupted run resumes where it stopped.
  let saving: Promise<void> = Promise.resolve();
  // Sources are always written in the order of the configuration, whichever finished first,
  // so the same footage gives the same file bytes.
  const ordered = (file: ScanFile): ScanFile => {
    const known = options.sources.filter((source) => file.sources[source]);
    const others = Object.keys(file.sources).filter((source) => !options.sources.includes(source));
    return { ...file, sources: Object.fromEntries([...known, ...others].map((source) => [source, file.sources[source]])) };
  };
  const save = () => {
    saving = saving.then(() => writeJsonAtomic(scanPath, ordered(scan)));
    return saving;
  };

  const concurrency = await chooseConcurrency(options.decoder, options.concurrency, options.ffmpegPath);
  let next = 0;
  let done = 0;
  const failedDurations = new Map<string, number>();
  const total = queue.length;

  const worker = async () => {
    while (next < queue.length) {
      const job = queue[next++];
      const t0 = Date.now();
      try {
        const result = await sampleFrames(options.resolve(job.source), {
          decoder: options.decoder,
          ffmpegPath: options.ffmpegPath,
          ffprobePath: options.ffprobePath,
        });
        scan.sources[job.source] = {
          fingerprint: job.fingerprint,
          durationSeconds: result.durationSeconds,
          decoder: result.decoder,
          ...(result.fallbackReason ? { fallbackReason: result.fallbackReason } : {}),
          samples: result.samples,
        };
        summaries.set(job.source, {
          sourceVideo: job.source,
          durationSeconds: result.durationSeconds,
          windows: 0,
          decoder: result.decoder,
          cached: false,
          seconds: (Date.now() - t0) / 1000,
        });
        await save();
        log(`[${++done}/${total}] ${job.source}: ${result.samples.length} frames, ${result.decoder}${result.fallbackReason ? " (fallback)" : ""}, ${((Date.now() - t0) / 1000).toFixed(1)} s`);
      } catch (error) {
        const message = (error as Error).message;
        // The windows still cover the whole timeline when the length is known.
        try {
          failedDurations.set(job.source, await probeDuration(options.resolve(job.source), options.ffprobePath));
        } catch {
          // length unknown: this source cannot be listed
        }
        summaries.set(job.source, {
          sourceVideo: job.source,
          durationSeconds: failedDurations.get(job.source),
          windows: 0,
          cached: false,
          seconds: (Date.now() - t0) / 1000,
          error: message,
        });
        log(`[${++done}/${total}] ${job.source}: FAILED ${message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(queue.length, 1)) }, worker));
  // Nothing was scanned: rewrite the file only if it has to change (for example a source was removed).
  if (queue.length === 0 && JSON.stringify(previous && ordered(previous)) !== JSON.stringify(ordered(scan))) await save();
  await saving;

  // Moments for every source whose length is known, in the order of the configuration.
  const inputs: FootageInput[] = [];
  for (const source of options.sources) {
    const scanned = scan.sources[source];
    if (scanned) inputs.push({ sourceVideo: source, durationSeconds: scanned.durationSeconds, samples: scanned.samples });
    else if (failedDurations.has(source)) {
      inputs.push({ sourceVideo: source, durationSeconds: failedDurations.get(source) as number, samples: [] });
    }
  }
  const moments: Moment[] = buildMoments(inputs);

  // Safety check: the windows of each source must add up to its whole length.
  for (const input of inputs) {
    const own = moments.filter((moment) => moment.sourceVideo === input.sourceVideo);
    const covered = own.reduce((sum, moment) => sum + moment.durationSeconds, 0);
    if (Math.abs(covered - input.durationSeconds) > 0.003) {
      throw new Error(`Windows of ${input.sourceVideo} cover ${covered.toFixed(3)} s of ${input.durationSeconds.toFixed(3)} s`);
    }
    const summary = summaries.get(input.sourceVideo);
    if (summary) summary.windows = own.length;
  }

  const sourceSummaries = options.sources.map((source) => summaries.get(source) as SourceSummary);
  const momentsData = {
    format: MOMENTS_FORMAT,
    windowSeconds: TARGET_WINDOW_SECONDS,
    quiet: { fraction: QUIET_FRACTION, every: QUIET_EVERY },
    sources: sourceSummaries.map((summary) => ({
      sourceVideo: summary.sourceVideo,
      durationSeconds: summary.durationSeconds,
      windows: summary.windows,
      decoder: summary.decoder,
      ...(summary.error ? { error: summary.error } : {}),
    })),
    moments,
  };
  const unchanged =
    momentsExisting.status === "ok" && JSON.stringify(momentsExisting.data) === JSON.stringify(JSON.parse(JSON.stringify(momentsData)));
  if (!unchanged) await writeJsonAtomic(momentsPath, momentsData);

  return {
    sources: sourceSummaries,
    totalDurationSeconds: inputs.reduce((sum, input) => sum + input.durationSeconds, 0),
    momentCount: moments.length,
    quietCount: moments.filter((moment) => moment.quiet).length,
    scanned: sourceSummaries.filter((s) => !s.cached && !s.error).length,
    cached: sourceSummaries.filter((s) => s.cached).length,
    failed: sourceSummaries.filter((s) => s.error).length,
    seconds: (Date.now() - started) / 1000,
    scanFile: scanPath,
    momentsFile: momentsPath,
  };
}

// --- Command line ------------------------------------------------------------------------

export function parseArguments(argv: string[], env: NodeJS.ProcessEnv = process.env) {
  let force = false;
  let decoder: SamplerOptions["decoder"] = (env.SCAN_DECODER as SamplerOptions["decoder"]) || "auto";
  for (const argument of argv) {
    if (argument === "--force") force = true;
    else if (argument.startsWith("--decoder=")) decoder = argument.slice("--decoder=".length) as SamplerOptions["decoder"];
    else throw new Error(`Unknown argument: ${argument}`);
  }
  if (!["auto", "hardware", "software"].includes(decoder as string)) {
    throw new Error(`Invalid decoder "${decoder}" (allowed: auto, hardware, software)`);
  }
  return { force, decoder };
}

async function main() {
  const { force, decoder } = parseArguments(process.argv.slice(2));
  const config = loadConfig();
  const summary = await runScan({
    sources: config.media.sourceVideos,
    resolve: resolveProjectPath,
    analysisDirectory: resolveProjectPath(config.paths.analysisDirectory),
    decoder,
    force,
    log: (line) => console.log(line),
  });

  console.log(`\nProduct: ${config.product.name}`);
  console.table(
    summary.sources.map((source) => ({
      source: path.basename(source.sourceVideo),
      seconds: source.durationSeconds?.toFixed(1) ?? "-",
      windows: source.windows,
      decoder: source.decoder ?? "-",
      cached: source.cached ? "yes" : "no",
      error: source.error ? "yes" : "",
    }))
  );
  console.log(
    `Footage ${summary.totalDurationSeconds.toFixed(1)} s covered by ${summary.momentCount} windows ` +
      `(${summary.quietCount} quiet). Scanned ${summary.scanned}, cached ${summary.cached}, failed ${summary.failed}. ` +
      `Time ${summary.seconds.toFixed(1)} s.`
  );
  console.log(`Saved: ${summary.scanFile}\nSaved: ${summary.momentsFile}`);
  if (summary.failed > 0) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
