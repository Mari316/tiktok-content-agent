import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync, utimesSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { LABELS_FILE, TAGS_FILE, buildReport, parseArguments, runTagging, type TaggingOptions } from "./tag-moments";
import { MOMENTS_FILE } from "./scan-footage";
import { PANEL_VERSION, type VisionDeps } from "./moment-vision";
import { MOMENT_LABELS_FORMAT, MOMENT_TAGS_FORMAT, momentKey, parseTagsFile, type MomentRef } from "./moment-tags";
import { CUE_NAMES } from "./visual-cues";
import { extractRequirements } from "./visual-requirements";

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
const NARRATION = "It brews up to 3 quarts of iced tea. Just add tea or coffee. Then push the button. Tap the cart now.";

const moments = (): MomentRef[] => [
  { id: 1, sourceVideo: "videos/a.mov", startSeconds: 0, durationSeconds: 3, priority: 3, quiet: false, peakSeconds: 1 },
  { id: 2, sourceVideo: "videos/a.mov", startSeconds: 3, durationSeconds: 3, priority: 1, quiet: false, peakSeconds: 4 },
  { id: 3, sourceVideo: "videos/b.mov", startSeconds: 0, durationSeconds: 3, priority: 2, quiet: true, peakSeconds: 2 },
  { id: 4, sourceVideo: "videos/b.mov", startSeconds: 3, durationSeconds: 3, priority: 4, quiet: true, peakSeconds: 5 },
];

let dir: string;
let analysis: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "tag-moments-"));
  analysis = path.join(dir, "analysis");
  require("node:fs").mkdirSync(analysis, { recursive: true });
  require("node:fs").mkdirSync(path.join(dir, "videos"));
  for (const name of ["a.mov", "b.mov"]) writeFileSync(path.join(dir, "videos", name), name);
  writeFileSync(path.join(analysis, MOMENTS_FILE), JSON.stringify({ format: "moments/1", moments: moments() }));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

type Script = (call: number, momentSeconds: number) => Response | Promise<Response>;
const ok = (record: Record<string, unknown>) => new Response(JSON.stringify({ message: { content: JSON.stringify(record) } }));

function harness(script: Script = () => ok({ liquid_pouring: false })) {
  const asked: number[] = [];
  const deps: VisionDeps = {
    runFfmpeg: async (args) => {
      asked.push(Number(args[args.indexOf("-ss") + 1]));
      return { stdout: JPEG, stderr: "", code: 0 };
    },
    fetchImpl: (async () => script(asked.length, asked[asked.length - 1])) as unknown as typeof fetch,
    sleep: async () => undefined,
  };
  return { deps, asked };
}
const options = (extra: Partial<TaggingOptions> = {}): TaggingOptions => ({
  analysisDirectory: analysis,
  resolve: (source) => path.join(dir, source),
  vision: { model: "qwen2.5vl:3b", ollamaUrl: "http://x", maxAttempts: 1, retryDelayMs: 0 },
  narration: NARRATION,
  productName: "Tester",
  ...extra,
});
const readTags = () => JSON.parse(readFileSync(path.join(analysis, TAGS_FILE), "utf8"));

describe("order, coverage and budget", () => {
  it("processes moments in T0 priority order, quiet ones included", async () => {
    const h = harness();
    const summary = await runTagging(options({ deps: h.deps }));
    assert.deepEqual(h.asked, [4, 1.5, 1, 4.5]);
    assert.equal(summary.analyzedNow, 4);
    assert.equal(summary.analyzedTotal, 4);
    assert.equal(summary.pendingAfter, 0);
    assert.equal(summary.budgetReached, false);
  });

  it("a budget limits this run only, keeping the highest priorities, and the next run continues", async () => {
    const first = harness();
    const one = await runTagging(options({ deps: first.deps, budget: 2 }));
    assert.equal(one.analyzedNow, 2);
    assert.equal(one.budgetReached, true);
    assert.equal(one.pendingAfter, 2);
    assert.deepEqual(Object.values(readTags().tags).map((t: any) => t.momentId).sort(), [2, 3]);

    const second = harness();
    const two = await runTagging(options({ deps: second.deps }));
    assert.equal(two.analyzedNow, 2);
    assert.equal(second.asked.length, 2);
    assert.equal(two.analyzedTotal, 4);
  });

  it("a zero budget analyses nothing and writes nothing", async () => {
    const h = harness();
    const summary = await runTagging(options({ deps: h.deps, budget: 0 }));
    assert.equal(summary.analyzedNow, 0);
    assert.equal(h.asked.length, 0);
    assert.equal(existsSync(path.join(analysis, TAGS_FILE)), false);
  });
});

describe("caching and resuming", () => {
  it("a finished run does no model work the second time and leaves the file byte-identical", async () => {
    await runTagging(options({ deps: harness().deps }));
    const before = readFileSync(path.join(analysis, TAGS_FILE), "utf8");
    const h = harness();
    const again = await runTagging(options({ deps: h.deps }));
    assert.equal(h.asked.length, 0);
    assert.equal(again.analyzedNow, 0);
    assert.equal(readFileSync(path.join(analysis, TAGS_FILE), "utf8"), before);
  });

  it("--force analyses everything again", async () => {
    await runTagging(options({ deps: harness().deps }));
    const h = harness();
    const summary = await runTagging(options({ deps: h.deps, force: true }));
    assert.equal(h.asked.length, 4);
    assert.equal(summary.analyzedNow, 4);
  });

  it("an interrupted run keeps what it saved: every moment is written as soon as it is done", async () => {
    const h = harness();
    await assert.rejects(
      runTagging(options({ deps: h.deps, log: (line) => { if (line.startsWith("[3/4]")) throw new Error("killed"); } })),
      /killed/
    );
    const saved = readTags();
    assert.ok(Object.keys(saved.tags).length >= 2);
    assert.equal(readdirSync(analysis).filter((n) => n.includes(".tmp-")).length, 0);
    const h2 = harness();
    const summary = await runTagging(options({ deps: h2.deps }));
    assert.equal(summary.analyzedTotal, 4);
    assert.equal(h2.asked.length, 4 - Object.keys(saved.tags).length);
  });

  it("a changed model, panel version or cue list sets the old file aside instead of mixing answers", async () => {
    await runTagging(options({ deps: harness().deps }));
    const h = harness();
    await runTagging(options({ deps: h.deps, vision: { ...options().vision, model: "other-model" } }));
    assert.equal(h.asked.length, 4);
    assert.ok(readdirSync(analysis).some((n) => n.startsWith(`${TAGS_FILE}.stale-`)));
    assert.equal(readTags().model, "other-model");
  });

  it("answers are void when the source video changed", async () => {
    await runTagging(options({ deps: harness().deps }));
    const later = new Date(Date.now() + 60_000);
    writeFileSync(path.join(dir, "videos", "a.mov"), "a much longer replacement video");
    utimesSync(path.join(dir, "videos", "a.mov"), later, later);
    const h = harness();
    const summary = await runTagging(options({ deps: h.deps }));
    assert.equal(h.asked.length, 2);
    assert.equal(summary.analyzedTotal, 4);
  });

  it("moments keep their cache when only their ids are renumbered", async () => {
    await runTagging(options({ deps: harness().deps }));
    const renumbered = moments().map((m) => ({ ...m, id: m.id + 100 }));
    writeFileSync(path.join(analysis, MOMENTS_FILE), JSON.stringify({ format: "moments/1", moments: renumbered }));
    const h = harness();
    await runTagging(options({ deps: h.deps }));
    assert.equal(h.asked.length, 0);
  });
});

describe("failures", () => {
  it("failed moments are not saved and stay available for retry", async () => {
    const failing: VisionDeps = { ...harness().deps, runFfmpeg: async () => ({ stdout: Buffer.alloc(0), stderr: "bad", code: 1 }) };
    const summary = await runTagging(options({ deps: failing }));
    assert.equal(summary.analyzedNow, 0);
    assert.equal(summary.failed.length, 4);
    assert.equal(summary.pendingAfter, 4);
    assert.equal(existsSync(path.join(analysis, TAGS_FILE)), false);
    const retry = harness();
    const again = await runTagging(options({ deps: retry.deps }));
    assert.equal(again.analyzedNow, 4);
  });

  it("one bad moment does not stop the others", async () => {
    let n = 0;
    const h = harness(() => (++n === 2 ? new Response("busy", { status: 503 }) : ok({ liquid_pouring: false })));
    const summary = await runTagging(options({ deps: h.deps }));
    assert.equal(summary.analyzedNow, 3);
    assert.equal(summary.failed.length, 1);
    assert.equal(summary.pendingAfter, 1);
    assert.equal(summary.fatal, undefined);
  });

  it("a fatal Ollama error stops at once and keeps what is saved", async () => {
    let n = 0;
    const h = harness(() => {
      if (++n === 3) throw new TypeError("fetch failed");
      return ok({ liquid_pouring: false });
    });
    const summary = await runTagging(options({ deps: h.deps }));
    assert.equal(summary.analyzedNow, 2);
    assert.ok(summary.fatal);
    assert.equal(h.asked.length, 3);
    assert.equal(Object.keys(readTags().tags).length, 2);
    assert.equal(summary.pendingAfter, 2);
  });

  it("an unusable model answer is stored as unknown and retried next time", async () => {
    const h = harness(() => new Response(JSON.stringify({ message: { content: "no idea" } })));
    const summary = await runTagging(options({ deps: h.deps }));
    assert.equal(summary.analyzedTotal, 0);
    assert.equal(summary.pendingAfter, 4);
    const retry = harness();
    assert.equal((await runTagging(options({ deps: retry.deps }))).analyzedNow, 4);
  });
});

describe("file safety", () => {
  it("never touches human labels", async () => {
    const labels = JSON.stringify({ format: MOMENT_LABELS_FORMAT, labels: [{ key: "videos/a.mov|3|3", cue: "button_pressed", present: true }] }, null, 2);
    writeFileSync(path.join(analysis, LABELS_FILE), labels);
    const stat = require("node:fs").statSync(path.join(analysis, LABELS_FILE)).mtimeMs;
    const summary = await runTagging(options({ deps: harness(() => ok({ button_pressed: true })).deps }));
    assert.equal(readFileSync(path.join(analysis, LABELS_FILE), "utf8"), labels);
    assert.equal(require("node:fs").statSync(path.join(analysis, LABELS_FILE)).mtimeMs, stat);
    assert.match(summary.report, /Human labels loaded: 1/);
  });

  it("refuses to overwrite a file of another kind", async () => {
    writeFileSync(path.join(analysis, TAGS_FILE), JSON.stringify({ something: "else" }));
    await assert.rejects(runTagging(options({ deps: harness().deps })), /Refusing to overwrite/);
    assert.equal(readFileSync(path.join(analysis, TAGS_FILE), "utf8"), JSON.stringify({ something: "else" }));
  });

  it("sets a damaged file aside rather than deleting it", async () => {
    writeFileSync(path.join(analysis, TAGS_FILE), "{ broken");
    await runTagging(options({ deps: harness().deps }));
    const kept = readdirSync(analysis).filter((n) => n.startsWith(`${TAGS_FILE}.corrupt-`));
    assert.equal(kept.length, 1);
    assert.equal(readFileSync(path.join(analysis, kept[0]), "utf8"), "{ broken");
  });

  it("leaves no temporary files, removes stale ones, and writes a valid versioned file", async () => {
    writeFileSync(path.join(analysis, `${TAGS_FILE}.tmp-123`), "partial");
    await runTagging(options({ deps: harness().deps }));
    assert.deepEqual(readdirSync(analysis).filter((n) => n.includes(".tmp-")), []);
    const parsed = parseTagsFile(readTags());
    assert.equal(parsed.status, "ok");
    assert.equal(readTags().format, MOMENT_TAGS_FORMAT);
    assert.equal(readTags().panelVersion, PANEL_VERSION);
  });

  it("explains a missing or invalid moments.json and writes nothing", async () => {
    rmSync(path.join(analysis, MOMENTS_FILE));
    await assert.rejects(runTagging(options({ deps: harness().deps })), /footage scan first/);
    writeFileSync(path.join(analysis, MOMENTS_FILE), "{}");
    await assert.rejects(runTagging(options({ deps: harness().deps })), /not a moments\/1 file/);
    assert.equal(existsSync(path.join(analysis, TAGS_FILE)), false);
  });

  it("does not change moments.json", async () => {
    const before = readFileSync(path.join(analysis, MOMENTS_FILE), "utf8");
    await runTagging(options({ deps: harness().deps }));
    assert.equal(readFileSync(path.join(analysis, MOMENTS_FILE), "utf8"), before);
  });
});

describe("reliability rules and report accuracy", () => {
  const allYes = () => ok(Object.fromEntries(CUE_NAMES.map((cue) => [cue, true])));

  it("a button 'yes' is reported as unverified and needing a human label, never confirmed", async () => {
    const summary = await runTagging(options({ deps: harness(allYes).deps }));
    assert.match(summary.report, /unverified: the model said yes, but this cue cannot be trusted/);
    assert.match(summary.report, /needs a human label to be confirmed/);
    const buttonLine = summary.report.split("\n").find((l) => l.trim().startsWith("button_pressed") && l.includes("untrusted"))!;
    assert.match(buttonLine, /unverified 4/);
    assert.ok(!/verified [1-9]|confirmed [1-9]/.test(buttonLine.replace(/unverified \d+/, "")));
  });

  it("a human label verifies the button requirement in the report", async () => {
    writeFileSync(path.join(analysis, LABELS_FILE), JSON.stringify({ format: MOMENT_LABELS_FORMAT, labels: [{ key: "videos/a.mov|3|3", cue: "button_pressed", present: true }] }));
    const summary = await runTagging(options({ deps: harness(allYes).deps }));
    assert.match(summary.report, /status: verified/);
    assert.match(summary.report, /#2 a\.mov 3\.0-6\.0s: button_pressed verified/);
  });

  it("the report's coverage and unknowns match the saved file", async () => {
    const summary = await runTagging(options({ deps: harness().deps, budget: 3 }));
    assert.match(summary.report, /Coverage: 3 of 4 moments analysed \(75%\), 9\.0 s of 12\.0 s of footage\. Still open: 1 \(1 quiet\)\./);
    assert.match(summary.report, /unknown because moments are unanalysed/);
    assert.match(summary.report, /1 of 4 moments not analysed yet/);
  });

  it("lists the best moments per requirement, quiet ones marked, and sentences that need no shot", async () => {
    const h = harness((_n) => ok({ liquid_pouring: true, loose_material_or_spoon: false }));
    const summary = await runTagging(options({ deps: h.deps }));
    assert.match(summary.report, /It brews up to 3 quarts of iced tea\./);
    assert.match(summary.report, /liquid_pouring \[reliable\]/);
    assert.match(summary.report, /\(quiet\): liquid_pouring confirmed/);
    assert.match(summary.report, /only the product|cannot be shown/);
  });

  it("without a script the report still works", async () => {
    const summary = await runTagging(options({ deps: harness().deps, narration: undefined }));
    assert.match(summary.report, /No script was found/);
  });

  it("buildReport is deterministic and pure", () => {
    const file = parseTagsFile({ format: MOMENT_TAGS_FORMAT, panelVersion: PANEL_VERSION, model: "m", cues: [...CUE_NAMES], tags: {
      [momentKey(moments()[0])]: { sourceVideo: "videos/a.mov", startSeconds: 0, durationSeconds: 3, frames: [{ seconds: 1, role: "primary", answers: { liquid_pouring: true } }] },
    } });
    assert.equal(file.status, "ok");
    if (file.status !== "ok") return;
    const input = { moments: moments(), file: file.file, labels: [], requirements: extractRequirements(NARRATION, "Tester"), cues: [...CUE_NAMES], model: "m" };
    const snapshot = JSON.stringify(input);
    assert.equal(buildReport(input), buildReport(input));
    assert.equal(JSON.stringify(input), snapshot);
  });
});

describe("command line", () => {
  it("reads --budget and --force and rejects anything else", () => {
    assert.deepEqual(parseArguments([]), { force: false });
    assert.deepEqual(parseArguments(["--budget=5", "--force"]), { budget: 5, force: true });
    assert.deepEqual(parseArguments(["--budget=0"]), { budget: 0, force: false });
    for (const bad of ["--budget=-1", "--budget=x", "--budget=1.5", "--budget=", "--nope"]) assert.throws(() => parseArguments([bad]), bad);
  });
});
