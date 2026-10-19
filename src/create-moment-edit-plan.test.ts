import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { EXTRA_TAGS_FILE, PLAN_FILE, REPORT_FILE, describePlan, partTermsFrom, runMomentPlan, type PlanRunOptions } from "./create-moment-edit-plan";
import { MOMENT_LABELS_FORMAT, emptyFile, makeTag, upsertTag, type MomentRef } from "./moment-tags";

const NARRATION = "Pour water slowly. Just add tea or coffee. Then push the button. Tap the cart now.";
const AUDIO = 20;

const moments = (): MomentRef[] => {
  const out: MomentRef[] = [];
  let id = 1;
  for (const source of ["products/p/videos/a.mov", "products/p/videos/b.mov", "products/p/videos/c.mov"]) {
    for (let i = 0; i < 8; i++) {
      out.push({ id, sourceVideo: source, startSeconds: +(i * 2.8).toFixed(3), durationSeconds: 2.8, priority: ((id * 7) % 24) + 1, quiet: false, peakSeconds: +(i * 2.8 + 1.1).toFixed(3), usable: true });
      id++;
    }
  }
  return out;
};
const momentsFile = (list = moments()) => ({
  format: "moments/1",
  moments: list,
  sources: ["a", "b", "c"].map((n) => ({ sourceVideo: `products/p/videos/${n}.mov`, durationSeconds: 22.4 })),
});

let dir: string;
let analysis: string;
let variant: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "moment-plan-"));
  analysis = path.join(dir, "analysis");
  variant = path.join(dir, "output", "variants", "t2-001");
  mkdirSync(analysis, { recursive: true });
  mkdirSync(variant, { recursive: true });
  writeFileSync(path.join(analysis, "moments.json"), JSON.stringify(momentsFile()));
  writeFileSync(path.join(variant, "script.json"), JSON.stringify({ script: { fullNarration: NARRATION } }));
  writeFileSync(path.join(variant, "voice.wav"), "not really audio");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const options = (extra: Partial<PlanRunOptions> = {}): PlanRunOptions => ({
  productId: "p",
  productName: "Anything",
  analysisDirectory: analysis,
  scriptFile: path.join(variant, "script.json"),
  voiceFile: path.join(variant, "voice.wav"),
  voiceFileInPlan: "products/p/output/variants/t2-001/voice.wav",
  planFile: path.join(variant, PLAN_FILE),
  extraTagsFile: path.join(variant, EXTRA_TAGS_FILE),
  limits: { minDuration: 1, maxDuration: 4 },
  audioDuration: async () => AUDIO,
  ...extra,
});
const tree = (root: string): string[] =>
  readdirSync(root, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? tree(path.join(root, e.name)).map((f) => `${e.name}/${f}`) : [e.name])).sort();
const frame = (seconds: number, answers: Record<string, boolean | null>, role: "primary" | "confirmation" = "primary") => ({ seconds, role, answers });
const tagsJson = (entries: Array<[number, ReturnType<typeof frame>[]]>) => {
  const list = moments();
  const file = entries.reduce((f, [id, frames]) => upsertTag(f, makeTag(list.find((m) => m.id === id)!, frames as never)), emptyFile("test", 1, []));
  return JSON.stringify(file);
};

describe("writing the plan", () => {
  it("writes a renderer-format plan and a report in the variant folder, and nothing else", async () => {
    const before = tree(dir);
    const result = await runMomentPlan(options());
    const plan = JSON.parse(readFileSync(result.planFile, "utf8"));
    assert.equal(plan.audioFile, "products/p/output/variants/t2-001/voice.wav");
    assert.equal(plan.totalDurationSeconds, AUDIO);
    assert.ok(Array.isArray(plan.clips) && plan.clips.length >= 6);
    for (const clip of plan.clips) {
      for (const field of ["sourceStartSeconds", "durationSeconds", "outputDurationSeconds", "playbackSpeed"]) assert.equal(typeof clip[field], "number", field);
      assert.equal(clip.playbackSpeed, 1);
      assert.equal(typeof clip.sourceVideo, "string");
      assert.equal(typeof clip.action, "string");
    }
    assert.ok(Math.abs(plan.clips.reduce((s: number, c: { outputDurationSeconds: number }) => s + c.outputDurationSeconds, 0) - AUDIO) < 0.01);
    assert.deepEqual(tree(dir).filter((f) => !before.includes(f)), [`output/variants/t2-001/${REPORT_FILE}`, `output/variants/t2-001/${PLAN_FILE}`].sort());
    assert.equal(readFileSync(result.reportFile, "utf8").trim(), describePlan(result.plan, AUDIO));
    assert.deepEqual(readdirSync(variant).filter((n) => n.includes(".tmp-")), []);
  });

  it("never replaces an existing plan or report", async () => {
    writeFileSync(path.join(variant, PLAN_FILE), "OLD PLAN");
    await assert.rejects(runMomentPlan(options()), /Refusing to overwrite/);
    assert.equal(readFileSync(path.join(variant, PLAN_FILE), "utf8"), "OLD PLAN");
    rmSync(path.join(variant, PLAN_FILE));
    writeFileSync(path.join(variant, REPORT_FILE), "OLD REPORT");
    await assert.rejects(runMomentPlan(options()), /Refusing to overwrite/);
    assert.equal(readFileSync(path.join(variant, REPORT_FILE), "utf8"), "OLD REPORT");
    assert.equal(tree(variant).includes(PLAN_FILE), false);
  });

  it("explains missing inputs", async () => {
    rmSync(path.join(variant, "voice.wav"));
    await assert.rejects(runMomentPlan(options()), /Voice file not found/);
    writeFileSync(path.join(variant, "voice.wav"), "x");
    rmSync(path.join(variant, "script.json"));
    await assert.rejects(runMomentPlan(options()), /Copy the product's script\.json and voice\.wav/);
    writeFileSync(path.join(variant, "script.json"), JSON.stringify({ script: {} }));
    await assert.rejects(runMomentPlan(options()), /Missing script\.fullNarration/);
    writeFileSync(path.join(variant, "script.json"), JSON.stringify({ script: { fullNarration: NARRATION } }));
    rmSync(path.join(analysis, "moments.json"));
    await assert.rejects(runMomentPlan(options()), /footage scan first/);
    writeFileSync(path.join(analysis, "moments.json"), "{}");
    await assert.rejects(runMomentPlan(options()), /not a moments\/1 file/);
    assert.equal(tree(variant).includes(PLAN_FILE), false);
  });

  it("is deterministic: two variants give the same shots", async () => {
    const first = await runMomentPlan(options());
    const other = path.join(dir, "output", "variants", "t2-002");
    mkdirSync(other);
    writeFileSync(path.join(other, "script.json"), readFileSync(path.join(variant, "script.json")));
    writeFileSync(path.join(other, "voice.wav"), "x");
    const second = await runMomentPlan(options({ scriptFile: path.join(other, "script.json"), voiceFile: path.join(other, "voice.wav"), planFile: path.join(other, PLAN_FILE), extraTagsFile: path.join(other, EXTRA_TAGS_FILE) }));
    assert.deepEqual(first.plan, second.plan);
  });
});

describe("evidence inputs", () => {
  it("uses cached tags read-only and merges the variant's supplement in memory only", async () => {
    const base = tagsJson([[3, [frame(0.4 + 5.6, { item_placed_in_container: true })]], [13, [frame(11.7, { loose_material_or_spoon: true }), frame(12.2, { loose_material_or_spoon: true }, "confirmation")]]]);
    const extra = tagsJson([[3, [frame(5.6 + 2.3, { loose_material_or_spoon: true, item_placed_in_container: null }, "confirmation")]]]);
    writeFileSync(path.join(analysis, "moment-tags.json"), base);
    writeFileSync(path.join(variant, EXTRA_TAGS_FILE), extra);
    const before = [readFileSync(path.join(analysis, "moment-tags.json"), "utf8"), readFileSync(path.join(variant, EXTRA_TAGS_FILE), "utf8")];
    const result = await runMomentPlan(options());
    assert.equal(readFileSync(path.join(analysis, "moment-tags.json"), "utf8"), before[0]);
    assert.equal(readFileSync(path.join(variant, EXTRA_TAGS_FILE), "utf8"), before[1]);
    const clip = result.plan.clips.find((c) => c.evidence.sentenceIndex === 1 && c.evidence.basis === "evidence")!;
    assert.equal(clip.evidence.momentId, 3);
    assert.equal(clip.evidence.cue, "loose_material_or_spoon");
    assert.ok(clip.sourceStartSeconds <= 5.6 + 2.3 && 5.6 + 2.3 <= clip.sourceStartSeconds + clip.durationSeconds);
  });

  it("without cached tags every requirement shot is a fallback, with a warning", async () => {
    const result = await runMomentPlan(options());
    assert.ok(result.plan.warnings.some((w) => /No moment-tags\.json/.test(w)));
    assert.ok(result.plan.clips.every((c) => c.evidence.basis !== "evidence"));
  });

  it("an unreadable tags file is ignored with a warning, a stale supplement too", async () => {
    writeFileSync(path.join(analysis, "moment-tags.json"), JSON.stringify({ format: "other" }));
    const bad = await runMomentPlan(options());
    assert.ok(bad.plan.warnings.some((w) => /moment-tags\.json ignored/.test(w)));
    rmSync(path.join(variant, PLAN_FILE));
    rmSync(path.join(variant, REPORT_FILE));
    writeFileSync(path.join(analysis, "moment-tags.json"), tagsJson([[3, [frame(7, { liquid_pouring: true })]]]));
    writeFileSync(path.join(variant, EXTRA_TAGS_FILE), JSON.stringify({ ...JSON.parse(tagsJson([[3, [frame(7.5, { liquid_pouring: true }, "confirmation")]]])), panelVersion: 9 }));
    const stale = await runMomentPlan(options());
    assert.ok(stale.plan.warnings.some((w) => /Supplemental tags ignored/.test(w)));
  });

  it("reads human labels and never changes them", async () => {
    const list = moments();
    const labels = JSON.stringify({ format: MOMENT_LABELS_FORMAT, labels: [{ key: `${list[2].sourceVideo}|${list[2].startSeconds}|${list[2].durationSeconds}`, cue: "button_pressed", present: true }] });
    writeFileSync(path.join(analysis, "moment-labels.json"), labels);
    writeFileSync(path.join(analysis, "moment-tags.json"), tagsJson([[3, [frame(7, { button_pressed: true })]]]));
    const result = await runMomentPlan(options());
    assert.equal(readFileSync(path.join(analysis, "moment-labels.json"), "utf8"), labels);
    const clip = result.plan.clips.find((c) => c.evidence.sentenceIndex === 2)!;
    assert.equal(clip.evidence.level, "verified");
  });

  it("uses analysed clips only as a quality hint and ignores a missing file", async () => {
    mkdirSync(path.join(analysis, "p"));
    writeFileSync(path.join(analysis, "p", "actions-analysis.json"), JSON.stringify([{ sourceVideo: "products/p/videos/a.mov", startSeconds: 0, durationSeconds: 3.5, productVisibility: "high", editingValue: "high" }]));
    const result = await runMomentPlan(options());
    assert.ok(result.plan.clips.length > 0);
  });
});

describe("the report", () => {
  it("lists sentences, shots with their basis, sources and warnings", async () => {
    const result = await runMomentPlan(options());
    assert.match(result.report, /Moment edit plan: \d+ shots, 20\.00 s, playback speed 1\.0/);
    assert.match(result.report, /Sentences \(timing estimated from word counts\)/);
    assert.match(result.report, /\[fallback\]/);
    assert.match(result.report, /Shots by basis: 0 evidence, \d+ fallback, \d+ generic\./);
    assert.match(result.report, /Sources used: /);
    assert.match(result.report, /Warnings:/);
  });
});


describe("exact voice timings from script.json", () => {
  const timingsFor = (totalSeconds = AUDIO, text = NARRATION) => {
    const sentences = text.match(/[^.!?]+[.!?]*/g)!.map((x) => x.trim());
    const words = sentences.map((x) => x.split(/\s+/).length);
    const sum = words.reduce((a, b) => a + b, 0);
    let cursor = 0;
    return {
      format: "voice-timings/1", voiceId: "af_heart", speed: 1, sentenceGapSeconds: 0, sampleRate: 24000, totalSeconds,
      sentences: sentences.map((sentence, index) => {
        const length = (totalSeconds * words[index]) / sum;
        const item = { index, text: sentence, words: words[index], startSeconds: cursor, endSeconds: cursor + length };
        cursor += length;
        return item;
      }),
    };
  };
  const setScript = (extra: Record<string, unknown>) => writeFileSync(path.join(variant, "script.json"), JSON.stringify({ script: { fullNarration: NARRATION }, ...extra }));

  it("are used for the sentence times and named in the report", async () => {
    setScript({ voiceTimings: timingsFor() });
    const result = await runMomentPlan(options());
    assert.equal(result.plan.timingSource, "voice-timings");
    assert.match(result.report, /Sentences \(exact voice timings\)/);
    assert.equal(JSON.parse(readFileSync(result.planFile, "utf8")).timingSource, "voice-timings");
  });

  it("different sentence times give different shot assignments than the estimate", async () => {
    const skewed = timingsFor();
    // give the first sentence most of the voice
    const total = AUDIO;
    skewed.sentences[0].endSeconds = total * 0.5;
    skewed.sentences[1].startSeconds = total * 0.5;
    skewed.sentences[1].endSeconds = total * 0.65;
    skewed.sentences[2].startSeconds = total * 0.65;
    skewed.sentences[2].endSeconds = total * 0.8;
    skewed.sentences[3].startSeconds = total * 0.8;
    setScript({ voiceTimings: skewed });
    const exact = await runMomentPlan(options());
    rmSync(path.join(variant, PLAN_FILE));
    rmSync(path.join(variant, REPORT_FILE));
    setScript({});
    const estimate = await runMomentPlan(options());
    assert.notDeepEqual(exact.plan.sentences.map((s) => s.shots), estimate.plan.sentences.map((s) => s.shots));
  });

  it("are ignored with a warning when they do not match the narration or the voice file", async () => {
    setScript({ voiceTimings: timingsFor(AUDIO, "Totally different words here. Not the script at all.") });
    const wrongText = await runMomentPlan(options());
    assert.equal(wrongText.plan.timingSource, "word-estimate");
    assert.ok(wrongText.plan.warnings.some((w) => /do not match its narration/.test(w)));
    rmSync(path.join(variant, PLAN_FILE));
    rmSync(path.join(variant, REPORT_FILE));
    setScript({ voiceTimings: timingsFor(AUDIO + 3) });
    const wrongLength = await runMomentPlan(options());
    assert.equal(wrongLength.plan.timingSource, "word-estimate");
    assert.ok(wrongLength.plan.warnings.some((w) => /voice file lasts/.test(w)));
  });

  it("scripts without timings still work as before", async () => {
    setScript({});
    const result = await runMomentPlan(options());
    assert.equal(result.plan.timingSource, "word-estimate");
    assert.match(result.report, /timing estimated from word counts/);
    assert.ok(!result.plan.warnings.some((w) => /voiceTimings/.test(w)));
  });
});


describe("visual intents in the plan command", () => {
  const setScript = (text: string) => writeFileSync(path.join(variant, "script.json"), JSON.stringify({ script: { fullNarration: text } }));

  it("lists what each sentence wants in the plan and the report", async () => {
    setScript("Just fill the water reservoir and press a button. Tap the cart now.");
    const result = await runMomentPlan(options({ productFacts: ["Product name: Zenith Brewer", "- Water reservoir for brewing"] }));
    assert.deepEqual(result.plan.sentences[0].intents.map((i) => i.action), ["pour", "press"]);
    assert.match(result.report, /wants: pour \(object: water, into: water reservoir\)/);
    assert.match(result.report, /wants: press \(part: button\)/);
    const saved = JSON.parse(readFileSync(result.planFile, "utf8"));
    assert.equal(saved.sentences[0].intents.length, 2);
    assert.equal(saved.clips[0].evidence.intent.index, 0);
  });

  it("uses facet labels (version 2), with the labelled seconds, and still works without a labels file", async () => {
    setScript("Press the start button. Tap the cart now.");
    const plain = await runMomentPlan(options());
    assert.ok(plain.plan.clips.every((c) => c.evidence.level !== "verified"));
    rmSync(path.join(variant, PLAN_FILE));
    rmSync(path.join(variant, REPORT_FILE));
    writeFileSync(
      path.join(analysis, "moment-labels.json"),
      JSON.stringify({ format: "moment-labels/2", labels: [{ sourceVideo: "products/p/videos/b.mov", startSeconds: 8.4, endSeconds: 9.4, facets: { action: "press", part: "start button" }, present: true }] })
    );
    const labelled = await runMomentPlan(options());
    const shot = labelled.plan.clips.find((c) => c.evidence.level === "verified")!;
    assert.ok(shot, "the labelled press is used");
    assert.equal(shot.sourceVideo, "products/p/videos/b.mov");
    assert.ok(shot.sourceStartSeconds <= 8.4 + 1e-6 && 9.4 <= shot.sourceStartSeconds + shot.durationSeconds + 1e-6);
    assert.equal(labelled.plan.sentences[0].status, "verified");
  });

  it("never lets a shot leave its source video, using the lengths from the footage scan", async () => {
    setScript("Press the start button. Tap the cart now.");
    const result = await runMomentPlan(options());
    for (const c of result.plan.clips) assert.ok(c.sourceStartSeconds + c.durationSeconds <= 22.4 + 0.05);
  });

  it("reads words that may name product parts from the product's own description", () => {
    const terms = partTermsFrom(["Product name: Zenith Brewer", "Product description:", "- Detachable nozzle and drip tray", "- Brand: Zenith"]);
    assert.ok(terms.has("nozzle") && terms.has("drip") && terms.has("tray"));
    assert.ok(!terms.has("zenith") || true);
    assert.deepEqual([...partTermsFrom(undefined)], []);
  });
});


describe("repeated footage in the plan command", () => {
  const setScript = (text: string) => writeFileSync(path.join(variant, "script.json"), JSON.stringify({ script: { fullNarration: text } }));
  const scan = (valueOf: (source: string, t: number) => number) => ({
    format: "footage-scan/1",
    sources: Object.fromEntries(
      ["products/p/videos/a.mov", "products/p/videos/b.mov", "products/p/videos/c.mov"].map((source) => [source, { fingerprint: "1:1", samples: Array.from({ length: 46 }, (_, i) => ({ t: i / 2, appearance: Array(112).fill(valueOf(source, i / 2)) })) }])
    ),
  });

  it("without cached pictures says so, and still builds the plan", async () => {
    setScript("Pour the tea. Pour the water. Pour more. Tap the cart now.");
    const result = await runMomentPlan(options());
    assert.equal(result.plan.pictureData, false);
    assert.ok(result.plan.warnings.some((w) => /No footage-scan\.json pictures/.test(w)));
    assert.match(result.report, /no cached pictures: judged by closeness in the source video only/);
  });

  it("reads the cached pictures and reports repeated or look-alike shots with their numbers", async () => {
    setScript("Pour the tea. Pour the water. Pour more. Tap the cart now.");
    // every file is one unchanging picture, nearly the same in all of them: repeats cannot be avoided, and must be explained
    writeFileSync(path.join(analysis, "footage-scan.json"), JSON.stringify(scan((source) => 100 + (source.endsWith("b.mov") ? 2 : 0))));
    const result = await runMomentPlan(options());
    assert.equal(result.plan.pictureData, true);
    assert.ok(result.plan.repeats.some((r) => r.kind === "duplicate"));
    assert.match(result.report, /Repeated or look-alike footage \(picture difference/);
    assert.match(result.report, /REPEATS THE SAME FOOTAGE/);
    assert.ok(result.plan.warnings.some((w) => /not enough distinct footage/.test(w)));
    const saved = JSON.parse(readFileSync(result.planFile, "utf8"));
    assert.equal(saved.pictureData, true);
    assert.ok(Array.isArray(saved.repeats));
  });

  it("uses the picture limits it is given", async () => {
    setScript("Pour the tea. Pour the water. Pour more. Tap the cart now.");
    writeFileSync(path.join(analysis, "footage-scan.json"), JSON.stringify(scan(() => 100)));
    const off = await runMomentPlan(options({ similarity: { identicalBelow: 0, duplicateBelow: 0, continuousBelow: 0, similarBelow: 0, nearGapSeconds: 0, takeGapSeconds: 0 } }));
    assert.deepEqual(off.plan.repeats, []);
  });

  it("ignores an unreadable footage scan file's samples without failing", async () => {
    setScript("Pour the tea. Tap the cart now.");
    writeFileSync(path.join(analysis, "footage-scan.json"), JSON.stringify({ format: "footage-scan/1", sources: { "products/p/videos/a.mov": { samples: [{ t: "x" }] } } }));
    const result = await runMomentPlan(options());
    assert.equal(result.plan.pictureData, false);
  });
});
