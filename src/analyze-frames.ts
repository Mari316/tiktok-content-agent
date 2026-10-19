
import { readdir, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { readFile } from "node:fs/promises";

const MODEL = "qwen2.5vl:3b";
const FRAMES_DIR = "videos/frames/tote-bag";
const OUTPUT_FILE = "videos/analysis.json";
const FRAME_INTERVAL_SECONDS = 2;

type FrameAnalysis = {
  frame: string;
  timestampSeconds: number;
  description: string;
};

async function analyzeFrame(
  filePath: string
): Promise<string> {
  const image = await readFile(filePath);
  const base64Image = image.toString("base64");

  const response = await fetch(
    "http://127.0.0.1:11434/api/chat",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: MODEL,
        stream: false,
        messages: [
          {
            role: "user",
            content: [
              "Describe this video frame in English.",
              "Focus on visible product details,",
              "actions, camera angle, and composition.",
              "Do not invent features or brand names.",
              "Keep the description under 60 words.",
            ].join(" "),
            images: [base64Image],
          },
        ],
      }),
    }
  );

  if (!response.ok) {
    throw new Error(
      `Ollama error: ${response.status}`
    );
  }

  const data = await response.json();

  const description = data.message?.content;

  if (typeof description !== "string") {
    throw new Error("Invalid Ollama response");
  }

  return description.trim();
}

async function main() {
  const files = (await readdir(FRAMES_DIR))
    .filter((file) => /\.jpe?g$/i.test(file))
    .sort();

  if (files.length === 0) {
    throw new Error("No frames found");
  }

  const results: FrameAnalysis[] = [];

  for (const [index, file] of files.entries()) {
    console.log(
      `Analyzing frame ${index + 1}/${files.length}: ${file}`
    );

    const filePath = path.join(FRAMES_DIR, file);
    const description = await analyzeFrame(filePath);

    const frameNumber = Number(
      file.match(/frame-(\d+)/)?.[1]
    );

    if (!Number.isInteger(frameNumber) || frameNumber < 1) {
      throw new Error(`Unexpected frame filename: ${file}`);
    }

    results.push({
      frame: file,
      timestampSeconds:
        (frameNumber - 0.5) * FRAME_INTERVAL_SECONDS,
      description,
    });

    console.log(description);
    console.log("---");
  }

  await mkdir(path.dirname(OUTPUT_FILE), {
    recursive: true,
  });

  await writeFile(
    OUTPUT_FILE,
    JSON.stringify(results, null, 2),
    "utf8"
  );

  console.log(`Analysis saved: ${OUTPUT_FILE}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
