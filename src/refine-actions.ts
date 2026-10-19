import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { loadConfig, resolveProjectPath } from "./config";

type Clip = {
  id: number; sourceVideo: string; startSeconds: number; durationSeconds: number;
  sceneStart?: number; sceneEnd?: number; sceneStartSeconds?: number; sceneEndSeconds?: number;
};
type Analysis = Clip & {
  action?: string; actionType?: string; actionPhase?: string;
  demonstrationImportance?: string; sequenceRole?: string;
  editingValue?: string; productVisibility?: string;
};
const config = loadConfig();
const directory = resolveProjectPath(
  path.join(config.paths.analysisDirectory, config.project.id)
);
const analysisFile = path.join(directory, "actions-analysis.json");
const selectionFile = resolveProjectPath(
  process.env.PRODUCT_ID
    ? path.join(config.paths.analysisDirectory, "selected-candidates.json")
    : "videos/selected-candidates.json"
);
const outputFile = path.join(directory, "refined-actions.json");
const model = config.models.vision;
const url = `${config.models.ollamaUrl.replace(/\/+$/, "")}/api/chat`;
const MAX_REFINEMENTS = Math.max(1, Number(process.env.MAX_REFINEMENTS ?? 1));
const FRAMES = 6;
const REFINEMENT_VERSION = 3;

function key(c: Clip): string {
  return `${c.sourceVideo}|${c.startSeconds}|${c.durationSeconds}`;
}
function runFrame(video: string, second: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let stderr = "";
    const child = spawn("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-ss", second.toFixed(3),
      "-i", video, "-frames:v", "1", "-vf", "scale=384:-2",
      "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1"
    ]);
    child.stdout.on("data", (b: Buffer) => chunks.push(b));
    child.stderr.on("data", (b: Buffer) => { stderr += b.toString(); });
    child.on("error", reject);
    child.on("close", code => code === 0 && chunks.length
      ? resolve(Buffer.concat(chunks).toString("base64"))
      : reject(new Error(`Frame extraction failed: ${stderr}`)));
  });
}
async function probeDuration(file: string): Promise<number> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    const child = spawn("ffprobe", [
      "-v", "error", "-show_entries", "format=duration",
      "-of", "default=noprint_wrappers=1:nokey=1", file
    ]);
    child.stdout.on("data", (b: Buffer) => { stdout += b.toString(); });
    child.on("error", reject);
    child.on("close", code => {
      const value = Number(stdout.trim());
      code === 0 && Number.isFinite(value) && value > 0
        ? resolve(value) : reject(new Error(`Invalid duration: ${file}`));
    });
  });
}
function score(a: Analysis): number {
  const category = String(a.actionType ?? "").toLowerCase();
  const action = String(a.action ?? "").toLowerCase();
  let value = 0;
  if (["product_usage", "feature_demonstration", "result", "preparation"].includes(category)) value += 4;
  if (["high"].includes(String(a.demonstrationImportance))) value += 3;
  if (["likely"].includes(String((a as any).sequenceContinuity))) value += 1;
  if (["preparation", "main_action", "payoff"].includes(String(a.sequenceRole))) value += 1;
  // Generic action vocabulary; not tied to any particular product.
  if (/\b(open|opening|apply|applying|use|using|press|pressing|pour|pouring|spray|spraying|insert|inserting|remove|removing|activate|activating|fill|filling|dispens|cook|cooking|demonstrat)/i.test(action)) value += 3;
  if (category === "presentation" || /\b(showing|holding|rotating)\b/i.test(action)) value -= 1;
  return value;
}
async function refine(clip: Clip, original: Analysis) {
  const video = resolveProjectPath(clip.sourceVideo);
  const duration = await probeDuration(video);
  const start = Math.max(0, clip.startSeconds - 1.5);
  const end = Math.min(duration, clip.startSeconds + clip.durationSeconds + 1.5);
  if (end - start < 0.5) throw new Error("Refinement window too short");
  const times = Array.from({ length: FRAMES }, (_, i) =>
    Number((start + (end - start) * (i + 0.5) / FRAMES).toFixed(3))
  );
  const images: string[] = [];
  for (const time of times) images.push(await runFrame(video, time));
  const prompt = `You are reviewing six chronological still images from a product demonstration.
Product name (context only): ${config.product.name}.
A previous rough analysis said: ${original.action ?? "unknown"}.

Focus ONLY on what is visibly happening, not marketing claims.
Look for actual physical interactions and changes between frames.
A product being held or rotated is presentation, not necessarily usage.
Do not invent actions between still images. If uncertain, say so.

Number the six images from 1 to 6, in their provided order.
Describe at most THREE distinct actions, each supported by the images.
For each action, give its first and last supporting FRAME NUMBER (1 through 6).
The category must be ONE of: presentation, preparation, product_usage,
feature_demonstration, detail_reveal, result, transition, other.
Only call an action product_usage if usage is visually supported.

Return a JSON object with these keys:
summary (string), keyActionVisible (boolean), actions (array), reason (string).
Each actions item has these keys:
action (specific factual string), category (one category from the list),
firstFrame (integer 1-6), lastFrame (integer 1-6), confidence (high/medium/low).
Do not repeat these instructions as values. No placeholders.
If you cannot identify an action, return an empty actions array.
Return only JSON.`;
  const response = await fetch(url, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model, stream: false, format: "json",
      options: { num_ctx: 12288, temperature: 0 },
      messages: [{ role: "user", content: prompt, images }]
    })
  });
  if (!response.ok) throw new Error(`Ollama ${response.status}: ${await response.text()}`);
  const data: any = await response.json();
  const result = JSON.parse(data.message?.content ?? "{}");
  const categories = new Set([
    "presentation", "preparation", "product_usage", "feature_demonstration",
    "detail_reveal", "result", "transition", "other"
  ]);
  const validActions = (Array.isArray(result.actions) ? result.actions : [])
    .filter((a: any) => {
      if (!a || typeof a.action !== "string" || a.action.trim().length < 8) return false;
      if (/^visible action$/i.test(a.action.trim())) return false;
      if (!categories.has(a.category)) return false;
      if (!Number.isInteger(a.firstFrame) || !Number.isInteger(a.lastFrame)) return false;
      if (a.firstFrame < 1 || a.lastFrame > FRAMES || a.firstFrame > a.lastFrame) return false;
      return ["high", "medium", "low"].includes(a.confidence);
    })
    .slice(0, 3)
    .map((a: any) => ({
      action: a.action.trim(), category: a.category, confidence: a.confidence,
      firstFrame: a.firstFrame, lastFrame: a.lastFrame,
      approximateStartSeconds: times[a.firstFrame - 1],
      approximateEndSeconds: times[a.lastFrame - 1]
    }));
  if (validActions.length === 0) {
    throw new Error(`Qwen returned no valid actions for ${clip.sourceVideo} @ ${clip.startSeconds}s; result not cached`);
  }
  const relevant = validActions.filter((a: any) =>
    ["preparation", "product_usage", "feature_demonstration", "result"].includes(a.category)
  );
  const useful = relevant.length ? relevant : validActions;
  const first = Math.min(...useful.map((a: any) => a.firstFrame));
  const last = Math.max(...useful.map((a: any) => a.lastFrame));
  const spacing = (end - start) / FRAMES;
  const recommendedStartSeconds = Number(Math.max(start, times[first - 1] - spacing / 2 - 0.5).toFixed(3));
  const recommendedEndSeconds = Number(Math.min(end, times[last - 1] + spacing / 2 + 0.5).toFixed(3));
  return {
    ...clip, refinementVersion: REFINEMENT_VERSION,
    originalAction: original.action ?? "", inspectedWindow: { start, end },
    sampledSeconds: times,
    summary: typeof result.summary === "string" ? result.summary : "",
    keyActionVisible: relevant.length > 0 && result.keyActionVisible === true,
    actionSequence: validActions,
    recommendedStartSeconds,
    recommendedEndSeconds,
    reason: typeof result.reason === "string" ? result.reason : ""
  };
}
async function main() {
  const selected: Clip[] = JSON.parse(await fs.readFile(selectionFile, "utf8"));
  const analyzed: Analysis[] = JSON.parse(await fs.readFile(analysisFile, "utf8"));
  const lookup = new Map(analyzed.map(a => [key(a), a]));
  const eligible = selected
    .map(c => ({ clip: c, analysis: lookup.get(key(c)) }))
    .filter((item): item is { clip: Clip; analysis: Analysis } => Boolean(item.analysis))
    .sort((a, b) => score(b.analysis) - score(a.analysis));
  let saved: any[] = [];
  try {
    const previous = JSON.parse(await fs.readFile(outputFile, "utf8"));
    if (Array.isArray(previous)) saved = previous;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const done = new Set(saved.filter(x => x.refinementVersion === REFINEMENT_VERSION && Array.isArray(x.actionSequence) && x.actionSequence.length > 0).map(key));
  const chosen = eligible.slice(0, MAX_REFINEMENTS);
  console.log(`Refining ${chosen.length} high-priority clips; preserving ${saved.length} cached results.`);
  await fs.mkdir(directory, { recursive: true });
  for (const [index, item] of chosen.entries()) {
    if (done.has(key(item.clip))) {
      console.log(`[${index + 1}/${chosen.length}] Cached: ${path.basename(item.clip.sourceVideo)} @ ${item.clip.startSeconds}s`);
      continue;
    }
    console.log(`[${index + 1}/${chosen.length}] ${path.basename(item.clip.sourceVideo)} @ ${item.clip.startSeconds}s`);
    const result = await refine(item.clip, item.analysis);
    saved = saved.filter(x => key(x) !== key(item.clip));
    saved.push(result);
    done.add(key(item.clip));
    await fs.writeFile(outputFile, JSON.stringify(saved, null, 2), "utf8");
    console.log(`  Key action: ${result.keyActionVisible}; ${result.summary}`);
    console.log(`  Recommended: ${result.recommendedStartSeconds}–${result.recommendedEndSeconds}s`);
  }
  console.log(`Saved: ${outputFile}`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
