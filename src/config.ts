
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

export type ScriptMode = "new" | "rewrite" | "new-angle";
export type VideoMode = "voiceover" | "music-only";

export type RunSettings = {
  scriptMode: ScriptMode;
  videoMode: VideoMode;
  // Output variant name. Only VARIANT decides where variant files go.
  variant?: string;
};

export type ProjectConfig = {
  project: {
    id: string;
    name: string;
  };
  product: {
    name: string;
    description: string;
    features: string[];
    targetAudience: string;
  };
  media: {
    sourceVideos: string[];
    scriptFile: string;
    voiceFile: string;
    outputVideo: string;
    // Edit plan location (config only for now; planner/render still use their own path).
    planFile: string;
  };
  run: RunSettings;
  models: {
    text: string;
    vision: string;
    ollamaUrl: string;
  };
  voice: {
    provider: string;
    voiceId: string;
    speed: number;
    // How the voiced sentences are joined. Either plain joining with a silence of sentenceGapSeconds
    // (0.01 s when nothing is set), or the approved post-processing: silence at the edges of every
    // sentence is trimmed to edgeSilenceMs and neighbours are crossfaded for crossfadeMs. The two are
    // alternatives: trimming and crossfading already decide the silence between sentences.
    sentenceGapSeconds?: number;
    edgeSilenceMs?: number;
    crossfadeMs?: number;
    // Pocket TTS ends sentences with a quiet tail; this 16-bit level is what counts as silence when trimming (Kokoro keeps its default).
    silenceThresholdPcm?: number;
    // The settings used instead of the above when VOICE_PROVIDER=kokoro is set (explicit fallback to the earlier voice).
    fallback?: Omit<ProjectConfig["voice"], "fallback">;
    // Optional ElevenLabs provider (only used with VOICE_PROVIDER=elevenlabs). The API key is never kept in the config:
    // it is read from ELEVENLABS_API_KEY (local .env file). The voice ID can also come from ELEVENLABS_VOICE_ID.
    elevenlabs?: { voiceId?: string; modelId?: string; stability?: number; similarityBoost?: number; style?: number; maxPauseSeconds?: number; voices?: Record<string, string>; voiceSettings?: Record<string, { stability?: number; similarityBoost?: number; style?: number; speed?: number }> };
    // The settings used instead of the above when VOICE_PROVIDER=pocket is set (Pocket TTS azelma, the offline voice).
    pocket?: Omit<ProjectConfig["voice"], "fallback" | "pocket" | "elevenlabs">;
  };
  editing: {
    format: string;
    resolution: {
      width: number;
      height: number;
    };
    targetDurationSeconds: number;
    clipDurationSeconds: {
      min: number;
      max: number;
    };
    playbackSpeed: {
      normal: number;
      minimum: number;
      maximum: number;
    };
    requireProductVisible: boolean;
    avoidRepeatedShots: boolean;
    matchVisualsToNarration: boolean;
    // Optional limits for "identical" and "looks alike" shots (see shot-similarity.ts); defaults are used when absent.
    similarity?: Record<string, number>;
  };
  paths: {
    framesDirectory: string;
    analysisDirectory: string;
    outputDirectory: string;
  };
};

function selectedProduct(): string | undefined {
  const product = process.env.PRODUCT_ID?.trim();

  if (!product) return undefined;

  if (!/^[a-zA-Z0-9_-]+$/.test(product)) {
    throw new Error(`Invalid PRODUCT_ID: ${product}`);
  }

  return product;
}

// Sections of product.txt that are instructions for the writer, not product facts.
// Deliberately narrow: a plain "Requirements:" can be a real specification.
const WRITER_SECTION_HEADER =
  /^(?:(?:content|script|writing|copy)\s+(?:requirements|instructions|notes)|writer\s+notes)\s*:?\s*$/i;
const SECTION_HEADER = /^[^:]{1,60}:\s*$/;

// Removes writer-instruction sections (from their header to the next "Header:" line or the end).
export function stripWriterNotes(text: string): string {
  const kept: string[] = [];
  let skipping = false;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (WRITER_SECTION_HEADER.test(trimmed)) {
      skipping = true;
      continue;
    }
    if (skipping && SECTION_HEADER.test(trimmed)) skipping = false;
    if (!skipping) kept.push(line);
  }
  return kept.join("\n").trim();
}

const SCRIPT_MODES: ScriptMode[] = ["new", "rewrite", "new-angle"];
const VIDEO_MODES: VideoMode[] = ["voiceover", "music-only"];

function selectedRunSettings(productId: string | undefined): RunSettings {
  const rawScript = process.env.SCRIPT_MODE?.trim() || "new";
  const rawVideo = process.env.VIDEO_MODE?.trim() || "voiceover";
  const variant = process.env.VARIANT?.trim() || undefined;

  if (!SCRIPT_MODES.includes(rawScript as ScriptMode)) {
    throw new Error(`Invalid SCRIPT_MODE: ${rawScript} (allowed: ${SCRIPT_MODES.join(", ")})`);
  }
  if (!VIDEO_MODES.includes(rawVideo as VideoMode)) {
    throw new Error(`Invalid VIDEO_MODE: ${rawVideo} (allowed: ${VIDEO_MODES.join(", ")})`);
  }
  const scriptMode = rawScript as ScriptMode;
  const videoMode = rawVideo as VideoMode;

  if (variant !== undefined) {
    if (!/^[a-zA-Z0-9_-]+$/.test(variant)) {
      throw new Error(`Invalid VARIANT: ${variant}`);
    }
    if (!productId) {
      throw new Error("VARIANT requires PRODUCT_ID");
    }
  }

  // Modes never choose paths themselves; they only refuse to run without a
  // variant, so they cannot overwrite the main script, voice or edit plan.
  if (scriptMode !== "new" && !variant) {
    throw new Error(`SCRIPT_MODE=${scriptMode} requires VARIANT (the main script must not be overwritten)`);
  }
  if (videoMode !== "voiceover" && !variant) {
    throw new Error(`VIDEO_MODE=${videoMode} requires VARIANT (the main edit plan must not be overwritten)`);
  }

  return { scriptMode, videoMode, variant };
}

function readDotEnvValue(directory: string, key: string): string | undefined {
  const envFile = path.join(directory, ".env");
  if (!existsSync(envFile)) return undefined;
  for (const rawLine of readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const eq = line.indexOf("=");
    if (line.slice(0, eq).trim() !== key) continue;
    const value = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    return value || undefined;
  }
  return undefined;
}

export function loadConfig(
  configPath = "project.config.json"
): ProjectConfig {
  const absolutePath = path.resolve(configPath);
  const configDir = path.dirname(absolutePath);

  const config = JSON.parse(
    readFileSync(absolutePath, "utf8")
  ) as ProjectConfig;

  const envElevenVoiceId =
    process.env.ELEVENLABS_VOICE_ID?.trim() ||
    readDotEnvValue(configDir, "ELEVENLABS_VOICE_ID");

  // VOICE_PROVIDER=kokoro explicitly switches to the fallback voice settings (Kokoro af_heart).
  const requestedProvider = process.env.VOICE_PROVIDER?.trim();
  if (requestedProvider) {
    if (requestedProvider !== "kokoro" && requestedProvider !== "elevenlabs" && requestedProvider !== "pocket") throw new Error(`Invalid VOICE_PROVIDER "${requestedProvider}" (use "elevenlabs", "pocket" or "kokoro")`);
    if (requestedProvider === "pocket") {
      if (!config.voice.pocket) throw new Error("VOICE_PROVIDER=pocket needs voice.pocket in the config");
      config.voice = { ...config.voice.pocket };
    } else if (requestedProvider === "kokoro") {
      if (!config.voice.fallback) throw new Error("VOICE_PROVIDER=kokoro needs voice.fallback in the config");
      config.voice = { ...config.voice.fallback };
    } else {
      const eleven = { ...config.voice.elevenlabs };
      const voiceId = envElevenVoiceId || eleven.voiceId?.trim();
      if (!voiceId) throw new Error("VOICE_PROVIDER=elevenlabs needs a voice ID: set voice.elevenlabs.voiceId in the config or ELEVENLABS_VOICE_ID");
      // Same approved sentence joining as the other voices (Pocket values); sentence times still come from the written WAV.
      config.voice = { provider: "elevenlabs", voiceId, speed: 1, edgeSilenceMs: 40, crossfadeMs: 20, silenceThresholdPcm: 60, elevenlabs: eleven };
    }
  } else if (config.voice.provider === "elevenlabs" && envElevenVoiceId) {
    config.voice = { ...config.voice, voiceId: envElevenVoiceId };
  }

  const productId = selectedProduct();
  const run = selectedRunSettings(productId);

  if (productId) {
    const productDirectory = path.resolve(
      path.dirname(absolutePath),
      "products",
      productId
    );

    const descriptionFile = path.join(
      productDirectory,
      "product.txt"
    );

    const videoDirectory = path.join(
      productDirectory,
      "videos"
    );

    if (!existsSync(descriptionFile)) {
      throw new Error(
        `Product description not found: ${descriptionFile}`
      );
    }

    if (!existsSync(videoDirectory)) {
      throw new Error(
        `Product video directory not found: ${videoDirectory}`
      );
    }

    const description = stripWriterNotes(
      readFileSync(descriptionFile, "utf8").trim()
    );

    const videos = readdirSync(videoDirectory)
      .filter((file) => /\.(mp4|mov|m4v)$/i.test(file))
      .sort()
      .map((file) =>
        path.relative(
          path.dirname(absolutePath),
          path.join(videoDirectory, file)
        )
      );

    const productName =
      description.match(/^Product name:\s*(.+)$/im)?.[1]?.trim() ||
      productId;

    config.project = {
      id: productId,
      name: productName
    };

    config.product = {
      name: productName,
      description,
     features: description
  .split("\n")
  .map((line) => line.trim())
  .filter((line) =>
    Boolean(line) &&
    !/^Product name:/i.test(line) &&
    !/^Product description:/i.test(line)
  ),
      targetAudience: "TikTok Shop shoppers"
    };

    config.media = {
      sourceVideos: videos,
      scriptFile: `products/${productId}/output/script.json`,
      voiceFile: `products/${productId}/output/voice.wav`,
      outputVideo: `products/${productId}/output/final.mp4`,
      planFile: `products/${productId}/analysis/${productId}/smart-edit-plan.json`
    };

    config.paths = {
      framesDirectory: `products/${productId}/frames`,
      analysisDirectory: `products/${productId}/analysis`,
      outputDirectory: `products/${productId}/output`
    };

    // A variant gets its own folder for everything it produces. Inputs
    // (candidates, action analysis) stay shared with the main product.
    if (run.variant) {
      const variantDirectory = `products/${productId}/output/variants/${run.variant}`;
      config.media.scriptFile = `${variantDirectory}/script.json`;
      config.media.voiceFile = `${variantDirectory}/voice.wav`;
      config.media.outputVideo = `${variantDirectory}/final.mp4`;
      config.media.planFile = `${variantDirectory}/smart-edit-plan.json`;
    }
  }

  config.run = run;
  config.media.planFile ??= path.join(
    config.paths.analysisDirectory,
    config.project.id,
    "smart-edit-plan.json"
  );

  if (!config.project?.id?.trim()) {
    throw new Error("Missing project.id");
  }

  if (!config.product?.name?.trim()) {
    throw new Error("Missing product.name");
  }

  if (
    !Array.isArray(config.media?.sourceVideos) ||
    config.media.sourceVideos.length === 0
  ) {
    throw new Error("At least one source video is required");
  }

  const clipDuration = config.editing?.clipDurationSeconds;

  if (
    !clipDuration ||
    !Number.isFinite(clipDuration.min) ||
    !Number.isFinite(clipDuration.max) ||
    clipDuration.min <= 0 ||
    clipDuration.max < clipDuration.min
  ) {
    throw new Error("Invalid clip duration settings");
  }

  const playbackSpeed = config.editing?.playbackSpeed;

  if (
    !playbackSpeed ||
    !Number.isFinite(playbackSpeed.normal) ||
    !Number.isFinite(playbackSpeed.minimum) ||
    !Number.isFinite(playbackSpeed.maximum) ||
    playbackSpeed.minimum <= 0 ||
    playbackSpeed.maximum < playbackSpeed.minimum ||
    playbackSpeed.normal < playbackSpeed.minimum ||
    playbackSpeed.normal > playbackSpeed.maximum
  ) {
    throw new Error("Invalid playback speed settings");
  }

  const similarity = config.editing?.similarity;
  if (similarity !== undefined) {
    const known = ["identicalBelow", "duplicateBelow", "continuousBelow", "similarBelow", "nearGapSeconds", "takeGapSeconds"];
    if (
      typeof similarity !== "object" ||
      similarity === null ||
      Object.entries(similarity).some(([key, value]) => !known.includes(key) || typeof value !== "number" || !Number.isFinite(value) || value < 0)
    ) {
      throw new Error(`Invalid editing.similarity (use non-negative numbers named ${known.join(", ")})`);
    }
  }

  if (config.voice?.provider !== "kokoro" && config.voice?.provider !== "pocket" && config.voice?.provider !== "elevenlabs") {
    throw new Error('Invalid voice.provider (use "kokoro", "pocket" or "elevenlabs")');
  }
  const threshold = config.voice.silenceThresholdPcm;
  if (threshold !== undefined && (!Number.isInteger(threshold) || threshold < 1 || threshold > 2000)) {
    throw new Error("Invalid voice.silenceThresholdPcm (use a whole number from 1 to 2000)");
  }

  const gap = config.voice?.sentenceGapSeconds;
  if (gap !== undefined && (!Number.isFinite(gap) || gap < 0 || gap > 1)) {
    throw new Error("Invalid voice.sentenceGapSeconds (use 0 to 1 second)");
  }

  const edge = config.voice?.edgeSilenceMs;
  const crossfade = config.voice?.crossfadeMs;
  if (edge !== undefined && (!Number.isInteger(edge) || edge < 0 || edge > 1000)) {
    throw new Error("Invalid voice.edgeSilenceMs (use a whole number of milliseconds, 0 to 1000)");
  }
  if (crossfade !== undefined && (!Number.isInteger(crossfade) || crossfade < 0 || crossfade > 1000)) {
    throw new Error("Invalid voice.crossfadeMs (use a whole number of milliseconds, 0 to 1000)");
  }
  if (crossfade !== undefined && edge === undefined) {
    throw new Error("voice.crossfadeMs needs voice.edgeSilenceMs");
  }
  if (edge !== undefined && crossfade !== undefined && crossfade > edge) {
    throw new Error("voice.crossfadeMs must not be longer than voice.edgeSilenceMs");
  }
  if (edge !== undefined && gap !== undefined && gap > 0) {
    throw new Error("voice.sentenceGapSeconds cannot be combined with voice.edgeSilenceMs: trimming and crossfading already decide the silence between sentences");
  }

  return config;
}

export function resolveProjectPath(
  filePath: string,
  configPath = "project.config.json"
): string {
  return path.resolve(
    path.dirname(path.resolve(configPath)),
    filePath
  );
}

export type VoiceJoin = { mode: "gap"; gapSeconds: number } | { mode: "crossfade"; edgeSilenceMs: number; crossfadeMs: number };

// How generate-voice.py must join the sentences (validated in loadConfig): the approved trimming and
// crossfade when edgeSilenceMs is set, otherwise the plain silence of sentenceGapSeconds (0.01 s by default).
export function voiceJoin(voice: Pick<ProjectConfig["voice"], "sentenceGapSeconds" | "edgeSilenceMs" | "crossfadeMs">): VoiceJoin {
  if (voice.edgeSilenceMs !== undefined) return { mode: "crossfade", edgeSilenceMs: voice.edgeSilenceMs, crossfadeMs: voice.crossfadeMs ?? 0 };
  return { mode: "gap", gapSeconds: voice.sentenceGapSeconds ?? 0.01 };
}

// The arguments that tell generate-voice.py how to join the sentences.
export function voiceJoinArguments(join: VoiceJoin): string[] {
  return join.mode === "crossfade"
    ? ["--edge-ms", String(join.edgeSilenceMs), "--crossfade-ms", String(join.crossfadeMs)]
    : ["--gap", String(join.gapSeconds)];
}

export type VoiceEngine = { label: string; python: string; arguments: string[] };

// Which Python environment and engine arguments generate-voice.py needs for the configured voice.
// Kokoro gets no extra arguments (its defaults are unchanged); Pocket TTS lives in its own environment.
export function voiceEngine(voice: Pick<ProjectConfig["voice"], "provider" | "silenceThresholdPcm" | "voiceId"> & { elevenlabs?: ProjectConfig["voice"]["elevenlabs"] }): VoiceEngine {
  if (voice.provider === "elevenlabs") {
    // Settings written for one voice ID (voice.elevenlabs.voiceSettings) apply to that voice only.
    const eleven = { ...(voice.elevenlabs ?? {}), ...((voice.voiceId && voice.elevenlabs?.voiceSettings?.[voice.voiceId]) || {}) };
    return {
      label: "ElevenLabs",
      python: ".venv/bin/python",
      arguments: [
        "--engine", "elevenlabs", "--el-continuous",
        ...(eleven.maxPauseSeconds !== undefined ? ["--el-max-pause", String(eleven.maxPauseSeconds)] : []),
        "--el-model", eleven.modelId?.trim() || "eleven_multilingual_v2",
        ...(eleven.stability !== undefined ? ["--el-stability", String(eleven.stability)] : []),
        ...(eleven.similarityBoost !== undefined ? ["--el-similarity", String(eleven.similarityBoost)] : []),
        ...(eleven.style !== undefined ? ["--el-style", String(eleven.style)] : []),
        ...(eleven.speed !== undefined ? ["--el-speed", String(eleven.speed)] : []),
        ...(voice.silenceThresholdPcm !== undefined ? ["--silence-threshold", String(voice.silenceThresholdPcm)] : [])
      ]
    };
  }
  if (voice.provider === "pocket") {
    return {
      label: "Pocket TTS",
      python: ".venv-pocket-tts/bin/python",
      arguments: ["--engine", "pocket", ...(voice.silenceThresholdPcm !== undefined ? ["--silence-threshold", String(voice.silenceThresholdPcm)] : [])]
    };
  }
  return { label: "Kokoro", python: ".venv/bin/python", arguments: [] };
}
