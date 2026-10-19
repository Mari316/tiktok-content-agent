
import { readFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const SCRIPT_FILE = "scripts/tote-bag-fewshot.json";
const ANALYSIS_FILE = "videos/analysis.json";
const OUTPUT_FILE = "videos/edit-plan.json";
const MODEL = "qwen2.5:7b";

type Frame = {
  frame: string;
  timestampSeconds: number;
  description: string;
};

type Segment = {
  narration: string;
  startSeconds: number;
  durationSeconds: number;
  sourceStartSeconds: number;
  reason: string;
};

async function main() {
  const scriptData = JSON.parse(
    await readFile(SCRIPT_FILE, "utf8")
  );

  const frames: Frame[] = JSON.parse(
    await readFile(ANALYSIS_FILE, "utf8")
  );

  const narration = scriptData.script;

  const sections = [
    { name: "hook", text: narration.hook },
    { name: "body", text: narration.body },
    { name: "cta", text: narration.cta },
  ];

  const totalDuration = 20.5;

  const wordCounts = sections.map(
    (section) => section.text.trim().split(/\s+/).length
  );

  const totalWords = wordCounts.reduce(
    (sum, count) => sum + count,
    0
  );

  const durations = wordCounts.map(
    (count) => (count / totalWords) * totalDuration
  );

  const prompt = [
    "You are a TikTok video editor.",
    "Select a suitable source video timestamp for each narration section.",
    "Use only the provided frame descriptions.",
    "Do not invent timestamps or scenes.",
    "Prefer different visual moments for hook, body and CTA.",
    "Return JSON only.",
    "",
    "Narration sections:",
    JSON.stringify(sections),
    "",
    "Available video frames:",
    JSON.stringify(frames),
    "",
    'Return this JSON schema:',
    JSON.stringify({
      selections: [
        {
          section: "hook",
          frame: "frame-0001.jpg",
          reason: "Why this visual matches",
        },
      ],
    }),
    "",
    "Return exactly 3 selections: hook, body, cta.",
    "Each frame must match an available frame filename.",
  ].join("\n");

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
        format: "json",
        messages: [
          {
            role: "user",
            content: prompt,
          },
        ],
      }),
    }
  );

  if (!response.ok) {
    throw new Error(`Ollama error: ${response.status}`);
  }

  const data = await response.json();
  const selectionData = JSON.parse(data.message.content);

  const selections = selectionData.selections;

  if (!Array.isArray(selections)) {
    throw new Error("Invalid AI edit plan");
  }

  const segments: Segment[] = [];
  let currentTime = 0;

  for (let index = 0; index < sections.length; index++) {
    const section = sections[index];

    const selection = selections.find(
      (item: { section: string }) =>
        item.section === section.name
    );

    if (!selection) {
      throw new Error(
        `Missing selection for ${section.name}`
      );
    }

    const frame = frames.find(
      (item) => item.frame === selection.frame
    );

    if (!frame) {
      throw new Error(
        `Unknown frame: ${selection.frame}`
      );
    }

    const duration =
      index === sections.length - 1
        ? totalDuration - currentTime
        : durations[index];

    segments.push({
      narration: section.text,
      startSeconds: currentTime,
      durationSeconds: duration,
      sourceStartSeconds: Math.max(
        0,
        frame.timestampSeconds - 1
      ),
      reason: selection.reason,
    });

    currentTime += duration;
  }

  await mkdir(path.dirname(OUTPUT_FILE), {
    recursive: true,
  });

  await writeFile(
    OUTPUT_FILE,
    JSON.stringify(
      {
        sourceVideo: "videos/raw/tote-bag.mp4",
        audioFile: "scripts/tote-bag-final.wav",
        totalDurationSeconds: totalDuration,
        segments,
      },
      null,
      2
    ),
    "utf8"
  );

  console.log(`Edit plan saved: ${OUTPUT_FILE}`);
  console.log(JSON.stringify(segments, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
