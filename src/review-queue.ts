// E1: which visual requirements of a script are not yet backed by good evidence, and where a human
// could look to settle them. Pure and read-only: no files, no AI, no product names. Answering the
// queue is optional (see footage-labels.ts); the plan is built either way, with honest fallbacks.

import { facetsForCue, type FootageLabel } from "./footage-labels.js";
import { matchRequirements, type HumanLabel, type MatchStatus, type MomentRef, type MomentTagsFile, type RankedMoment } from "./moment-tags.js";
import { extractRequirements, type VisualRequirement } from "./visual-requirements.js";

export const DEFAULT_REVIEW_CANDIDATES = 3;

export type ReviewCandidate = {
  momentId: number;
  sourceVideo: string;
  startSeconds: number;
  endSeconds: number;
  peakSeconds: number;
  quiet: boolean;
  priority: number;
  // The best automatic evidence for this window, if any.
  level: RankedMoment["level"];
  cue?: string;
};

export type ReviewItem = {
  sentenceIndex: number;
  sentence: string;
  // The cues the sentence asks to see, with how far each can be trusted.
  wants: string[];
  status: MatchStatus;
  reason: string;
  // True when the candidates are only the most active windows, not windows with evidence.
  candidatesAreGuesses: boolean;
  candidates: ReviewCandidate[];
  // A label to copy into moment-labels.json (version 2) and edit: the seconds, the facets, present.
  template: FootageLabel & { note: string };
  // Commands that print one frame of each candidate, to look at it.
  preview: string[];
};

export type ReviewQueue = {
  items: ReviewItem[];
  // Sentence numbers (1-based) per outcome.
  satisfied: number[];
  notNeeded: number[];
};

export type ReviewInput = {
  narration: string;
  productName: string;
  moments: MomentRef[];
  tags?: MomentTagsFile;
  // Labels already applied to windows (footage-labels.ts: applyFootageLabels).
  labels?: HumanLabel[];
  // Current fingerprint per source video, copied into the templates.
  fingerprints?: Record<string, string>;
  // Where a source video lives, for the preview commands.
  resolveSource?: (source: string) => string;
  candidatesPerItem?: number;
};

const SATISFIED: ReadonlySet<MatchStatus> = new Set<MatchStatus>(["verified", "confirmed"]);

function reasonFor(match: ReturnType<typeof matchRequirements>[number], requirement: VisualRequirement): string {
  const untrustedOnly = requirement.cues.every((cue) => cue.tier === "untrusted");
  switch (match.status) {
    case "unverified":
      return "the model said yes somewhere, but this kind of cue cannot be confirmed automatically: only a human label can";
    case "not_found":
      return "no analysed window shows it";
    case "unknown":
      return `${match.totalMoments - match.analyzedMoments} of ${match.totalMoments} windows are not analysed yet (run tag-moments)`;
    default:
      return untrustedOnly
        ? "only a human label can confirm it"
        : `only a weak automatic match (${match.status}): a human label would make it certain`;
  }
}

export function buildReviewQueue(input: ReviewInput): ReviewQueue {
  const requirements = extractRequirements(input.narration, input.productName);
  const usable = input.moments.filter((moment) => moment.usable !== false);
  const matches = matchRequirements(requirements, usable, input.tags, input.labels ?? []);
  const limit = Math.max(1, input.candidatesPerItem ?? DEFAULT_REVIEW_CANDIDATES);
  const queue: ReviewQueue = { items: [], satisfied: [], notNeeded: [] };

  matches.forEach((match, index) => {
    const requirement = requirements[index];
    if (match.status === "not_needed") queue.notNeeded.push(index + 1);
    else if (SATISFIED.has(match.status)) queue.satisfied.push(index + 1);
    else {
      const withEvidence = match.ranked.filter((item) => item.score > 0);
      const picked = (withEvidence.length > 0 ? withEvidence : match.ranked).slice(0, limit);
      const candidates: ReviewCandidate[] = picked.map((item) => ({
        momentId: item.id,
        sourceVideo: item.sourceVideo,
        startSeconds: item.startSeconds,
        endSeconds: Math.round((item.startSeconds + item.durationSeconds) * 1000) / 1000,
        peakSeconds: item.peakSeconds ?? item.startSeconds + item.durationSeconds / 2,
        quiet: item.quiet,
        priority: item.priority,
        level: item.level,
        ...(item.cue ? { cue: item.cue } : {}),
      }));
      const primary = requirement.cues.find((cue) => cue.role === "primary") ?? requirement.cues[0];
      const first = candidates[0];
      queue.items.push({
        sentenceIndex: index,
        sentence: requirement.sentence,
        wants: requirement.cues.map((cue) => `${cue.cue.replace(/_/g, " ")} [${cue.tier}${cue.role === "supporting" ? ", hint" : ""}]`),
        status: match.status,
        reason: reasonFor(match, requirement),
        candidatesAreGuesses: withEvidence.length === 0,
        candidates,
        template: {
          sourceVideo: first?.sourceVideo ?? "",
          ...(first && input.fingerprints?.[first.sourceVideo] ? { fingerprint: input.fingerprints[first.sourceVideo] } : {}),
          startSeconds: first?.startSeconds ?? 0,
          endSeconds: first?.endSeconds ?? 0,
          facets: primary ? facetsForCue(primary.cue) : {},
          ...(primary ? { cue: primary.cue } : {}),
          present: true,
          note: "REVIEW: set the seconds to when you actually see it (or present to false if it is not there), check the facets, then add this entry to moment-labels.json",
        },
        preview: candidates.map(
          (candidate) =>
            `ffmpeg -ss ${candidate.peakSeconds.toFixed(2)} -i "${input.resolveSource ? input.resolveSource(candidate.sourceVideo) : candidate.sourceVideo}" -frames:v 1 -vf scale=360:-2 /tmp/review_${candidate.momentId}.jpg`
        ),
      });
    }
  });
  return queue;
}

const range = (candidate: ReviewCandidate) => `${candidate.startSeconds.toFixed(2)}-${candidate.endSeconds.toFixed(2)} s`;

export function formatReviewQueue(queue: ReviewQueue): string {
  const lines: string[] = [];
  lines.push(
    `Review queue: ${queue.items.length} visual requirement(s) without confirmed footage` +
      `${queue.satisfied.length ? `; sentence(s) ${queue.satisfied.join(", ")} already confirmed` : ""}` +
      `${queue.notNeeded.length ? `; sentence(s) ${queue.notNeeded.join(", ")} need no specific shot` : ""}.`
  );
  lines.push("Answering is optional: without labels the plan uses honest fallback shots.");
  for (const item of queue.items) {
    lines.push("", `${item.sentenceIndex + 1}. "${item.sentence}"`);
    lines.push(`   looking for: ${item.wants.join(" or ") || "-"}`);
    lines.push(`   status: ${item.status}: ${item.reason}`);
    lines.push(`   ${item.candidatesAreGuesses ? "windows to look at (the most active ones, no evidence yet)" : "windows with some evidence"}:`);
    for (const candidate of item.candidates) {
      lines.push(
        `     #${candidate.momentId} ${candidate.sourceVideo.split("/").pop()} ${range(candidate)}${candidate.quiet ? " (quiet)" : ""}` +
          `${candidate.cue ? `: ${candidate.cue.replace(/_/g, " ")} ${candidate.level}` : ""}`
      );
    }
    if (item.preview.length) lines.push("   to see a frame:", ...item.preview.map((command) => `     ${command}`));
    lines.push("   label to copy (edit the seconds first):", ...JSON.stringify(item.template, null, 2).split("\n").map((line) => `     ${line}`));
  }
  return lines.join("\n");
}
