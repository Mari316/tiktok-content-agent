
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

export type ProjectConfig = {
  project: {
    id: string;
    name: string;
  };
  product: {
    name: string;
    description: string;
    features: string[];
    targetAudience: string;
  };
  media: {
    sourceVideos: string[];
    scriptFile: string;
    voiceFile: string;
    outputVideo: string;
  };
  models: {
    text: string;
    vision: string;
    ollamaUrl: string;
  };
  voice: {
    provider: string;
    voiceId: string;
    speed: number;
  };
  editing: {
    format: string;
    resolution: {
      width: number;
      height: number;
    };
    targetDurationSeconds: number;
    clipDurationSeconds: {
      min: number;
      max: number;
    };
    playbackSpeed: {
      normal: number;
      minimum: number;
      maximum: number;
    };
    requireProductVisible: boolean;
    avoidRepeatedShots: boolean;
    matchVisualsToNarration: boolean;
  };
  paths: {
    framesDirectory: string;
    analysisDirectory: string;
    outputDirectory: string;
  };
};

function selectedProduct(): string | undefined {
  const product = process.env.PRODUCT_ID?.trim();

  if (!product) return undefined;

  if (!/^[a-zA-Z0-9_-]+$/.test(product)) {
    throw new Error(`Invalid PRODUCT_ID: ${product}`);
  }

  return product;
}

export function loadConfig(
  configPath = "project.config.json"
): ProjectConfig {
  const absolutePath = path.resolve(configPath);

  const config = JSON.parse(
    readFileSync(absolutePath, "utf8")
  ) as ProjectConfig;

  const productId = selectedProduct();

  if (productId) {
    const productDirectory = path.resolve(
      path.dirname(absolutePath),
      "products",
      productId
    );

    const descriptionFile = path.join(
      productDirectory,
      "product.txt"
    );

    const videoDirectory = path.join(
      productDirectory,
      "videos"
    );

    if (!existsSync(descriptionFile)) {
      throw new Error(
        `Product description not found: ${descriptionFile}`
      );
    }

    if (!existsSync(videoDirectory)) {
      throw new Error(
        `Product video directory not found: ${videoDirectory}`
      );
    }

    const description = readFileSync(
      descriptionFile,
      "utf8"
    ).trim();

    const videos = readdirSync(videoDirectory)
      .filter((file) => /\.(mp4|mov|m4v)$/i.test(file))
      .sort()
      .map((file) =>
        path.relative(
          path.dirname(absolutePath),
          path.join(videoDirectory, file)
        )
      );

    const productName =
      description.match(/^Product name:\s*(.+)$/im)?.[1]?.trim() ||
      productId;

    config.project = {
      id: productId,
      name: productName
    };

    config.product = {
      name: productName,
      description,
     features: description
  .split("\n")
  .map((line) => line.trim())
  .filter((line) =>
    Boolean(line) &&
    !/^Product name:/i.test(line) &&
    !/^Product description:/i.test(line)
  ),
      targetAudience: "TikTok Shop shoppers"
    };

    config.media = {
      sourceVideos: videos,
      scriptFile: `products/${productId}/output/script.json`,
      voiceFile: `products/${productId}/output/voice.wav`,
      outputVideo: `products/${productId}/output/final.mp4`
    };

    config.paths = {
      framesDirectory: `products/${productId}/frames`,
      analysisDirectory: `products/${productId}/analysis`,
      outputDirectory: `products/${productId}/output`
    };
  }

  if (!config.project?.id?.trim()) {
    throw new Error("Missing project.id");
  }

  if (!config.product?.name?.trim()) {
    throw new Error("Missing product.name");
  }

  if (
    !Array.isArray(config.media?.sourceVideos) ||
    config.media.sourceVideos.length === 0
  ) {
    throw new Error("At least one source video is required");
  }

  const clipDuration = config.editing?.clipDurationSeconds;

  if (
    !clipDuration ||
    !Number.isFinite(clipDuration.min) ||
    !Number.isFinite(clipDuration.max) ||
    clipDuration.min <= 0 ||
    clipDuration.max < clipDuration.min
  ) {
    throw new Error("Invalid clip duration settings");
  }

  const playbackSpeed = config.editing?.playbackSpeed;

  if (
    !playbackSpeed ||
    !Number.isFinite(playbackSpeed.normal) ||
    !Number.isFinite(playbackSpeed.minimum) ||
    !Number.isFinite(playbackSpeed.maximum) ||
    playbackSpeed.minimum <= 0 ||
    playbackSpeed.maximum < playbackSpeed.minimum ||
    playbackSpeed.normal < playbackSpeed.minimum ||
    playbackSpeed.normal > playbackSpeed.maximum
  ) {
    throw new Error("Invalid playback speed settings");
  }

  return config;
}

export function resolveProjectPath(
  filePath: string,
  configPath = "project.config.json"
): string {
  return path.resolve(
    path.dirname(path.resolve(configPath)),
    filePath
  );
}
