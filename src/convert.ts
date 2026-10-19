import { spawn } from "node:child_process";
import { access, constants } from "node:fs/promises";
import path from "node:path";

const TARGET_WIDTH = 1080;
const TARGET_HEIGHT = 1920;
const MAX_DURATION_SECONDS = 20;

function printUsage(): never {
  console.error(
    [
      "Usage: npm run convert -- <input-video> [output-video]",
      "Converts a video to vertical 1080x1920 MP4 (max 20s) without stretching.",
    ].join("\n"),
  );
  process.exit(1);
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultOutputPath(inputPath: string): string {
  const parsed = path.parse(inputPath);
  return path.join(parsed.dir, `${parsed.name}-tiktok.mp4`);
}

function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", args, {
      stdio: ["ignore", "inherit", "inherit"],
    });

    child.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") {
        reject(
          new Error(
            "FFmpeg was not found on PATH. Install FFmpeg and try again.",
          ),
        );
        return;
      }
      reject(err);
    });

    child.on("close", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`FFmpeg exited with code ${code ?? "unknown"}.`));
    });
  });
}

async function main(): Promise<void> {
  const inputArg = process.argv[2];
  const outputArg = process.argv[3];

  if (!inputArg) {
    printUsage();
  }

  const inputPath = path.resolve(inputArg);
  const outputPath = path.resolve(outputArg ?? defaultOutputPath(inputPath));

  if (!(await fileExists(inputPath))) {
    throw new Error(`Input file not found: ${inputPath}`);
  }

  if (inputPath === outputPath) {
    throw new Error(
      "Refusing to overwrite the input file. Choose a different output path.",
    );
  }

  if (await fileExists(outputPath)) {
    throw new Error(
      `Output file already exists: ${outputPath}\nChoose a different output path.`,
    );
  }

  const filter = [
    `scale=${TARGET_WIDTH}:${TARGET_HEIGHT}:force_original_aspect_ratio=decrease`,
    `pad=${TARGET_WIDTH}:${TARGET_HEIGHT}:(ow-iw)/2:(oh-ih)/2:black`,
  ].join(",");

  await runFfmpeg([
    "-n",
    "-i",
    inputPath,
    "-t",
    String(MAX_DURATION_SECONDS),
    "-vf",
    filter,
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-crf",
    "23",
    "-c:a",
    "aac",
    "-movflags",
    "+faststart",
    outputPath,
  ]);

  console.log(`Wrote ${outputPath}`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
