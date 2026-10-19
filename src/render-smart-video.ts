
import { readFile, mkdir, readdir } from "node:fs/promises";import { spawn } from "node:child_process";
import path from "node:path";
import { loadConfig, resolveProjectPath } from "./config";

type Clip = {
  sourceVideo: string;
  sourceStartSeconds: number;
  durationSeconds: number;
  outputDurationSeconds: number;
  playbackSpeed: number;
  action: string;
  narration?: string;
};

type EditPlan = {
  // null for music-only plans: the video is rendered without an audio track.
  audioFile: string | null;
  totalDurationSeconds: number;
  clips: Clip[];
};

const config = loadConfig();

function run(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: "inherit",
    });

    child.on("error", reject);

    child.on("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${command} exited with code ${code}`));
      }
    });
  });
}

async function main() {
  const planFile = resolveProjectPath(config.media.planFile);

  const outputDirectory = path.dirname(
  resolveProjectPath(config.media.outputVideo)
);

await mkdir(outputDirectory, { recursive: true });

const productId = config.project.id;

const existingFiles = await readdir(outputDirectory);

const usedNumbers = existingFiles
  .map((file) => {
    const match = file.match(
      new RegExp(`^${productId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}_(\\d+)\\.mp4$`)
    );

    return match ? Number(match[1]) : 0;
  });

const nextNumber = Math.max(0, ...usedNumbers) + 1;

const outputFile = path.join(
  outputDirectory,
  `${productId}_${String(nextNumber).padStart(3, "0")}.mp4`
);

  const plan: EditPlan = JSON.parse(
    await readFile(planFile, "utf8")
  );

  if (!Array.isArray(plan.clips) || plan.clips.length === 0) {
    throw new Error("Edit plan contains no clips");
  }

  if (
    !Number.isFinite(plan.totalDurationSeconds) ||
    plan.totalDurationSeconds <= 0
  ) {
    throw new Error("Invalid total video duration");
  }

  await mkdir(path.dirname(outputFile), {
    recursive: true,
  });

  const args: string[] = [];

  for (const clip of plan.clips) {
    if (
      !clip.sourceVideo ||
      !Number.isFinite(clip.sourceStartSeconds) ||
      clip.sourceStartSeconds < 0 ||
      !Number.isFinite(clip.durationSeconds) ||
      clip.durationSeconds <= 0 ||
      !Number.isFinite(clip.outputDurationSeconds) ||
      clip.outputDurationSeconds <= 0 ||
      !Number.isFinite(clip.playbackSpeed) ||
      clip.playbackSpeed <= 0
    ) {
      throw new Error("Invalid clip in edit plan");
    }

    args.push(
      "-ss", clip.sourceStartSeconds.toFixed(3),
      "-t", clip.durationSeconds.toFixed(3),
      "-i", resolveProjectPath(clip.sourceVideo)
    );
  }

  const hasAudio = typeof plan.audioFile === "string" && plan.audioFile.length > 0;
  if (hasAudio) {
    args.push("-i", resolveProjectPath(plan.audioFile as string));
  }

  const filters: string[] = [];

  const width = config.editing.resolution.width;
  const height = config.editing.resolution.height;

  for (let i = 0; i < plan.clips.length; i++) {
    const clip = plan.clips[i];

    filters.push(
      `[${i}:v]` +
      `fps=30,` +
      `scale=${width}:${height}:force_original_aspect_ratio=increase,` +
      `crop=${width}:${height},` +
      `setsar=1,` +
      `setpts=(PTS-STARTPTS)/${clip.playbackSpeed},` +
      `trim=duration=${clip.outputDurationSeconds.toFixed(6)},` +
      `setpts=PTS-STARTPTS,` +
      `format=yuv420p[v${i}]`
    );
  }

  const videoInputs = plan.clips
    .map((_, index) => `[v${index}]`)
    .join("");

  filters.push(
    `${videoInputs}concat=n=${plan.clips.length}:v=1:a=0[outv]`
  );

  args.push(
    "-filter_complex", filters.join(";"),
    "-map", "[outv]",
    ...(hasAudio ? ["-map", `${plan.clips.length}:a:0`] : []),
    "-c:v", "libx264",
    "-preset", "fast",
    "-crf", "20",
    "-pix_fmt", "yuv420p",
    ...(hasAudio ? ["-c:a", "aac", "-b:a", "192k"] : ["-an"]),
    "-t", plan.totalDurationSeconds.toFixed(6),
    "-movflags", "+faststart",
    "-y",
    outputFile
  );

  console.log(`Rendering ${plan.clips.length} AI-selected clips...`);
  console.log(`Target duration: ${plan.totalDurationSeconds}s`);
  console.log(`Output: ${outputFile}`);

  await run("ffmpeg", args);

  console.log(`Video saved: ${outputFile}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
