
import fs from "node:fs/promises";
import path from "node:path";
import { loadConfig, resolveProjectPath } from "./config";

type Frame = {
  timeSeconds: number;
  visibility: "visible" | "partial" | "absent";
};

type Segment = {
  startSeconds: number;
  endSeconds: number;
  durationSeconds: number;
};

const config = loadConfig();

const inputFile = resolveProjectPath(
  process.env.PRODUCT_ID
    ? path.join(
        config.paths.analysisDirectory,
        "product-visibility.json"
      )
    : "videos/product-visibility.json"
);

const outputFile = resolveProjectPath(
  process.env.PRODUCT_ID
    ? path.join(
        config.paths.analysisDirectory,
        "usable-segments.json"
      )
    : "videos/usable-segments.json"
);

async function main() {
  const frames: Frame[] = JSON.parse(
    await fs.readFile(inputFile, "utf8")
  );

  const segments: Segment[] = [];
  const FRAME_INTERVAL = 2;

  let start: number | null = null;
  let end = 0;

  for (const frame of frames) {
    if (frame.visibility === "visible") {
      if (start === null) {
        start = frame.timeSeconds;
      }

      end = frame.timeSeconds + FRAME_INTERVAL;
    } else if (start !== null) {
      segments.push({
        startSeconds: start,
        endSeconds: end,
        durationSeconds: end - start,
      });

      start = null;
    }
  }

  if (start !== null) {
    segments.push({
      startSeconds: start,
      endSeconds: end,
      durationSeconds: end - start,
    });
  }

  await fs.mkdir(path.dirname(outputFile), {
    recursive: true
  });

  await fs.writeFile(
    outputFile,
    JSON.stringify(segments, null, 2)
  );

  console.log("\nUsable segments:");
  console.table(segments);

  const total = segments.reduce(
    (sum, segment) => sum + segment.durationSeconds,
    0
  );

  console.log(
    `Total potentially usable footage: ${total.toFixed(1)}s`
  );

  console.log(`Saved: ${outputFile}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
