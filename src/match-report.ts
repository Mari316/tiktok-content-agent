import { readFile } from "node:fs/promises";
import path from "node:path";
import { loadConfig, resolveProjectPath } from "./config";
import { buildMatchReport, type AnalyzedClip, type PlanShot } from "./clip-matching";

// Read-only diagnostic: how well do the clips of an existing edit plan fit their sentences?
// No AI and no files are written. Use VARIANT to inspect a variant's plan.
async function main() {
  const config = loadConfig();
  const planFile = resolveProjectPath(config.media.planFile);
  const analysisFile = resolveProjectPath(
    path.join(config.paths.analysisDirectory, config.project.id, "actions-analysis.json")
  );

  const plan = JSON.parse(await readFile(planFile, "utf8")) as { clips: PlanShot[]; mode?: string };
  const analysis = JSON.parse(await readFile(analysisFile, "utf8")) as AnalyzedClip[];

  if (!plan.clips.some((clip) => (clip.narration ?? "").trim())) {
    console.log("This plan has no narration (music-only); there is nothing to match.");
    return;
  }

  const report = buildMatchReport(plan.clips, analysis, config.product.name);

  console.log(`Plan: ${planFile}`);
  console.log(`Product: ${config.product.name}\n`);
  console.table(
    report.rows.map((row) => ({
      shot: row.shot,
      sentence: row.sentence.length > 46 ? `${row.sentence.slice(0, 45)}…` : row.sentence,
      wants: row.intent.join("+"),
      clipShows: row.clipKinds.join("+") || "-",
      match: row.match,
      verdict: row.verdict,
    }))
  );

  const count = (verdict: string) => report.rows.filter((row) => row.verdict === verdict).length;
  console.log(
    `Shots: good ${count("good")}, weak ${count("weak")}, none ${count("none")}, ` +
      `not visualizable ${count("n/a")} (of ${report.rows.length})`
  );
  console.log(
    `Clips with a specific cue: ${report.informativeClips} of ${report.totalClips}; ` +
      `kinds present in the footage: ${report.distinctKinds.join(", ") || "none"}`
  );
  if (report.distinctKinds.length <= 1 && report.totalClips > 1) {
    console.log("Note: all clips look alike to the analysis, so clip choice cannot follow the script.");
  }
  if (report.gaps.length > 0) {
    console.log("\nFootage gaps (no clip in the whole footage fits the sentence):");
    for (const gap of report.gaps) {
      console.log(`- "${gap.sentence}" -> ${gap.suggestion}`);
    }
  } else {
    console.log("\nNo footage gaps found by this heuristic.");
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
