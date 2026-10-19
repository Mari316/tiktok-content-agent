
import { readFile, mkdir } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";

const PLAN_FILE = "videos/edit-plan.json";
const OUTPUT_FILE = "videos/output/tote-bag-ai-edited.mp4";

const MAX_SHOT_SECONDS = 3;
const VIDEO_WIDTH = 1080;
const VIDEO_HEIGHT = 1920;

type Segment = {
  narration: string;
  startSeconds: number;
  durationSeconds: number;
  sourceStartSeconds: number;
  reason: string;
};

type EditPlan = {
  sourceVideo: string;
  audioFile: string;
  totalDurationSeconds: number;
  segments: Segment[];
};

function run(
  command: string,
  args: string[]
): Promise<string> {
  return new Promise((resolve, reject) => {
    const process = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";

    process.stdout.on("data", (data) => {
      stdout += data.toString();
    });

    process.stderr.on("data", (data) => {
      stderr += data.toString();
    });

    process.on("error", reject);

    process.on("close", (code) => {
      if (code === 0) {
        resolve(stdout);
      } else {
        reject(
          new Error(`${command} failed:\n${stderr}`)
        );
      }
    });
  });
}

async function getVideoDuration(
  file: string
): Promise<number> {
  const output = await run("ffprobe", [
    "-v", "error",
    "-show_entries", "format=duration",
    "-of", "default=noprint_wrappers=1:nokey=1",
    file,
  ]);

  const duration = Number(output.trim());

  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error("Invalid video duration");
  }

  return duration;
}

async function main() {
  const plan: EditPlan = JSON.parse(
    await readFile(PLAN_FILE, "utf8")
  );

  const sourceDuration = await getVideoDuration(
    plan.sourceVideo
  );

  const audioDuration = await getVideoDuration(
    plan.audioFile
  );

  const targetDuration = audioDuration;

  const shots: {
    sourceStart: number;
    duration: number;
  }[] = [];

  for (const segment of plan.segments) {
    let remaining = segment.durationSeconds;
    let offset = 0;

    while (remaining > 0.001) {
      const duration = Math.min(
        MAX_SHOT_SECONDS,
        remaining
      );

      const maxStart = Math.max(
        0,
        sourceDuration - duration
      );

      const sourceStart = Math.min(
        maxStart,
        Math.max(
          0,
          segment.sourceStartSeconds + offset
        )
      );

      shots.push({
        sourceStart,
        duration,
      });

      remaining -= duration;
      offset += duration;
    }
  }

  const plannedDuration = shots.reduce(
    (sum, shot) => sum + shot.duration,
    0
  );

  if (Math.abs(plannedDuration - targetDuration) > 0.1) {
    throw new Error(
      `Plan duration (${plannedDuration.toFixed(2)}s) ` +
      `does not match audio (${targetDuration.toFixed(2)}s). ` +
      "Regenerate the edit plan."
    );
  }

  await mkdir(path.dirname(OUTPUT_FILE), {
    recursive: true,
  });

  const args: string[] = [];

  for (const shot of shots) {
    args.push(
      "-ss", shot.sourceStart.toFixed(3),
      "-t", shot.duration.toFixed(3),
      "-i", plan.sourceVideo
    );
  }

  args.push("-i", plan.audioFile);

  const filters: string[] = [];

  for (let i = 0; i < shots.length; i++) {
    filters.push(
      `[${i}:v]` +
      `fps=30,` +
      `scale=${VIDEO_WIDTH}:${VIDEO_HEIGHT}:` +
      `force_original_aspect_ratio=increase,` +
      `crop=${VIDEO_WIDTH}:${VIDEO_HEIGHT},` +
      `setsar=1,` +
      `trim=duration=${shots[i].duration.toFixed(3)},` +
      `setpts=PTS-STARTPTS[v${i}]`
    );
  }

  const inputs = shots
    .map((_, i) => `[v${i}]`)
    .join("");

  filters.push(
    `${inputs}concat=n=${shots.length}:v=1:a=0[outv]`
  );

  args.push(
    "-filter_complex", filters.join(";"),
    "-map", "[outv]",
    "-map", `${shots.length}:a:0`,
    "-c:v", "libx264",
    "-preset", "fast",
    "-crf", "20",
    "-pix_fmt", "yuv420p",
    "-c:a", "aac",
    "-b:a", "192k",
    "-t", targetDuration.toFixed(3),
    "-movflags", "+faststart",
    "-y",
    OUTPUT_FILE
  );

  console.log(`Source duration: ${sourceDuration}s`);
  console.log(`Audio duration: ${audioDuration}s`);
  console.log(`Shots: ${shots.length}`);
  console.log("Rendering video...");

  await run("ffmpeg", args);

  console.log(`Video saved: ${OUTPUT_FILE}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
