import { spawn } from "node:child_process";
import { loadConfig, resolveProjectPath } from "./config";

// Diagnostic only: test a known action window without modifying analysis or edit plans.
const config = loadConfig();
const video = resolveProjectPath("products/moroccanoil/videos/IMG_1724.MOV");
const times = [7.90, 8.15, 8.40, 8.65, 8.90, 9.15];

function frameAt(second: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let stderr = "";
    const p = spawn("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-ss", String(second),
      "-i", video, "-frames:v", "1", "-vf", "scale=384:-2",
      "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1"
    ]);
    p.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    p.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    p.on("error", reject);
    p.on("close", code => code === 0 && chunks.length
      ? resolve(Buffer.concat(chunks).toString("base64"))
      : reject(new Error(`ffmpeg failed: ${stderr}`)));
  });
}

async function main() {
  console.log(`Testing ${times.length} frames at: ${times.join(", ")} seconds`);
  const images: string[] = [];
  for (const t of times) images.push(await frameAt(t));
  console.log(`Asking ${config.models.vision} to compare hand/finger positions...`);
  const prompt = `These are six consecutive still frames from a product video, in chronological order.
The timestamps in seconds are: ${times.join(", ")}.
Examine changes in the person's hand, fingers, and product between images.
Describe ONLY physical actions that are visually supported. Do not assume a specific action happened just because the product is capable of it.
Is there visible evidence of a finger pressing a button, nozzle, or other mechanism? If yes, identify which frames show evidence and what visibly changes. If no, say no. If uncertain, say uncertain.
Return ONLY a short JSON object with keys: observedActions (array of short strings), pressingVisible ("yes"|"no"|"uncertain"), supportingFrames (array of integers 1 through 6), explanation (short string).`;
  const response = await fetch(`${config.models.ollamaUrl.replace(/\/+$/, "")}/api/chat`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: config.models.vision, stream: false, format: "json",
      options: { num_ctx: 12288, temperature: 0 },
      messages: [{ role: "user", content: prompt, images }]
    })
  });
  if (!response.ok) throw new Error(`Ollama ${response.status}: ${await response.text()}`);
  const data: any = await response.json();
  console.log("\nQwen result:\n", data.message?.content ?? "(empty response)");
  console.log("\nDiagnostic only: no files or edit plans were modified.");
}
main().catch(err => { console.error(err); process.exitCode = 1; });
