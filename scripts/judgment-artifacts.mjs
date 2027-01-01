/**
 * The files that say what a run decided. The judge writes them, and a review
 * that takes an answer back writes them all again: whoever reads one of them
 * must not find a verdict that another one no longer holds.
 */
import { existsSync, writeFileSync } from "node:fs";
import { readArtifact, withSchema } from "./artifact-schema.mjs";
import { buildEvidenceManifest } from "./judge-verdict.mjs";
import { renderMarkdown } from "./judgment.mjs";
import { writeCtrf } from "./qa-ctrf.mjs";
import { appendVerdict } from "./qa-verdict-history.mjs";

/**
 * The judgment itself comes last. A review that breaks halfway leaves the one
 * it began with, so the next review finds the same answers to take back.
 *
 * `plannedChecks` is null when nobody knows any more what was planned. The run
 * then gets no manifest: one that is made up would call every check unplanned.
 *
 * @param {{ paths: Record<string, string>, page: string, judgment: any,
 *           plannedChecks: Array<{ checkId?: string, item: string }> | null }} input
 */
export function writeJudgmentArtifacts({ paths, page, judgment, plannedChecks }) {
  const { runId, judgedAt, checks, runnerEvidence } = judgment;
  writeFileSync(paths.hermesJudgmentMd, renderMarkdown(judgment));
  if (plannedChecks) {
    const manifest = withSchema(
      { runId, page, generatedAt: judgedAt, ...buildEvidenceManifest({ runId, plannedChecks, checks, runnerEvidence }) },
      "evidence-manifest"
    );
    writeFileSync(paths.evidenceManifestJson, `${JSON.stringify(manifest, null, 2)}\n`);
  }
  writeCtrf(paths.judgmentCtrfJson, judgment, { page });
  appendVerdict(paths.verdictHistoryJson, judgment);
  writeFileSync(paths.hermesJudgmentJson, `${JSON.stringify(judgment, null, 2)}\n`);
}

/** The checks the run had planned, as its manifest lists them, or null when the manifest is gone or another run's. */
export function readPlannedChecks(paths, runId) {
  if (!existsSync(paths.evidenceManifestJson)) return null;
  const manifest = readArtifact(paths.evidenceManifestJson, { kind: "evidence-manifest" });
  if (manifest.runId !== runId) return null;
  return (Array.isArray(manifest.items) ? manifest.items : [])
    .filter(({ planned }) => planned)
    .map(({ checkId, item }) => ({ ...(checkId ? { checkId } : {}), item }));
}
