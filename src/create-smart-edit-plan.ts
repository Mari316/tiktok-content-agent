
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
  // Vision fields used by music-only mode (absent in older analyses).
  actionType?: string;
  demonstrationImportance?: string;
  sequenceRole?: string;
  visualPayoff?: boolean;
};

type VisibilityResult = {
  id: number;
  sourceVideo: string;
  startSeconds: number;
  durationSeconds: number;
  approved: boolean;
};

// Planner-internal identity. Source `id` values in the analysis files can be
// stale or duplicated, so ranking and selection use this unique `uid` instead.
type Candidate = AnalyzedClip & { uid: number };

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

// Moderate source-variety nudges (Qwen scores are 0-10); not forced alternation.
const NEW_SOURCE_BONUS = 0.8;
const SOURCE_STREAK_PENALTY = 2.5;
const SOURCE_REPEAT_PENALTY = 0.3;
const SOURCE_REPEAT_PENALTY_MAX = 1.2;

// music-only: no voice, no script, no Ollama. Shots are chosen from the
// existing Vision analysis only and arranged as hook -> demonstration -> finale.
const MUSIC_ONLY = config.run.videoMode === "music-only";
const MUSIC_SHOT_SECONDS = 1.6;
const OPENING_UNTIL = 0.2;
const FINALE_FROM = 0.8;

function levelPoints(value: string | undefined, high: number, medium: number): number {
  const level = value?.toLowerCase();
  return level === "high" ? high : level === "medium" ? medium : 0;
}

// 0-10, built only from fields the analysis actually contains.
function musicQuality(clip: AnalyzedClip): number {
  return (
    levelPoints(clip.demonstrationImportance, 4, 2) +
    levelPoints(clip.editingValue, 3, 1.5) +
    levelPoints(clip.productVisibility, 2, 1) +
    (clip.visualPayoff === true ? 1 : 0)
  );
}

// position: 0..1 along the video. Rewards clips whose analysis fits the slot.
function storyBonus(clip: AnalyzedClip, position: number): number {
  const high = (value: string | undefined) => value?.toLowerCase() === "high";
  const type = clip.actionType;
  const role = clip.sequenceRole;
  if (position < OPENING_UNTIL) {
    const showsProduct = type === "presentation" || type === "detail_reveal";
    return (showsProduct ? 1.5 : 0) + (high(clip.productVisibility) ? 1 : 0);
  }
  if (position >= FINALE_FROM) {
    const payoff = clip.visualPayoff === true || role === "payoff" || type === "result";
    const beautiful = high(clip.productVisibility) && high(clip.editingValue);
    return (payoff ? 2 : 0) + (beautiful ? 1 : 0);
  }
  const demonstrates =
    type === "product_usage" || type === "feature_demonstration" ||
    type === "detail_reveal" || role === "main_action";
  return demonstrates ? 1.5 : 0;
}

function clipKey(clip: {
  sourceVideo: string;
  startSeconds: number;
  durationSeconds: number;
}): string {
  return `${clip.sourceVideo}|${clip.startSeconds}|${clip.durationSeconds}`;
}

// Interim rule: take the shot from the centre of the analyzed candidate.
// Uses the candidate's real duration; zero offset when the shot fills it.
// (Later: pick the most interesting moment of the action instead.)
function centeredStart(
  clip: { startSeconds: number; durationSeconds: number },
  requiredDuration: number
): number {
  const slack = Math.max(0, clip.durationSeconds - requiredDuration);
  if (slack === 0) return clip.startSeconds;
  const centered = Math.round((clip.startSeconds + slack / 2) * 1000) / 1000;
  return Math.min(centered, clip.startSeconds + slack);
}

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
  candidates: Candidate[]
): Promise<Map<number, Ranking[]>> {
  const prompt = JSON.stringify({
    task: "Rank video clips for every narration sentence.",
    product: config.product,
    sentences: sentences.map((text, index) => ({
      index,
      text,
    })),
    candidates: candidates.map((clip) => ({
      id: clip.uid,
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

  const validIds = new Set(candidates.map((c) => c.uid));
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
        clipId: clip.uid,
        score:
          scores.get(clip.uid) ??
          similarity(sentences[i], description(clip)) * 5,
      }))
    );
  }

  return result;
}

function buildShotDurations(
  totalDuration: number,
  availableClips: number,
  shortestSourceDuration: number,
  preferredShotSeconds = 2.1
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

  const preferredShots = Math.round(totalDuration / preferredShotSeconds);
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
  candidates: Candidate[],
  rankings: Map<number, Ranking[]>,
  usedUids: Set<number>,
  previous: Candidate | null,
  requiredDuration: number,
  alreadyPlanned: PlannedClip[],
  extraScore?: (clip: Candidate) => number
): Candidate {
  const scores = new Map(
    (rankings.get(sentenceIndex) ?? []).map((item) => [
      item.clipId,
      item.score,
    ])
  );

  const available = candidates.filter((clip) => {
    if (usedUids.has(clip.uid)) return false;
    // Compare the real (centred) time intervals that would be rendered.
    const shotStart = centeredStart(clip, requiredDuration);
    if (alreadyPlanned.some(p => p.sourceVideo === clip.sourceVideo &&
      shotStart < p.sourceStartSeconds + p.durationSeconds - 0.05 &&
      p.sourceStartSeconds < shotStart + requiredDuration - 0.05)) return false;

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
    const score = (clip: Candidate): number => {
      let value = scores.get(clip.uid) ?? 0;
      if (extraScore) value += extraScore(clip);

      if (previous) {
        value -=
          similarity(description(clip), description(previous)) *
          5;

        if (clip.sourceVideo === previous.sourceVideo) {
          const distance = Math.abs(clip.startSeconds - previous.startSeconds);
          value -= distance < 5 ? 8 : 2;
        }
      }

      // Mild variety between source videos.
      if (previous && clip.sourceVideo !== previous.sourceVideo) {
        value += NEW_SOURCE_BONUS;
      }
      const lastTwo = alreadyPlanned.slice(-2);
      if (
        lastTwo.length === 2 &&
        lastTwo.every((p) => p.sourceVideo === clip.sourceVideo)
      ) {
        value -= SOURCE_STREAK_PENALTY;
      }
      const timesUsed = alreadyPlanned.filter(
        (p) => p.sourceVideo === clip.sourceVideo
      ).length;
      value -= Math.min(
        SOURCE_REPEAT_PENALTY_MAX,
        timesUsed * SOURCE_REPEAT_PENALTY
      );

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

  const outputFile = resolveProjectPath(config.media.planFile);

  const [analysisText, visibilityText, scriptText] = await Promise.all([
    readFile(analysisFile, "utf8"),
    readFile(visibilityFile, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    }),
    MUSIC_ONLY
      ? Promise.resolve(null)
      : readFile(resolveProjectPath(config.media.scriptFile), "utf8"),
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

  const scriptData = scriptText === null ? null : JSON.parse(scriptText);
  const narration = scriptData?.script?.fullNarration;

  if (
    !MUSIC_ONLY &&
    (typeof narration !== "string" || !narration.trim())
  ) {
    throw new Error("Missing script.fullNarration");
  }

  // music-only has no voice: the video length comes from the project settings.
  const audioDuration = MUSIC_ONLY
    ? config.editing.targetDurationSeconds
    : await getAudioDuration(resolveProjectPath(config.media.voiceFile));

  const sentences = MUSIC_ONLY ? [""] : splitNarration(narration);

  // Match visibility results to analysis by source + start + duration, never by id.
  const visibilityByKey = new Map<string, VisibilityResult>();
  if (visibility !== null) {
    for (const item of visibility) {
      const key = clipKey(item);
      if (visibilityByKey.has(key)) {
        throw new Error(`Duplicate visibility-validation entry for ${key}`);
      }
      visibilityByKey.set(key, item);
    }
  }
  const analysisKeys = new Set<string>();
  for (const clip of analysis) {
    const key = clipKey(clip);
    if (analysisKeys.has(key)) {
      throw new Error(`Duplicate actions-analysis entry for ${key}`);
    }
    analysisKeys.add(key);
  }
  if (visibility !== null) {
    const unmatched = [...visibilityByKey.keys()].filter((key) => !analysisKeys.has(key));
    if (unmatched.length) {
      console.warn(
        `Warning: ${unmatched.length} visibility-validation entries match no analyzed clip (ignored):\n` +
        unmatched.map((key) => `  - ${key}`).join("\n")
      );
    }
    for (const clip of analysis) {
      const match = visibilityByKey.get(clipKey(clip));
      if (match && match.id !== clip.id) {
        console.warn(
          `Warning: ${clipKey(clip)} has id ${clip.id} in analysis but ${match.id} in visibility ` +
          "(matched by source and time)."
        );
      }
    }
  }
  const excludedByVisibility: string[] = [];

  const usable = analysis.filter((clip) => {
    const key = clipKey(clip);
    const basicChecks =
      Number.isFinite(clip.id) &&
      typeof clip.sourceVideo === "string" && clip.sourceVideo.length > 0 &&
      Number.isFinite(clip.startSeconds) && clip.startSeconds >= 0 &&
      Number.isFinite(clip.durationSeconds) && clip.durationSeconds > 0 &&
      typeof clip.action === "string" && clip.action.trim().length > 0 &&
      clip.editingValue?.toLowerCase() !== "low";
    if (!basicChecks) return false;
    if (visibility === null) return true;
    const match = visibilityByKey.get(key);
    if (!match) {
      excludedByVisibility.push(`${key} (no visibility-validation entry)`);
      return false;
    }
    if (match.approved !== true) {
      excludedByVisibility.push(`${key} (rejected by visibility validation)`);
      return false;
    }
    return true;
  });

  if (excludedByVisibility.length) {
    console.warn(
      `Excluded ${excludedByVisibility.length} clips by visibility validation:\n` +
      excludedByVisibility.map((line) => `  - ${line}`).join("\n")
    );
  }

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
  const candidates: Candidate[] = (
    visible.length >= visibleMinimumShots ? visible : usable
  ).map((clip, index) => ({ ...clip, uid: index + 1 }));

  if (candidates.length !== visible.length && usable.length) {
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
    maxSourceDuration,
    MUSIC_ONLY ? MUSIC_SHOT_SECONDS : undefined
  );

  if (MUSIC_ONLY) console.log("Mode: music-only (no voice, no Ollama)");
  console.log("Audio duration:", audioDuration);
  console.log("Narration sentences:", sentences.length);
  console.log("Approved candidates:", candidates.length);
  console.log("Planned shots:", durations.length);

  const rankings = MUSIC_ONLY
    ? new Map<number, Ranking[]>([
        [0, candidates.map((clip) => ({ clipId: clip.uid, score: musicQuality(clip) }))],
      ])
    : await rankClips(sentences, candidates);

  const timings = MUSIC_ONLY
    ? [{ start: 0, end: audioDuration, text: "" }]
    : sentenceTimings(sentences, audioDuration);

  const usedUids = new Set<number>();
  const clips: PlannedClip[] = [];

  let cursor = 0;
  let previous: Candidate | null = null;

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
      usedUids,
      previous,
      outputDuration,
      clips,
      MUSIC_ONLY
        ? (clip) => storyBonus(clip, (cursor + outputDuration / 2) / audioDuration)
        : undefined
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

    const shotStart = centeredStart(chosen, outputDuration);
    if (
      shotStart < chosen.startSeconds - 0.0005 ||
      shotStart + sourceDuration > chosen.startSeconds + chosen.durationSeconds + 0.0005
    ) {
      throw new Error(
        `Shot ${shotStart}+${sourceDuration} leaves candidate ` +
        `${chosen.sourceVideo} ${chosen.startSeconds}+${chosen.durationSeconds}`
      );
    }

    clips.push({
      sourceVideo: chosen.sourceVideo,
      sourceStartSeconds: shotStart,
      durationSeconds: sourceDuration,
      outputDurationSeconds: outputDuration,
      playbackSpeed,
      action: chosen.action,
      narration: timings[sentenceIndex].text,
    });

    usedUids.add(chosen.uid);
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

  // Final safety checks on the real intervals: inside the source video, no overlaps.
  const sourceDurations = new Map<string, number>();
  for (const clip of clips) {
    if (!sourceDurations.has(clip.sourceVideo)) {
      sourceDurations.set(
        clip.sourceVideo,
        await getAudioDuration(resolveProjectPath(clip.sourceVideo))
      );
    }
    if (
      clip.sourceStartSeconds < 0 ||
      clip.sourceStartSeconds + clip.durationSeconds >
        sourceDurations.get(clip.sourceVideo)! + 0.05
    ) {
      throw new Error(
        `Shot ${clip.sourceStartSeconds}+${clip.durationSeconds} is outside ${clip.sourceVideo}`
      );
    }
  }
  for (const [i, a] of clips.entries()) {
    for (const b of clips.slice(i + 1)) {
      if (
        a.sourceVideo === b.sourceVideo &&
        a.sourceStartSeconds < b.sourceStartSeconds + b.durationSeconds - 0.05 &&
        b.sourceStartSeconds < a.sourceStartSeconds + a.durationSeconds - 0.05
      ) {
        throw new Error(
          `Planned shots overlap in ${a.sourceVideo} at ${a.sourceStartSeconds} and ${b.sourceStartSeconds}`
        );
      }
    }
  }

  await mkdir(path.dirname(outputFile), {
    recursive: true,
  });

  await writeFile(
    outputFile,
    JSON.stringify(
      {
        audioFile: MUSIC_ONLY ? null : config.media.voiceFile,
        totalDurationSeconds: audioDuration,
        ...(MUSIC_ONLY ? { mode: "music-only" } : {}),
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
