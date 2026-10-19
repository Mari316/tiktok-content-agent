
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";
import { loadConfig, resolveProjectPath } from "./config";

type AnalyzedClip = {
  id: number;
  sourceVideo: string;
  startSeconds: number;
  durationSeconds: number;
  action: string;
  cameraMovement?: string;
  productVisibility: string;
  editingValue: string;
  suggestedNarrationKeywords?: string[];
};

type VisibilityResult = {
  id: number;
  sourceVideo: string;
  startSeconds: number;
  durationSeconds: number;
  approved: boolean;
};

type PlannedClip = {
  sourceVideo: string;
  sourceStartSeconds: number;
  durationSeconds: number;
  outputDurationSeconds: number;
  playbackSpeed: number;
  action: string;
  narration: string;
};

type Ranking = {
  clipId: number;
  score: number;
};

const config = loadConfig();

const MIN_SPEED = config.editing.playbackSpeed.minimum;
const NORMAL_SPEED = config.editing.playbackSpeed.normal;
const MIN_DURATION = config.editing.clipDurationSeconds.min;
const MAX_DURATION = config.editing.clipDurationSeconds.max;

function run(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args);

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (data) => {
      stdout += data.toString();
    });

    child.stderr.on("data", (data) => {
      stderr += data.toString();
    });

    child.on("error", reject);

    child.on("close", (code) => {
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(`${command}: ${stderr}`));
    });
  });
}

async function getAudioDuration(file: string): Promise<number> {
  const result = await run("ffprobe", [
    "-v", "error",
    "-show_entries", "format=duration",
    "-of", "default=noprint_wrappers=1:nokey=1",
    file,
  ]);

  const duration = Number(result);

  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error("Invalid audio duration");
  }

  return duration;
}

function splitNarration(text: string): string[] {
  return (
    text.match(/[^.!?]+[.!?]*/g)
      ?.map((part) => part.trim())
      .filter(Boolean) ?? []
  );
}

function countWords(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

function tokenize(text: string): Set<string> {
  const stopwords = new Set([
    "the", "and", "for", "with", "your", "this",
    "that", "from", "into", "you", "are", "has",
    "have", "its", "but", "all", "can", "now",
    "just", "one", "our", "new", "get", "out",
  ]);

  return new Set(
    text.toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((word) => word.length > 2 && !stopwords.has(word))
  );
}

function similarity(a: string, b: string): number {
  const wordsA = tokenize(a);
  const wordsB = tokenize(b);

  if (!wordsA.size || !wordsB.size) return 0;

  let common = 0;

  for (const word of wordsA) {
    if (wordsB.has(word)) common++;
  }

  return common / Math.max(wordsA.size, wordsB.size);
}

function description(clip: AnalyzedClip): string {
  return [
    clip.action,
    clip.cameraMovement ?? "",
    ...(clip.suggestedNarrationKeywords ?? []),
  ].join(" ");
}

async function askQwen(prompt: string): Promise<unknown> {
  const response = await fetch(
    `${config.models.ollamaUrl.replace(/\/$/, "")}/api/chat`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: config.models.text,
        stream: false,
        format: "json",
        options: {
          temperature: 0,
          num_ctx: 8192,
        },
        messages: [
          {
            role: "system",
            content:
              "You are an expert TikTok Shop video editor. " +
              "Rank clips by how well their actual visible actions " +
              "support each narration sentence. " +
              "Other complementary products may appear. " +
              "Use only supplied IDs. Return JSON.",
          },
          { role: "user", content: prompt },
        ],
      }),
    }
  );

  if (!response.ok) {
    throw new Error(`Ollama HTTP ${response.status}`);
  }

  const data = (await response.json()) as {
    message?: { content?: string };
  };

  return JSON.parse(data.message?.content ?? "{}");
}

async function rankClips(
  sentences: string[],
  candidates: AnalyzedClip[]
): Promise<Map<number, Ranking[]>> {
  const prompt = JSON.stringify({
    task: "Rank video clips for every narration sentence.",
    product: config.product,
    sentences: sentences.map((text, index) => ({
      index,
      text,
    })),
    candidates: candidates.map((clip) => ({
      id: clip.id,
      action: description(clip),
    })),
    rules: {
      prioritizeSemanticMatch: true,
      allowComplementaryProducts: true,
      avoidUnrelatedVisuals: true,
      scoreRange: "0-10",
      outputSchema: {
        rankings: [
          {
            sentenceIndex: 0,
            clips: [
              { clipId: 1, score: 9 },
              { clipId: 2, score: 7 },
            ],
          },
        ],
      },
    },
  });

  const response = (await askQwen(prompt)) as {
    rankings?: Array<{
      sentenceIndex: number;
      clips: Ranking[];
    }>;
  };

  const validIds = new Set(candidates.map((c) => c.id));
  const result = new Map<number, Ranking[]>();

  for (let i = 0; i < sentences.length; i++) {
    const ranking = response.rankings?.find(
      (item) => item.sentenceIndex === i
    );

    const scores = new Map<number, number>();

    for (const item of ranking?.clips ?? []) {
      if (
        validIds.has(item.clipId) &&
        Number.isFinite(item.score)
      ) {
        scores.set(
          item.clipId,
          Math.max(0, Math.min(10, item.score))
        );
      }
    }

    result.set(
      i,
      candidates.map((clip) => ({
        clipId: clip.id,
        score:
          scores.get(clip.id) ??
          similarity(sentences[i], description(clip)) * 5,
      }))
    );
  }

  return result;
}

function buildShotDurations(
  totalDuration: number,
  availableClips: number,
  shortestSourceDuration: number
): number[] {
  // Prefer normal-speed playback; do not stretch a source clip by slowing it down.
  const lower = Math.max(MIN_DURATION, 0.9);
  const upper = Math.min(MAX_DURATION, shortestSourceDuration);
  if (upper < lower) throw new Error("Source clips are too short for normal-speed editing");

  const minimumShots = Math.ceil(totalDuration / upper);
  const maximumShots = Math.min(availableClips, Math.floor(totalDuration / lower));
  if (minimumShots > maximumShots) {
    throw new Error("Not enough unique clips for normal-speed video; select more candidates");
  }

  const preferredShots = Math.round(totalDuration / 2.1);
  const count = Math.max(minimumShots, Math.min(preferredShots, maximumShots));
  // A deterministic, reusable rhythm: longer demonstrations mixed with short details.
  const rhythm = [1.12, 0.85, 1.30, 1.00, 1.18, 0.92, 1.38, 0.98];
  const durations = Array<number>(count).fill(lower);
  let remaining = totalDuration - lower * count;
  const capacity = upper - lower;
  const weights = Array.from({ length: count }, (_, i) => rhythm[i % rhythm.length]);

  // Weighted water-filling, respecting the duration limits for every shot.
  for (let pass = 0; pass < count + 2 && remaining > 0.000001; pass++) {
    const eligible = durations.map((d, i) => ({ d, i }))
      .filter(({ d }) => d < upper - 0.000001);
    if (!eligible.length) break;
    const totalWeight = eligible.reduce((sum, { i }) => sum + weights[i], 0);
    let added = 0;
    for (const { i } of eligible) {
      const amount = Math.min(upper - durations[i], remaining * weights[i] / totalWeight);
      durations[i] += amount;
      added += amount;
    }
    remaining -= added;
  }
  if (Math.abs(remaining) > 0.001 || durations.some(d => d > upper + 0.001)) {
    throw new Error("Cannot distribute shot durations without slowing footage");
  }
  // Correct floating-point rounding while preserving the exact voice duration.
  durations[count - 1] += totalDuration - durations.reduce((sum, d) => sum + d, 0);
  return durations;
}

function sentenceTimings(
  sentences: string[],
  audioDuration: number
): Array<{ start: number; end: number; text: string }> {
  const totalWords = sentences.reduce(
    (sum, sentence) => sum + countWords(sentence),
    0
  );

  let cursor = 0;

  return sentences.map((sentence, index) => {
    const duration =
      index === sentences.length - 1
        ? audioDuration - cursor
        : audioDuration *
          (countWords(sentence) / totalWords);

    const item = {
      start: cursor,
      end: cursor + duration,
      text: sentence,
    };

    cursor += duration;

    return item;
  });
}

function selectClip(
  sentenceIndex: number,
  candidates: AnalyzedClip[],
  rankings: Map<number, Ranking[]>,
  usedIds: Set<number>,
  previous: AnalyzedClip | null,
  requiredDuration: number,
  alreadyPlanned: PlannedClip[]
): AnalyzedClip {
  const scores = new Map(
    (rankings.get(sentenceIndex) ?? []).map((item) => [
      item.clipId,
      item.score,
    ])
  );

  const available = candidates.filter((clip) => {
    if (usedIds.has(clip.id)) return false;
    if (alreadyPlanned.some(p => p.sourceVideo === clip.sourceVideo &&
      clip.startSeconds < p.sourceStartSeconds + p.durationSeconds - 0.05 &&
      p.sourceStartSeconds < clip.startSeconds + requiredDuration - 0.05)) return false;

    return (
      clip.durationSeconds >=
      requiredDuration - 0.001
    );
  });

  if (!available.length) {
    throw new Error(
      `No unused approved clip can cover ` +
      `${requiredDuration.toFixed(2)} seconds`
    );
  }

  available.sort((a, b) => {
    const score = (clip: AnalyzedClip): number => {
      let value = scores.get(clip.id) ?? 0;

      if (previous) {
        value -=
          similarity(description(clip), description(previous)) *
          5;

        if (clip.sourceVideo === previous.sourceVideo) {
          const distance = Math.abs(clip.startSeconds - previous.startSeconds);
          value -= distance < 5 ? 8 : 2;
        }
      }

      const speed = Math.min(
        NORMAL_SPEED,
        clip.durationSeconds / requiredDuration
      );

      value += speed * 2;

      return value;
    };

    return score(b) - score(a);
  });

  return available[0];
}

async function main() {
  const projectDirectory = resolveProjectPath(
    path.join(
      config.paths.analysisDirectory,
      config.project.id
    )
  );

  const analysisFile = path.join(
    projectDirectory,
    "actions-analysis.json"
  );

  const visibilityFile = path.join(
    projectDirectory,
    "visibility-validation.json"
  );

  const outputFile = path.join(
    projectDirectory,
    "smart-edit-plan.json"
  );

  const [analysisText, visibilityText, scriptText] = await Promise.all([
    readFile(analysisFile, "utf8"),
    readFile(visibilityFile, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    }),
    readFile(resolveProjectPath(config.media.scriptFile), "utf8"),
  ]);

  const analysis = JSON.parse(analysisText) as AnalyzedClip[];
  const visibility = visibilityText === null
    ? null
    : JSON.parse(visibilityText) as VisibilityResult[];
  if (visibility !== null && !Array.isArray(visibility)) {
    throw new Error("Invalid visibility-validation.json: expected an array");
  }
  if (visibility === null) {
    console.log("Visibility validation file missing; applying conservative analysis checks instead.");
  }

  const scriptData = JSON.parse(scriptText);
  const narration = scriptData.script?.fullNarration;

  if (
    typeof narration !== "string" ||
    !narration.trim()
  ) {
    throw new Error("Missing script.fullNarration");
  }

  const audioDuration = await getAudioDuration(
    resolveProjectPath(config.media.voiceFile)
  );

  const sentences = splitNarration(narration);

  const approvedKeys = visibility === null ? null : new Set(
    visibility
      .filter((item) => item.approved === true)
      .map((item) => `${item.id}|${item.sourceVideo}|${item.startSeconds}`)
  );

  const usable = analysis.filter((clip) => {
    const key = `${clip.id}|${clip.sourceVideo}|${clip.startSeconds}`;
    const basicChecks =
      Number.isFinite(clip.id) &&
      typeof clip.sourceVideo === "string" && clip.sourceVideo.length > 0 &&
      Number.isFinite(clip.startSeconds) && clip.startSeconds >= 0 &&
      Number.isFinite(clip.durationSeconds) && clip.durationSeconds > 0 &&
      typeof clip.action === "string" && clip.action.trim().length > 0 &&
      clip.editingValue?.toLowerCase() !== "low";
    return basicChecks && (approvedKeys === null || approvedKeys.has(key));
  });

  // Prefer clips where the product is clearly visible, but keep low-visibility
  // clips when there are not enough others to cover the whole voice.
  const visible = usable.filter(
    (clip) => clip.productVisibility?.toLowerCase() !== "low"
  );
  const visibleMinimumShots = visible.length
    ? Math.ceil(
        audioDuration /
          Math.min(MAX_DURATION, ...visible.map((clip) => clip.durationSeconds))
      )
    : Infinity;
  const candidates =
    visible.length >= visibleMinimumShots ? visible : usable;

  if (candidates !== visible && usable.length) {
    console.warn(
      `Only ${visible.length} clips with visible product; ` +
      "keeping low-visibility clips to cover the voice."
    );
  }

  if (!candidates.length) {
    throw new Error("No approved clips available");
  }

  const maxSourceDuration = Math.min(
    ...candidates.map((clip) => clip.durationSeconds)
  );

  const durations = buildShotDurations(
    audioDuration,
    candidates.length,
    maxSourceDuration
  );

  console.log("Audio duration:", audioDuration);
  console.log("Narration sentences:", sentences.length);
  console.log("Approved candidates:", candidates.length);
  console.log("Planned shots:", durations.length);

  const rankings = await rankClips(
    sentences,
    candidates
  );

  const timings = sentenceTimings(
    sentences,
    audioDuration
  );

  const usedIds = new Set<number>();
  const clips: PlannedClip[] = [];

  let cursor = 0;
  let previous: AnalyzedClip | null = null;

  for (const outputDuration of durations) {
    const midpoint = cursor + outputDuration / 2;

    const sentenceIndex = Math.min(
      timings.length - 1,
      Math.max(
        0,
        timings.findIndex(
          (item) =>
            midpoint >= item.start &&
            midpoint < item.end
        )
      )
    );

    const chosen = selectClip(
      sentenceIndex,
      candidates,
      rankings,
      usedIds,
      previous,
      outputDuration,
      clips
    );

    const sourceDuration = outputDuration;
    const playbackSpeed = 1;

    if (
      playbackSpeed < MIN_SPEED - 0.0001 ||
      playbackSpeed > config.editing.playbackSpeed.maximum + 0.0001
    ) {
      throw new Error(
        `Invalid playback speed: ${playbackSpeed}`
      );
    }

    clips.push({
      sourceVideo: chosen.sourceVideo,
      sourceStartSeconds: chosen.startSeconds,
      durationSeconds: sourceDuration,
      outputDurationSeconds: outputDuration,
      playbackSpeed,
      action: chosen.action,
      narration: timings[sentenceIndex].text,
    });

    usedIds.add(chosen.id);
    previous = chosen;
    cursor += outputDuration;
  }

  const total = clips.reduce(
    (sum, clip) =>
      sum + clip.outputDurationSeconds,
    0
  );

  if (Math.abs(total - audioDuration) > 0.01) {
    throw new Error(
      "Video duration does not match audio"
    );
  }

  await mkdir(projectDirectory, {
    recursive: true,
  });

  await writeFile(
    outputFile,
    JSON.stringify(
      {
        audioFile: config.media.voiceFile,
        totalDurationSeconds: audioDuration,
        clips,
      },
      null,
      2
    ),
    "utf8"
  );

  console.log("\nSmart edit plan created!");
  console.log("Total shots:", clips.length);
  console.log("Duration:", total.toFixed(2));
  console.log("Saved:", outputFile);

  console.table(
    clips.map((clip, index) => ({
      number: index + 1,
      sourceStart: clip.sourceStartSeconds,
      duration: clip.outputDurationSeconds.toFixed(2),
      speed: clip.playbackSpeed.toFixed(2),
      narration: clip.narration,
      action: clip.action,
    }))
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
