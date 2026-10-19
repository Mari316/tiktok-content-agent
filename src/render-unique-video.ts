
import { readFile, mkdir } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";

const ANALYSIS_FILE = "videos/analysis.json";
const SOURCE_FILE = "videos/raw/tote-bag.mp4";
const AUDIO_FILE = "scripts/tote-bag-final.wav";
const OUTPUT_FILE = "videos/output/tote-bag-unique.mp4";

type Frame = {
  frame: string;
  timestampSeconds: number;
  description: string;
};

function run(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", data => {
      stdout += data.toString();
    });

    child.stderr.on("data", data => {
      stderr += data.toString();
    });

    child.on("error", reject);

    child.on("close", code => {
      if (code === 0) resolve(stdout);
      else reject(new Error(stderr));
    });
  });
}

async function duration(file: string): Promise<number> {
  const result = await run("ffprobe", [
    "-v", "error",
    "-show_entries", "format=duration",
    "-of", "default=noprint_wrappers=1:nokey=1",
    file,
  ]);

  return Number(result.trim());
}

async function main() {
  const frames: Frame[] = JSON.parse(
    await readFile(ANALYSIS_FILE, "utf8")
  );

  const videoDuration = await duration(SOURCE_FILE);
  const audioDuration = await duration(AUDIO_FILE);

  const sortedFrames = [...frames].sort(
    (a, b) => a.timestampSeconds - b.timestampSeconds
  );

  const clips = sortedFrames.map((frame, index) => {
    const start = Math.max(
      0,
      frame.timestampSeconds - 1
    );

    const nextStart =
      index < sortedFrames.length - 1
        ? Math.max(
            0,
            sortedFrames[index + 1].timestampSeconds - 1
          )
        : videoDuration;

    return {
      start,
      duration: Math.max(0, nextStart - start),
      description: frame.description,
    };
  }).filter(clip => clip.duration > 0.1);

  // Reorder scenes to create visual variety.
  const reordered = [
    clips[0],
    clips[4],
    clips[1],
    clips[7],
    clips[2],
    clips[8],
    clips[3],
    clips[6],
    clips[5],
    clips[9],
  ].filter(Boolean);

  const args: string[] = [];

  for (const clip of reordered) {
    args.push(
      "-ss", clip.start.toFixed(3),
      "-t", clip.duration.toFixed(3),
      "-i", SOURCE_FILE
    );
  }

  args.push("-i", AUDIO_FILE);

  const filters: string[] = [];

  for (let i = 0; i < reordered.length; i++) {
    filters.push(
      `[${i}:v]` +
      `fps=30,` +
      `scale=1080:1920:force_original_aspect_ratio=increase,` +
      `crop=1080:1920,` +
      `setsar=1,` +
      `trim=duration=${reordered[i].duration.toFixed(3)},` +
      `setpts=PTS-STARTPTS[v${i}]`
    );
  }

  filters.push(
    reordered.map((_, i) => `[v${i}]`).join("") +
    `concat=n=${reordered.length}:v=1:a=0[outv]`
  );

  await mkdir(path.dirname(OUTPUT_FILE), {
    recursive: true,
  });

  args.push(
    "-filter_complex", filters.join(";"),
    "-map", "[outv]",
    "-map", `${reordered.length}:a:0`,
    "-c:v", "libx264",
    "-preset", "fast",
    "-crf", "20",
    "-pix_fmt", "yuv420p",
    "-c:a", "aac",
    "-b:a", "192k",
    "-shortest",
    "-y",
    OUTPUT_FILE
  );

  console.log(`Unique clips: ${reordered.length}`);
  console.log("Rendering...");

  await run("ffmpeg", args);

  console.log(`Saved: ${OUTPUT_FILE}`);
  console.log(`Video: ${videoDuration}s`);
  console.log(`Audio: ${audioDuration}s`);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
