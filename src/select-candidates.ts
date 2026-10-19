import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { loadConfig, resolveProjectPath } from "./config";

type Clip = {
  id: number;
  sourceVideo: string;
  startSeconds: number;
  durationSeconds: number;
};

type ScoredClip = Clip & {
  motionScore: number;
  selectionScore: number;
  sceneStartSeconds?: number;
  sceneEndSeconds?: number;
};

type Scene = {
  sourceVideo: string;
  start: number;
  end: number;
  changeScore: number;
};

const config = loadConfig();
const isProduct = Boolean(process.env.PRODUCT_ID);
const INPUT = resolveProjectPath(
  isProduct
    ? path.join(config.paths.analysisDirectory, "candidate-clips.json")
    : "videos/candidate-clips.json"
);
const OUTPUT = resolveProjectPath(
  isProduct
    ? path.join(config.paths.analysisDirectory, "selected-candidates.json")
    : "videos/selected-candidates.json"
);
const MAX_CANDIDATES = 15;
const MIN_CLIP = 0.85;
const MAX_CLIP = 3.5;

function capture(command: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk.toString(); });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) reject(new Error(`${command} failed (${code}): ${stderr.slice(-1500)}`));
      else resolve({ stdout, stderr });
    });
  });
}

async function getVideoDuration(filePath: string): Promise<number> {
  const { stdout } = await capture("ffprobe", [
    "-v", "error", "-show_entries", "format=duration",
    "-of", "default=noprint_wrappers=1:nokey=1", filePath,
  ]);
  const duration = Number(stdout.trim());
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error(`Cannot read video duration: ${filePath}`);
  }
  return duration;
}

async function scanScenes(sourceVideo: string): Promise<Scene[]> {
  const videoPath = resolveProjectPath(sourceVideo);
  await fs.access(videoPath);
  const duration = await getVideoDuration(videoPath);
  console.log(`Scanning ${path.basename(sourceVideo)} (${duration.toFixed(1)}s)`);
  if (duration < MIN_CLIP) return [];
  const { stdout } = await capture("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-i", videoPath,
    "-an", "-vf", "fps=5,scale=320:-2,scdet=threshold=8,metadata=mode=print:file=-",
    "-f", "null", "-",
  ]);
  const markers: { time: number; score: number }[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const time = line.match(/lavfi\.scd\.time=([\d.]+)/);
    const score = line.match(/lavfi\.scd\.score=([\d.]+)/);
    if (time) {
      const t = Number(time[1]);
      if (t > 0.3 && t < duration - 0.3) {
        markers.push({ time: t, score: score ? Number(score[1]) : 8 });
      }
    }
  }
  const boundaries = [0, ...markers.map(m => m.time), duration]
    .sort((a, b) => a - b)
    .filter((t, i, a) => i === 0 || t - a[i - 1] > 0.3);
  const scenes: Scene[] = [];
  for (let i = 0; i < boundaries.length - 1; i++) {
    const start = boundaries[i];
    const end = boundaries[i + 1];
    if (end - start < MIN_CLIP) continue;
    scenes.push({
      sourceVideo, start, end,
      changeScore: markers.find(m => Math.abs(m.time - start) < 0.3)?.score ?? 0,
    });
  }
  console.log(`  ${markers.length} change markers, ${scenes.length} usable scenes`);
  return scenes;
}

function makeOptions(scenes: Scene[]): ScoredClip[] {
  const options: ScoredClip[] = [];
  let id = 1;
  for (const scene of scenes) {
    const length = scene.end - scene.start;
    // Cover long continuous shots too: the key action may occur without a cut.
    const count = Math.max(1, Math.ceil(length / 3));
    for (let i = 0; i < count; i++) {
      const center = scene.start + ((i + 0.5) / count) * length;
      const duration = Math.min(MAX_CLIP, length);
      const start = Math.max(scene.start, Math.min(center - duration / 2, scene.end - duration));
      options.push({
        id: id++, sourceVideo: scene.sourceVideo,
        startSeconds: Number(start.toFixed(3)),
        durationSeconds: Number(duration.toFixed(3)),
        motionScore: scene.changeScore,
        selectionScore: 0,
        sceneStartSeconds: Number(scene.start.toFixed(3)),
        sceneEndSeconds: Number(scene.end.toFixed(3)),
      });
    }
  }
  return options;
}

function selectBalanced(options: ScoredClip[], limit: number): ScoredClip[] {
  const groups = new Map<string, ScoredClip[]>();
  for (const clip of options) {
    const group = groups.get(clip.sourceVideo) ?? [];
    group.push(clip);
    groups.set(clip.sourceVideo, group);
  }
  const sources = [...groups.keys()];
  const selected: ScoredClip[] = [];
  const chosen = new Set<number>();
  const quota = Math.floor(limit / Math.max(1, sources.length));

  function chooseFrom(group: ScoredClip[], desired: number) {
    for (let i = 0; i < desired; i++) {
      const available = group.filter(c => !chosen.has(c.id));
      if (!available.length || selected.length >= limit) break;
      const target = (i + 0.5) / desired;
      const first = group[0].sceneStartSeconds ?? group[0].startSeconds;
      const last = Math.max(...group.map(c => c.sceneEndSeconds ?? c.startSeconds + c.durationSeconds));
      const targetTime = first + target * (last - first);
      available.sort((a, b) => {
        const distanceA = Math.abs(a.startSeconds + a.durationSeconds / 2 - targetTime);
        const distanceB = Math.abs(b.startSeconds + b.durationSeconds / 2 - targetTime);
        return distanceA - distanceB || b.motionScore - a.motionScore;
      });
      const picked = available[0];
      chosen.add(picked.id);
      selected.push({ ...picked, selectionScore: 1 });
    }
  }

  for (const source of sources) chooseFrom(groups.get(source)!, quota);
  // Fill leftover slots from the least represented videos, across their timelines.
  while (selected.length < limit) {
    const remaining = sources
      .filter(source => groups.get(source)!.some(c => !chosen.has(c.id)))
      .sort((a, b) =>
        selected.filter(c => c.sourceVideo === a).length -
        selected.filter(c => c.sourceVideo === b).length
      );
    if (!remaining.length) break;
    const source = remaining[0];
    const group = groups.get(source)!;
    const available = group.filter(c => !chosen.has(c.id));
    available.sort((a, b) => {
      const gap = (c: ScoredClip) => Math.min(
        ...selected.filter(s => s.sourceVideo === source)
          .map(s => Math.abs(s.startSeconds - c.startSeconds)),
        Number.POSITIVE_INFINITY
      );
      return gap(b) - gap(a) || b.motionScore - a.motionScore;
    });
    const picked = available[0];
    chosen.add(picked.id);
    selected.push({ ...picked, selectionScore: 1 });
  }
  return selected.sort((a, b) =>
    sources.indexOf(a.sourceVideo) - sources.indexOf(b.sourceVideo) ||
    a.startSeconds - b.startSeconds
  );
}

async function main() {
  if (!isProduct) {
    const clips: Clip[] = JSON.parse(await fs.readFile(INPUT, "utf8"));
    const count = Math.min(24, clips.length);
    const step = clips.length / count;
    const selected = Array.from({ length: count }, (_, i) => ({
      ...clips[Math.min(clips.length - 1, Math.floor((i + 0.5) * step))],
      motionScore: 0, selectionScore: 1,
    }));
    await fs.mkdir(path.dirname(OUTPUT), { recursive: true });
    await fs.writeFile(OUTPUT, JSON.stringify(selected, null, 2));
    console.log(`Legacy selection: ${selected.length} candidates saved: ${OUTPUT}`);
    return;
  }

  const allScenes: Scene[] = [];
  for (const video of config.media.sourceVideos) {
    allScenes.push(...await scanScenes(video));
  }
  const options = makeOptions(allScenes);
  if (!options.length) throw new Error("No usable video clips found");
  await fs.mkdir(path.dirname(INPUT), { recursive: true });
  await fs.writeFile(INPUT, JSON.stringify(options, null, 2), "utf8");
  const selected = selectBalanced(options, Math.min(MAX_CANDIDATES, options.length));
  await fs.writeFile(OUTPUT, JSON.stringify(selected, null, 2), "utf8");
  console.log(`Generated ${options.length} options; selected ${selected.length}`);
  console.log(`Saved: ${OUTPUT}`);
  console.table(selected.map(c => ({
    video: path.basename(c.sourceVideo),
    start: c.startSeconds, duration: c.durationSeconds,
    sceneStart: c.sceneStartSeconds, sceneEnd: c.sceneEndSeconds,
  })));
}

main().catch(error => { console.error(error); process.exitCode = 1; });
