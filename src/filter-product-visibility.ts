
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { loadConfig, resolveProjectPath } from "./config";

const config = loadConfig();

type Candidate = {
  id: number;
  sourceVideo: string;
  startSeconds: number;
  durationSeconds: number;
  action?: string;
};

type FrameCheck = {
  offsetSeconds: number;
  visibility: "full" | "partial" | "absent";
  confidence: "high" | "medium" | "low";
  reason: string;
};

type VisibilityResult = {
  id: number;
  sourceVideo: string;
  startSeconds: number;
  durationSeconds: number;
  approved: boolean;
  checks: FrameCheck[];
};

const analysisDirectory = resolveProjectPath(
  path.join(config.paths.analysisDirectory, config.project.id)
);

const inputFile = path.join(
  analysisDirectory,
  "actions-analysis.json"
);

const outputFile = path.join(
  analysisDirectory,
  "visibility-validation.json"
);

function extractFrame(
  video: string,
  seconds: number
): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = [
      "-v", "error",
      "-ss", seconds.toFixed(3),
      "-i", video,
      "-frames:v", "1",
      "-vf", "scale=512:-2",
      "-f", "image2pipe",
      "-vcodec", "mjpeg",
      "pipe:1",
    ];

    const child = spawn("ffmpeg", args);

    const chunks: Buffer[] = [];
    let errors = "";

    child.stdout.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      errors += chunk.toString();
    });

    child.on("error", reject);

    child.on("close", (code) => {
      const image = Buffer.concat(chunks);

      if (code !== 0 || image.length === 0) {
        reject(new Error(`Frame extraction failed: ${errors}`));
        return;
      }

      resolve(image.toString("base64"));
    });
  });
}

async function analyzeFrame(
  image: string,
  offsetSeconds: number
): Promise<FrameCheck> {
  const response = await fetch(
    `${config.models.ollamaUrl.replace(/\/$/, "")}/api/chat`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: config.models.vision,
        stream: false,
        format: "json",
        options: {
          num_ctx: 4096,
          temperature: 0,
        },
        messages: [
          {
            role: "user",
            content: `Inspect this video frame.

Target product:
Name: ${config.product.name}
Description: ${config.product.description}
Features: ${config.product.features.join(", ")}

Evaluate ONLY the target product, not other objects.

Visibility rules:

"full":
The target product is clearly identifiable and
completely or almost completely inside the frame.
Its main body is visible. Minor obstruction is acceptable.

"partial":
The target product is significantly cropped,
mostly hidden, or only a small part is visible.

"absent":
The target product is not visible, or only
a different product is shown.

Be strict. Do not mark a small visible fragment
as full. Do not assume the product is present
because it appeared in earlier frames.

Return JSON only:
{
  "visibility": "full",
  "confidence": "high",
  "reason": "Brief visual explanation"
}`,
            images: [image],
          },
        ],
      }),
    }
  );

  if (!response.ok) {
    throw new Error(
      `Ollama HTTP ${response.status}: ${await response.text()}`
    );
  }

  const data = await response.json() as {
    message?: { content?: string };
  };

  const parsed = JSON.parse(
    data.message?.content ?? "{}"
  );

  const visibility: FrameCheck["visibility"] =
    parsed.visibility === "full" ||
    parsed.visibility === "partial" ||
    parsed.visibility === "absent"
      ? parsed.visibility
      : "partial";

  const confidence: FrameCheck["confidence"] =
    parsed.confidence === "high" ||
    parsed.confidence === "medium" ||
    parsed.confidence === "low"
      ? parsed.confidence
      : "low";

  return {
    offsetSeconds,
    visibility,
    confidence,
    reason: String(parsed.reason ?? ""),
  };
}

async function main() {
  const candidates = JSON.parse(
    await fs.readFile(inputFile, "utf8")
  ) as Candidate[];

  if (!Array.isArray(candidates) || candidates.length === 0) {
    throw new Error("No analyzed candidates found");
  }

  await fs.mkdir(analysisDirectory, {
    recursive: true,
  });

  const existing: VisibilityResult[] =
    await fs.readFile(outputFile, "utf8")
      .then((text) => JSON.parse(text))
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });

  const results: VisibilityResult[] = existing;

  console.log(`Candidates: ${candidates.length}`);

  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];

    const alreadyChecked = results.some(
      (item) =>
        item.id === candidate.id &&
        item.sourceVideo === candidate.sourceVideo &&
        item.startSeconds === candidate.startSeconds &&
        item.durationSeconds === candidate.durationSeconds &&
        item.checks.length === 3
    );

    if (alreadyChecked) {
      console.log(
        `[${i + 1}/${candidates.length}] Cached: ${candidate.startSeconds}s`
      );
      continue;
    }

    const offsets = [
      candidate.durationSeconds * 0.1,
      candidate.durationSeconds * 0.5,
      candidate.durationSeconds * 0.9,
    ];

    const checks: FrameCheck[] = [];

    console.log(
      `[${i + 1}/${candidates.length}] Checking ${candidate.startSeconds}s`
    );

    for (const offset of offsets) {
      const image = await extractFrame(
        resolveProjectPath(candidate.sourceVideo),
        candidate.startSeconds + offset
      );

      const check = await analyzeFrame(image, offset);
      checks.push(check);
    }

  const approved =
  checks.filter((check) => check.visibility !== "absent").length >= 2;

    const result: VisibilityResult = {
      id: candidate.id,
      sourceVideo: candidate.sourceVideo,
      startSeconds: candidate.startSeconds,
      durationSeconds: candidate.durationSeconds,
      approved,
      checks,
    };

    const previousIndex = results.findIndex(
      (item) =>
        item.id === candidate.id &&
        item.sourceVideo === candidate.sourceVideo &&
        item.startSeconds === candidate.startSeconds
    );

    if (previousIndex >= 0) {
      results[previousIndex] = result;
    } else {
      results.push(result);
    }

    await fs.writeFile(
      outputFile,
      JSON.stringify(results, null, 2),
      "utf8"
    );

    console.log(approved ? "  APPROVED" : "  REJECTED");
  }

  console.log("\nVisibility validation complete");
  console.log(
    "Approved:",
    results.filter((item) => item.approved).length
  );
  console.log(
    "Rejected:",
    results.filter((item) => !item.approved).length
  );
  console.log("Saved:", outputFile);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
