import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { loadConfig, stripWriterNotes, voiceEngine, voiceJoin, voiceJoinArguments } from "./config.js";

const ENV_KEYS = ["PRODUCT_ID", "VARIANT", "SCRIPT_MODE", "VIDEO_MODE", "VOICE_PROVIDER", "ELEVENLABS_VOICE_ID"] as const;
const saved: Record<string, string | undefined> = {};
let configPath: string;

beforeEach(() => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  const root = mkdtempSync(path.join(os.tmpdir(), "config-test-"));
  cpSync(path.resolve("project.config.json"), path.join(root, "project.config.json"));
  mkdirSync(path.join(root, "products", "demo", "videos"), { recursive: true });
  writeFileSync(path.join(root, "products", "demo", "product.txt"), "Product name: Demo\n- a thing\n");
  writeFileSync(path.join(root, "products", "demo", "videos", "a.mp4"), "");
  configPath = path.join(root, "project.config.json");
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe("loadConfig without VARIANT (existing behavior)", () => {
  it("keeps the main product paths unchanged", () => {
    process.env.PRODUCT_ID = "demo";
    const { media, run } = loadConfig(configPath);
    assert.equal(media.scriptFile, "products/demo/output/script.json");
    assert.equal(media.voiceFile, "products/demo/output/voice.wav");
    assert.equal(media.outputVideo, "products/demo/output/final.mp4");
    assert.equal(media.planFile, "products/demo/analysis/demo/smart-edit-plan.json");
    assert.deepEqual(run, { scriptMode: "new", videoMode: "voiceover", variant: undefined });
  });

  it("plan path matches the path planner and renderer build themselves", () => {
    process.env.PRODUCT_ID = "demo";
    const config = loadConfig(configPath);
    assert.equal(
      config.media.planFile,
      path.join(config.paths.analysisDirectory, config.project.id, "smart-edit-plan.json"),
    );
  });

  it("legacy mode (no PRODUCT_ID) still gets a plan path", () => {
    const config = loadConfig(configPath);
    assert.equal(
      config.media.planFile,
      path.join(config.paths.analysisDirectory, config.project.id, "smart-edit-plan.json"),
    );
    assert.equal(config.media.scriptFile, "scripts/tote-bag-fewshot.json");
  });
});

describe("loadConfig with VARIANT", () => {
  it("moves every output into the variant folder, keeps inputs shared", () => {
    process.env.PRODUCT_ID = "demo";
    process.env.VARIANT = "rewrite-001";
    const config = loadConfig(configPath);
    const dir = "products/demo/output/variants/rewrite-001";
    assert.equal(config.media.scriptFile, `${dir}/script.json`);
    assert.equal(config.media.voiceFile, `${dir}/voice.wav`);
    assert.equal(config.media.outputVideo, `${dir}/final.mp4`);
    assert.equal(config.media.planFile, `${dir}/smart-edit-plan.json`);
    assert.equal(config.paths.analysisDirectory, "products/demo/analysis");
    assert.equal(config.run.variant, "rewrite-001");
  });

  it("allows the default modes with a variant", () => {
    process.env.PRODUCT_ID = "demo";
    process.env.VARIANT = "test-1";
    process.env.SCRIPT_MODE = "new";
    assert.equal(loadConfig(configPath).run.scriptMode, "new");
  });

  it("rejects unsafe variant names", () => {
    process.env.PRODUCT_ID = "demo";
    for (const bad of ["../x", "a/b", "a b", "x.y"]) {
      process.env.VARIANT = bad;
      assert.throws(() => loadConfig(configPath), /Invalid VARIANT/);
    }
  });

  it("requires PRODUCT_ID", () => {
    process.env.VARIANT = "rewrite-001";
    assert.throws(() => loadConfig(configPath), /requires PRODUCT_ID/);
  });
});

describe("modes are independent of paths", () => {
  it("SCRIPT_MODE does not change paths: only VARIANT does", () => {
    process.env.PRODUCT_ID = "demo";
    process.env.VARIANT = "v1";
    const plain = loadConfig(configPath).media;
    process.env.SCRIPT_MODE = "new-angle";
    const withMode = loadConfig(configPath);
    assert.deepEqual(withMode.media, plain);
    assert.equal(withMode.run.scriptMode, "new-angle");
  });

  it("refuses non-default modes without a variant", () => {
    process.env.PRODUCT_ID = "demo";
    process.env.SCRIPT_MODE = "rewrite";
    assert.throws(() => loadConfig(configPath), /requires VARIANT/);
    delete process.env.SCRIPT_MODE;
    process.env.VIDEO_MODE = "music-only";
    assert.throws(() => loadConfig(configPath), /requires VARIANT/);
  });

  it("accepts music-only with a variant", () => {
    process.env.PRODUCT_ID = "demo";
    process.env.VARIANT = "music-001";
    process.env.VIDEO_MODE = "music-only";
    assert.equal(loadConfig(configPath).run.videoMode, "music-only");
  });

  it("rejects unknown mode values", () => {
    process.env.PRODUCT_ID = "demo";
    process.env.VARIANT = "v1";
    process.env.SCRIPT_MODE = "remix";
    assert.throws(() => loadConfig(configPath), /Invalid SCRIPT_MODE/);
    delete process.env.SCRIPT_MODE;
    process.env.VIDEO_MODE = "music";
    assert.throws(() => loadConfig(configPath), /Invalid VIDEO_MODE/);
  });
});

describe("stripWriterNotes", () => {
  const product = [
    "Product name: Demo Perfume",
    "Brand: Demo",
    "Fragrance notes:",
    "Top: Rock salt",
    "Content requirements:",
    "Create a natural, engaging English TikTok Shop promotional script.",
    "Do not invent prices.",
    "",
    "Care:",
    "Keep away from heat",
    "Writer notes:",
    "Sound friendly.",
  ].join("\n");

  it("removes writer-instruction sections up to the next header or the end", () => {
    const cleaned = stripWriterNotes(product);
    assert.ok(!cleaned.includes("Content requirements"));
    assert.ok(!cleaned.includes("Create a natural"));
    assert.ok(!cleaned.includes("Do not invent prices"));
    assert.ok(!cleaned.includes("Writer notes"));
    assert.ok(!cleaned.includes("Sound friendly"));
    for (const kept of ["Brand: Demo", "Fragrance notes:", "Top: Rock salt", "Care:", "Keep away from heat"]) {
      assert.ok(cleaned.includes(kept), kept);
    }
  });

  it("is case-insensitive and accepts a missing colon", () => {
    assert.equal(stripWriterNotes("Brand: X\nSCRIPT REQUIREMENTS\nBe nice.\n"), "Brand: X");
  });

  it("keeps genuine specification sections such as Requirements", () => {
    const text = "Brand: X\nRequirements: 2 AA batteries\nRequirements:\n- USB cable";
    assert.equal(stripWriterNotes(text), text);
  });

  it("leaves text without such a section unchanged", () => {
    const text = "Product name: T\n- a thing\n- another thing";
    assert.equal(stripWriterNotes(text), text);
  });
});

describe("loadConfig ignores writer-instruction sections", () => {
  it("keeps them out of features and description", () => {
    process.env.PRODUCT_ID = "demo";
    const root = path.dirname(configPath);
    writeFileSync(
      path.join(root, "products", "demo", "product.txt"),
      "Product name: Demo\nBrand: Demo\nContent requirements:\nUse a strong hook.\n",
    );
    const { product } = loadConfig(configPath);
    assert.deepEqual(product.features, ["Brand: Demo"]);
    assert.ok(!product.description.includes("strong hook"));
    assert.equal(product.name, "Demo");
  });
});

describe("voice settings", () => {
  const rewrite = (change: (config: { voice: Record<string, unknown> }) => void) => {
    const raw = JSON.parse(readFileSync(configPath, "utf8"));
    change(raw);
    writeFileSync(configPath, JSON.stringify(raw));
  };

  it("the shipped default voice is ElevenLabs Mari v4 (continuous narration, waiting gaps shortened to about 0.3 s)", () => {
    process.env.PRODUCT_ID = "demo";
    const { voice } = loadConfig(configPath);
    assert.equal(voice.provider, "elevenlabs");
    assert.equal(voice.voiceId, "LnI9i9uodIAtSvAF2xax");
    assert.equal(voice.speed, 1);
    assert.deepEqual(voiceEngine(voice), {
      label: "ElevenLabs",
      python: ".venv/bin/python",
      arguments: ["--engine", "elevenlabs", "--el-continuous", "--el-max-pause", "0.3", "--el-model", "eleven_v4", "--el-stability", "0.35", "--el-similarity", "0.77", "--el-speed", "1", "--silence-threshold", "60"],
    });
  });

  it("explicit voice settings belong to Mari only: Mari (default) gets stability 0.35 / similarity 0.77 / speed 1, Zara gets none", () => {
    process.env.PRODUCT_ID = "demo";
    const { voice } = loadConfig(configPath);
    const mari = voiceEngine(voice);
    assert.deepEqual(mari.arguments.slice(mari.arguments.indexOf("--el-stability")), ["--el-stability", "0.35", "--el-similarity", "0.77", "--el-speed", "1", "--silence-threshold", "60"]);
    const zara = voiceEngine({ ...voice, voiceId: "jqcCZkN6Knx8BJ5TBdYR" });
    assert.ok(!zara.arguments.some((a) => a.startsWith("--el-s")), "no stability/similarity/style/speed for Zara");
  });

  it("VOICE_PROVIDER=pocket explicitly selects Pocket TTS azelma with 40 ms edge silence, a 20 ms crossfade and silence level 60 (unchanged)", () => {
    process.env.PRODUCT_ID = "demo";
    process.env.VOICE_PROVIDER = "pocket";
    const { voice } = loadConfig(configPath);
    assert.equal(voice.provider, "pocket");
    assert.equal(voice.voiceId, "azelma");
    assert.equal(voice.speed, 1);
    assert.equal(voice.edgeSilenceMs, 40);
    assert.equal(voice.crossfadeMs, 20);
    assert.equal(voice.silenceThresholdPcm, 60);
    assert.equal(voice.sentenceGapSeconds, undefined, "the plain gap is not used together with the crossfade");
    assert.deepEqual(voiceJoin(voice), { mode: "crossfade", edgeSilenceMs: 40, crossfadeMs: 20 });
    assert.deepEqual(voiceJoinArguments(voiceJoin(voice)), ["--edge-ms", "40", "--crossfade-ms", "20"]);
    assert.deepEqual(voiceEngine(voice), { label: "Pocket TTS", python: ".venv-pocket-tts/bin/python", arguments: ["--engine", "pocket", "--silence-threshold", "60"] });
  });

  it("VOICE_PROVIDER=elevenlabs keeps Mari unless ELEVENLABS_VOICE_ID names another voice, and the key stays out of the config", () => {
    process.env.PRODUCT_ID = "demo";
    process.env.VOICE_PROVIDER = "elevenlabs";
    delete process.env.ELEVENLABS_VOICE_ID;
    assert.equal(loadConfig(configPath).voice.voiceId, "LnI9i9uodIAtSvAF2xax");
    process.env.ELEVENLABS_VOICE_ID = "voice123";
    const { voice } = loadConfig(configPath);
    assert.equal(voice.provider, "elevenlabs");
    assert.equal(voice.voiceId, "voice123");
    assert.ok(!JSON.stringify(voice).includes("API_KEY"));
    delete process.env.ELEVENLABS_VOICE_ID;
  });

  it("ELEVENLABS_VOICE_ID in local .env or env overrides the default ElevenLabs voice without needing VOICE_PROVIDER", () => {
    process.env.PRODUCT_ID = "demo";
    delete process.env.VOICE_PROVIDER;
    delete process.env.ELEVENLABS_VOICE_ID;
    const envPath = path.join(path.dirname(configPath), ".env");
    writeFileSync(envPath, 'ELEVENLABS_VOICE_ID="customVoiceFromDotEnv"\n');
    try {
      const fromDotEnv = loadConfig(configPath);
      assert.equal(fromDotEnv.voice.provider, "elevenlabs");
      assert.equal(fromDotEnv.voice.voiceId, "customVoiceFromDotEnv");
      process.env.ELEVENLABS_VOICE_ID = "customVoiceFromEnv";
      assert.equal(loadConfig(configPath).voice.voiceId, "customVoiceFromEnv");
    } finally {
      delete process.env.ELEVENLABS_VOICE_ID;
      rmSync(envPath, { force: true });
    }
  });

  it("Zara stays selectable by ID and listed among the ElevenLabs voices next to Mari", () => {
    process.env.PRODUCT_ID = "demo";
    process.env.VOICE_PROVIDER = "elevenlabs";
    process.env.ELEVENLABS_VOICE_ID = "jqcCZkN6Knx8BJ5TBdYR";
    assert.equal(loadConfig(configPath).voice.voiceId, "jqcCZkN6Knx8BJ5TBdYR");
    delete process.env.ELEVENLABS_VOICE_ID;
    const raw = JSON.parse(readFileSync(configPath, "utf8"));
    assert.equal(raw.voice.elevenlabs.voices.Zara, "jqcCZkN6Knx8BJ5TBdYR");
    assert.equal(raw.voice.elevenlabs.voices.Mari, "LnI9i9uodIAtSvAF2xax");
  });

  it("VOICE_PROVIDER=kokoro explicitly selects the earlier Kokoro af_heart settings (120 ms edge, 20 ms crossfade)", () => {
    process.env.PRODUCT_ID = "demo";
    process.env.VOICE_PROVIDER = "kokoro";
    const { voice } = loadConfig(configPath);
    assert.equal(voice.provider, "kokoro");
    assert.equal(voice.voiceId, "af_heart");
    assert.equal(voice.speed, 1);
    assert.equal(voice.silenceThresholdPcm, undefined);
    assert.deepEqual(voiceJoinArguments(voiceJoin(voice)), ["--edge-ms", "120", "--crossfade-ms", "20"]);
    assert.deepEqual(voiceEngine(voice), { label: "Kokoro", python: ".venv/bin/python", arguments: [] });
    process.env.VOICE_PROVIDER = "other";
    assert.throws(() => loadConfig(configPath), /VOICE_PROVIDER/);
  });

  it("rejects an unknown provider and an invalid silence level", () => {
    process.env.PRODUCT_ID = "demo";
    rewrite((config) => (config.voice.provider = "x"));
    assert.throws(() => loadConfig(configPath), /voice\.provider/);
    rewrite((config) => {
      config.voice.provider = "pocket";
      config.voice.silenceThresholdPcm = 0;
    });
    assert.throws(() => loadConfig(configPath), /silenceThresholdPcm/);
  });

  it("an older config with only a gap still works: plain joining, 0.01 s by default", () => {
    process.env.PRODUCT_ID = "demo";
    rewrite((config) => {
      delete config.voice.edgeSilenceMs;
      delete config.voice.crossfadeMs;
    });
    const { voice } = loadConfig(configPath);
    assert.equal(voice.sentenceGapSeconds, undefined);
    assert.deepEqual(voiceJoin(voice), { mode: "gap", gapSeconds: 0.01 });
    assert.deepEqual(voiceJoinArguments(voiceJoin(voice)), ["--gap", "0.01"]);
    rewrite((config) => (config.voice.sentenceGapSeconds = 0.05));
    assert.deepEqual(voiceJoin(loadConfig(configPath).voice), { mode: "gap", gapSeconds: 0.05 });
  });

  it("edge silence without a crossfade only trims (plain joining, no gap added)", () => {
    process.env.PRODUCT_ID = "demo";
    rewrite((config) => delete config.voice.crossfadeMs);
    assert.deepEqual(voiceJoin(loadConfig(configPath).voice), { mode: "crossfade", edgeSilenceMs: 40, crossfadeMs: 0 });
  });

  it("rejects incompatible or invalid trimming and crossfade settings", () => {
    process.env.PRODUCT_ID = "demo";
    rewrite((config) => (config.voice.sentenceGapSeconds = 0.01));
    assert.throws(() => loadConfig(configPath), /cannot be combined/);
    rewrite((config) => {
      delete config.voice.sentenceGapSeconds;
      delete config.voice.edgeSilenceMs;
    });
    assert.throws(() => loadConfig(configPath), /crossfadeMs needs voice\.edgeSilenceMs/);
    rewrite((config) => {
      config.voice.edgeSilenceMs = 10;
      config.voice.crossfadeMs = 20;
    });
    assert.throws(() => loadConfig(configPath), /must not be longer/);
    for (const bad of [-1, 1.5, "x", 5000, null]) {
      rewrite((config) => {
        config.voice.edgeSilenceMs = bad;
        config.voice.crossfadeMs = 0;
      });
      assert.throws(() => loadConfig(configPath), /edgeSilenceMs/, String(bad));
    }
    rewrite((config) => {
      config.voice.edgeSilenceMs = 120;
      config.voice.crossfadeMs = -5;
    });
    assert.throws(() => loadConfig(configPath), /crossfadeMs/);
  });

  it("zero gap together with trimming is allowed (it adds nothing)", () => {
    process.env.PRODUCT_ID = "demo";
    rewrite((config) => (config.voice.sentenceGapSeconds = 0));
    assert.equal(loadConfig(configPath).voice.edgeSilenceMs, 40);
  });

  it("rejects an invalid gap", () => {
    process.env.PRODUCT_ID = "demo";
    rewrite((config) => {
      delete config.voice.edgeSilenceMs;
      delete config.voice.crossfadeMs;
    });
    for (const bad of [-0.1, 2, "x", null]) {
      rewrite((config) => (config.voice.sentenceGapSeconds = bad));
      assert.throws(() => loadConfig(configPath), /sentenceGapSeconds/, String(bad));
    }
    rewrite((config) => (config.voice.sentenceGapSeconds = 0));
    assert.equal(loadConfig(configPath).voice.sentenceGapSeconds, 0);
  });
});


describe("picture similarity settings", () => {
  const rewrite = (value: unknown) => {
    const raw = JSON.parse(readFileSync(configPath, "utf8"));
    if (value === undefined) delete raw.editing.similarity;
    else raw.editing.similarity = value;
    writeFileSync(configPath, JSON.stringify(raw));
  };

  it("are optional and accepted when they are non-negative numbers with known names", () => {
    process.env.PRODUCT_ID = "demo";
    rewrite(undefined);
    assert.equal(loadConfig(configPath).editing.similarity, undefined);
    rewrite({ duplicateBelow: 10, similarBelow: 30 });
    assert.deepEqual(loadConfig(configPath).editing.similarity, { duplicateBelow: 10, similarBelow: 30 });
  });

  it("are rejected when they have unknown names or bad values", () => {
    process.env.PRODUCT_ID = "demo";
    for (const bad of [{ nonsense: 3 }, { duplicateBelow: -1 }, { duplicateBelow: "x" }, [1], null]) {
      rewrite(bad);
      assert.throws(() => loadConfig(configPath), /editing\.similarity/, JSON.stringify(bad));
    }
  });
});
