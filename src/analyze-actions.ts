
import {
  readFile,
  mkdir,
  writeFile,
} from "node:fs/promises";

import path from "node:path";
import { spawn } from "node:child_process";

import {
  loadConfig,
  resolveProjectPath,
} from "./config";

// ========================================
// PROJECT CONFIGURATION
// ========================================

const config = loadConfig();

const MODEL = config.models.vision;

const OLLAMA_URL =
  `${config.models.ollamaUrl.replace(/\/+$/, "")}/api/chat`;

// Candidate selection will be connected to
// the shared configuration in a later step.
const INPUT_FILE = resolveProjectPath(
  process.env.PRODUCT_ID
    ? path.join(
        config.paths.analysisDirectory,
        "selected-candidates.json"
      )
    : "videos/selected-candidates.json"
);

const OUTPUT_FILE = resolveProjectPath(
  path.join(
    config.paths.analysisDirectory,
    config.project.id,
    "actions-analysis.json"
  )
);

// ========================================
// TYPES
// ========================================

type Candidate = {
  id: number;
  sourceVideo: string;
  startSeconds: number;
  durationSeconds: number;
};

type Level = "high" | "medium" | "low";

type Analysis = {
  actionType: string;
  actionPhase: string;
  demonstrationImportance: Level;
  sequenceRole: string;
  visualPayoff: boolean;
  sequenceContinuity: string;
  action: string;
  cameraMovement: string;
  productVisibility: Level;
  editingValue: Level;
  suggestedNarrationKeywords: string[];
};

type AnalyzedCandidate = Candidate & Analysis;

// ========================================
// FRAME EXTRACTION
// ========================================

async function extractFrame(
  video: string,
  seconds: number
): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = [
      "-hide_banner",
      "-loglevel",
      "error",
      "-ss",
      seconds.toFixed(3),
      "-i",
      video,
      "-frames:v",
      "1",
      "-vf",
      "scale=384:-2",
      "-f",
      "image2pipe",
      "-vcodec",
      "mjpeg",
      "pipe:1",
    ];

    const child = spawn("ffmpeg", args);

    const chunks: Buffer[] = [];
    let stderr = "";

    child.stdout.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    child.on("error", reject);

    child.on("close", (code) => {
      if (code !== 0 || chunks.length === 0) {
        reject(
          new Error(
            `FFmpeg failed at ${seconds}s: ${stderr}`
          )
        );
        return;
      }

      resolve(
        Buffer.concat(chunks).toString("base64")
      );
    });
  });
}

// ========================================
// AI RESPONSE VALIDATION
// ========================================

function normalizeLevel(value: unknown): Level {
  if (
    value === "high" ||
    value === "medium" ||
    value === "low"
  ) {
    return value;
  }

  return "low";
}

// ========================================
// ANALYZE ONE VIDEO CLIP
// ========================================

async function analyzeCandidate(
  clip: Candidate
): Promise<Analysis> {
  if (
    !Number.isFinite(clip.startSeconds) ||
    !Number.isFinite(clip.durationSeconds) ||
    clip.startSeconds < 0 ||
    clip.durationSeconds <= 0
  ) {
    throw new Error(
      `Invalid timing for candidate ${clip.id}`
    );
  }

  const sourceVideo = resolveProjectPath(
    clip.sourceVideo
  );

  // Sample four chronological frames
  // across the actual clip duration.
  const fractions = [0.05, 0.35, 0.65, 0.95];

  const images: string[] = [];

  for (const fraction of fractions) {
    const seconds =
      clip.startSeconds +
      clip.durationSeconds * fraction;

    images.push(
      await extractFrame(sourceVideo, seconds)
    );
  }

  // ========================================
  // UNIVERSAL VISION PROMPT
  // ========================================

  const prompt = `
You are an expert editor of short-form product demonstration videos.
Analyze the FOUR images in chronological order. They are samples of one clip,
not a continuous video. Never claim to see an action that the images do not show.

PRODUCT CONTEXT (not evidence of visible actions):
Name: ${config.product.name}
Description: ${config.product.description}
Features: ${JSON.stringify(config.product.features)}

Identify what is VISIBLY happening, and assess whether this moment is useful
for explaining, demonstrating, or showing the result of ANY kind of product.
Use universal categories, not product-specific rules.

Action types: presentation, preparation, product_usage,
feature_demonstration, detail_reveal, result, transition, other.
Action phases: beginning, continuing, completing, unclear.
Sequence roles: setup, main_action, payoff, standalone, unclear.
Sequence continuity: likely, unlikely, unclear.

Distinguish visual attractiveness (editingValue) from demonstration
importance (demonstrationImportance). A beautiful product shot may not
show the most meaningful action. Do not automatically rank usage highest:
a visible feature, result, or detail can be more important.
If an action may continue outside this clip, say continuity is likely.
Set visualPayoff true only if the sampled frames show a meaningful reveal,
completion, feature demonstration, or visible result.
Do not infer exact event timestamps from still images.
Only include narration keywords supported by the frames.
If visibility or action is unclear, say so. No invented claims.

Return ONLY valid JSON with exactly these keys:
{
  "action": "brief factual visual description",
  "actionType": "presentation",
  "actionPhase": "unclear",
  "demonstrationImportance": "medium",
  "sequenceRole": "unclear",
  "visualPayoff": false,
  "sequenceContinuity": "unclear",
  "cameraMovement": "unclear",
  "productVisibility": "medium",
  "editingValue": "medium",
  "suggestedNarrationKeywords": []
}
`;

  // ========================================
  // OLLAMA REQUEST
  // ========================================

  const response = await fetch(OLLAMA_URL, {
    method: "POST",

    headers: {
      "Content-Type": "application/json",
    },

    body: JSON.stringify({
      model: MODEL,
      stream: false,
      format: "json",

      options: {
        num_ctx: 8192,
        temperature: 0,
      },

      messages: [
        {
          role: "user",
          content: prompt,
          images,
        },
      ],
    }),
  });

  if (!response.ok) {
    throw new Error(
      `Ollama error ${response.status}: ` +
      (await response.text())
    );
  }

  const data = await response.json();

  if (typeof data.message?.content !== "string") {
    throw new Error(
      `Invalid Ollama response for clip ${clip.id}`
    );
  }

  const result = JSON.parse(
    data.message.content
  );

  const choice = (value: unknown, allowed: string[], fallback: string) =>
    typeof value === "string" && allowed.includes(value) ? value : fallback;

  return {
    actionType: choice(result.actionType, ["presentation", "preparation", "product_usage", "feature_demonstration", "detail_reveal", "result", "transition", "other"], "other"),
    actionPhase: choice(result.actionPhase, ["beginning", "continuing", "completing", "unclear"], "unclear"),
    demonstrationImportance: normalizeLevel(result.demonstrationImportance),
    sequenceRole: choice(result.sequenceRole, ["setup", "main_action", "payoff", "standalone", "unclear"], "unclear"),
    visualPayoff: result.visualPayoff === true,
    sequenceContinuity: choice(result.sequenceContinuity, ["likely", "unlikely", "unclear"], "unclear"),
    action:
      typeof result.action === "string"
        ? result.action
        : "Unknown",

    cameraMovement:
      typeof result.cameraMovement === "string"
        ? result.cameraMovement
        : "Unknown",

    productVisibility: normalizeLevel(
      result.productVisibility
    ),

    editingValue: normalizeLevel(
      result.editingValue
    ),

    suggestedNarrationKeywords:
      Array.isArray(
        result.suggestedNarrationKeywords
      )
        ? result.suggestedNarrationKeywords.filter(
            (item: unknown): item is string =>
              typeof item === "string"
          )
        : [],
  };
}

// ========================================
// MAIN PROCESS
// ========================================

async function main() {
  console.log("\nAI Product Video Analysis");
  console.log("-------------------------");

  console.log(
    `Project: ${config.project.name}`
  );

  console.log(
    `Product: ${config.product.name}`
  );

  console.log(`Vision model: ${MODEL}`);

  const candidates: Candidate[] = JSON.parse(
    await readFile(INPUT_FILE, "utf8")
  );

  if (!Array.isArray(candidates)) {
    throw new Error(
      "Candidates file must contain an array"
    );
  }

  await mkdir(
    path.dirname(OUTPUT_FILE),
    { recursive: true }
  );

  // Resume previously completed analysis.
  let results: AnalyzedCandidate[] = [];

  try {
    const saved = JSON.parse(
      await readFile(OUTPUT_FILE, "utf8")
    );

    if (Array.isArray(saved)) {
      results = saved;
    }
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !==
      "ENOENT"
    ) {
      throw error;
    }
  }

  // Use source path and timing as the
  // candidate identity, not just its ID.
  const candidateKey = (clip: Candidate) =>
    [
      clip.sourceVideo,
      clip.startSeconds,
      clip.durationSeconds,
    ].join("|");

    // Keep analysis only for candidates from the current videos.
const currentKeys = new Set(candidates.map(candidateKey));

results = results.filter(item =>
  currentKeys.has(candidateKey(item))
);

// Save cleaned results even if all candidates were already analyzed.
await writeFile(
  OUTPUT_FILE,
  JSON.stringify(results, null, 2),
  "utf8"
);

  // Keep old records, but reanalyze matching clips if they lack the new fields.
  const completed = new Set(
    results.filter(item => typeof item.actionType === "string" &&
      typeof item.demonstrationImportance === "string").map(candidateKey)
  );

  for (
    const [index, clip] of candidates.entries()
  ) {
    const key = candidateKey(clip);

    if (completed.has(key)) {
      console.log(
        `[${index + 1}/${candidates.length}] ` +
        `Skipping completed clip ${clip.id}`
      );
      continue;
    }

    console.log(
      `\n[${index + 1}/${candidates.length}] ` +
      `Analyzing ${clip.startSeconds}s–` +
      `${clip.startSeconds + clip.durationSeconds}s`
    );

    const analysis =
      await analyzeCandidate(clip);

    // Replace old-schema analysis of the same clip rather than duplicating it.
    results = results.filter(item => candidateKey(item) !== key);
    results.push({
      ...clip,
      ...analysis,
    });

    completed.add(key);

    // Save progress after each clip.
    await writeFile(
      OUTPUT_FILE,
      JSON.stringify(results, null, 2),
      "utf8"
    );

    console.log(`Action: ${analysis.action}`);
    console.log(`Type: ${analysis.actionType} / ${analysis.actionPhase}`);
    console.log(`Importance: ${analysis.demonstrationImportance}`);
    console.log(`Sequence: ${analysis.sequenceRole}, continuity: ${analysis.sequenceContinuity}`);

    console.log(
      `Visibility: ${analysis.productVisibility}`
    );

    console.log(
      `Editing: ${analysis.editingValue}`
    );

    console.log(
      `Keywords: ${
        analysis.suggestedNarrationKeywords.join(", ")
      }`
    );
  }

  console.log("\nAnalysis complete!");

  console.table(
    results.map((result) => ({
      start: result.startSeconds,
      visibility: result.productVisibility,
      editing: result.editingValue,
      action: result.action,
    }))
  );

  console.log(
    `\nSaved: ${OUTPUT_FILE}`
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
