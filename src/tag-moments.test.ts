import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync, utimesSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { LABELS_FILE, TAGS_FILE, buildReport, parseArguments, runTagging, type TaggingOptions } from "./tag-moments";
import { MOMENTS_FILE } from "./scan-footage";
import { PANEL_VERSION, type VisionDeps } from "./moment-vision";
import { MOMENT_LABELS_FORMAT, MOMENT_TAGS_FORMAT, cueEvidence, momentKey, parseTagsFile, type MomentRef } from "./moment-tags";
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
  const prompts: string[] = [];
  const deps: VisionDeps = {
    runFfmpeg: async (args) => {
      asked.push(Number(args[args.indexOf("-ss") + 1]));
      return { stdout: JPEG, stderr: "", code: 0 };
    },
    fetchImpl: (async (_url: string, init: RequestInit) => {
      prompts.push(JSON.parse(init.body as string).messages[0].content);
      return script(asked.length, asked[asked.length - 1]);
    }) as unknown as typeof fetch,
    sleep: async () => undefined,
  };
  return { deps, asked, prompts };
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

describe("optional second frames", () => {
  // First frames: 'brews' is met (pouring yes everywhere); 'add tea' has one item yes at -ss 4 (moment 2).
  const firstPass = (_n: number, at: number) => ok({ liquid_pouring: true, item_placed_in_container: at === 4 });
  const secondFrameAnswer = () => ok({ item_placed_in_container: true, loose_material_or_spoon: false });
  const firstThenSecond = (firstCalls: number) => (n: number, at: number) => (n <= firstCalls ? firstPass(n, at) : secondFrameAnswer());

  it("is off by default: no second frames, no summary, same file as before", async () => {
    const h = harness(firstPass);
    const summary = await runTagging(options({ deps: h.deps }));
    assert.equal(summary.secondPass, undefined);
    assert.equal(h.asked.length, 4);
    assert.ok(Object.values(readTags().tags).every((t: any) => t.frames.length === 1));
    assert.ok(!/Second frames/.test(summary.report));
  });

  it("adds frames only to the chosen moments, after the first pass, keeping first frames byte for byte", async () => {
    await runTagging(options({ deps: harness(firstPass).deps }));
    const before = readTags();
    const h = harness(secondFrameAnswer);
    const summary = await runTagging(options({ deps: h.deps, secondFrames: 3 }));
    const pass = summary.secondPass!;
    assert.ok(pass.selected.length >= 1 && pass.selected.length <= 3);
    assert.equal(h.asked.length, pass.selected.length);
    assert.equal(pass.done, pass.selected.length);
    const after = readTags();
    for (const [key, tag] of Object.entries(after.tags) as Array<[string, any]>) {
      assert.deepEqual(tag.frames[0], before.tags[key].frames[0], "first frame untouched");
    }
    const withSecond = Object.values(after.tags).filter((t: any) => t.frames.length === 2);
    assert.equal(withSecond.length, pass.selected.length);
    for (const t of withSecond as any[]) assert.equal(t.frames[1].role, "confirmation");
    assert.match(summary.report, /Second frames \(limit 3 in total, 0 already in the file\)/);
  });

  it("asks only the unmet sentence's cues on the second frame, never the button", async () => {
    await runTagging(options({ deps: harness(firstPass).deps }));
    const h = harness(secondFrameAnswer);
    await runTagging(options({ deps: h.deps, secondFrames: 4 }));
    assert.ok(h.prompts.length > 0);
    for (const prompt of h.prompts) {
      assert.ok(!prompt.includes("button_pressed"));
      assert.ok(prompt.includes("loose_material_or_spoon") && prompt.includes("item_placed_in_container"));
      assert.ok(!prompt.includes("liquid_pouring"));
    }
    for (const t of Object.values(readTags().tags) as any[]) {
      for (const f of t.frames.slice(1)) assert.deepEqual(Object.keys(f.answers).sort(), ["item_placed_in_container", "loose_material_or_spoon"]);
    }
  });

  it("the limit is a total for the file: a repeat run does no new Vision work, a larger limit adds more", async () => {
    const secondNo = () => ok({ item_placed_in_container: false, loose_material_or_spoon: false });
    await runTagging(options({ deps: harness(firstPass).deps }));
    const first = await runTagging(options({ deps: harness(secondNo).deps, secondFrames: 2 }));
    assert.equal(first.secondPass!.done, 2);
    const again = harness(secondNo);
    const second = await runTagging(options({ deps: again.deps, secondFrames: 2 }));
    assert.equal(again.asked.length, 0);
    assert.equal(second.secondPass!.alreadyInFile, 2);
    assert.equal(second.secondPass!.selected.length, 0);
    const more = harness(secondNo);
    const third = await runTagging(options({ deps: more.deps, secondFrames: 4 }));
    assert.equal(more.asked.length, 2);
    assert.equal(third.secondPass!.alreadyInFile, 2);
  });

  it("two agreeing frames make an uncertain cue likely, never confirmed, and the report says so", async () => {
    await runTagging(options({ deps: harness(firstPass).deps }));
    const summary = await runTagging(options({ deps: harness(secondFrameAnswer).deps, secondFrames: 3 }));
    const tags = parseTagsFile(readTags());
    assert.equal(tags.status, "ok");
    if (tags.status !== "ok") return;
    const levels = Object.values(tags.file.tags).map((t) => cueEvidence("item_placed_in_container", t).level);
    assert.ok(levels.includes("likely"));
    assert.ok(!levels.includes("confirmed") && !levels.includes("verified"));
    assert.match(summary.report, /item_placed_in_container .*likely/);
  });

  it("waits for the first pass: nothing is spent while moments still lack a first frame", async () => {
    const h = harness(firstPass);
    const summary = await runTagging(options({ deps: h.deps, budget: 2, secondFrames: 4 }));
    assert.equal(h.asked.length, 2);
    assert.match(summary.secondPass!.skipped ?? "", /still need their first frame/);
    assert.equal(summary.secondPass!.selected.length, 0);
  });

  it("does nothing without a script", async () => {
    const h = harness(firstPass);
    const summary = await runTagging(options({ deps: h.deps, narration: undefined, secondFrames: 4 }));
    assert.equal(h.asked.length, 4);
    assert.match(summary.secondPass!.skipped ?? "", /no script/);
  });

  it("a failed second frame is not stored and is tried again next time", async () => {
    await runTagging(options({ deps: harness(firstPass).deps }));
    const failing = harness(() => new Response("busy", { status: 503 }));
    const summary = await runTagging(options({ deps: failing.deps, secondFrames: 2 }));
    assert.equal(summary.secondPass!.done, 0);
    assert.equal(summary.secondPass!.failed.length, summary.secondPass!.selected.length);
    assert.ok(Object.values(readTags().tags).every((t: any) => t.frames.length === 1));
    const retry = harness(secondFrameAnswer);
    const again = await runTagging(options({ deps: retry.deps, secondFrames: 2 }));
    assert.equal(again.secondPass!.done, again.secondPass!.selected.length);
    assert.ok(again.secondPass!.done >= 1);
  });

  it("a fatal Ollama error stops the second pass and keeps what is saved", async () => {
    await runTagging(options({ deps: harness(firstPass).deps }));
    let n = 0;
    const h = harness(() => {
      if (++n === 2) throw new TypeError("fetch failed");
      return secondFrameAnswer();
    });
    const summary = await runTagging(options({ deps: h.deps, secondFrames: 4 }));
    assert.ok(summary.fatal);
    assert.equal(h.asked.length, 2);
    assert.equal(summary.secondPass!.done, 1);
    assert.equal(Object.values(readTags().tags).filter((t: any) => t.frames.length === 2).length, 1);
  });

  it("never touches human labels or moments.json, and leaves no temporary files", async () => {
    await runTagging(options({ deps: harness(firstPass).deps }));
    const labels = JSON.stringify({ format: MOMENT_LABELS_FORMAT, labels: [] });
    writeFileSync(path.join(analysis, LABELS_FILE), labels);
    const moments = readFileSync(path.join(analysis, MOMENTS_FILE), "utf8");
    await runTagging(options({ deps: harness(secondFrameAnswer).deps, secondFrames: 4 }));
    assert.equal(readFileSync(path.join(analysis, LABELS_FILE), "utf8"), labels);
    assert.equal(readFileSync(path.join(analysis, MOMENTS_FILE), "utf8"), moments);
    assert.deepEqual(readdirSync(analysis).filter((n) => n.includes(".tmp-")), []);
  });

  it("with --force the first frames are redone and second frames are chosen again", async () => {
    await runTagging(options({ deps: harness(firstPass).deps }));
    await runTagging(options({ deps: harness(secondFrameAnswer).deps, secondFrames: 2 }));
    const h = harness(firstThenSecond(4));
    const summary = await runTagging(options({ deps: h.deps, force: true, secondFrames: 2 }));
    assert.equal(h.asked.length, 4 + summary.secondPass!.selected.length);
  });
});

describe("command line", () => {
  it("reads --budget and --force and rejects anything else", () => {
    assert.deepEqual(parseArguments([]), { force: false });
    assert.deepEqual(parseArguments(["--budget=5", "--force"]), { budget: 5, force: true });
    assert.deepEqual(parseArguments(["--budget=0"]), { budget: 0, force: false });
    assert.deepEqual(parseArguments(["--second-frames=8"]), { force: false, secondFrames: 8 });
    assert.deepEqual(parseArguments(["--second-frames=0", "--budget=3"]), { budget: 3, force: false, secondFrames: 0 });
    for (const bad of ["--second-frames=-1", "--second-frames=x", "--second-frames=", "--second-frames=2.5"]) assert.throws(() => parseArguments([bad]), bad);
    for (const bad of ["--budget=-1", "--budget=x", "--budget=1.5", "--budget=", "--nope"]) assert.throws(() => parseArguments([bad]), bad);
  });
});
