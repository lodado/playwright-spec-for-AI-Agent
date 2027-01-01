/**
 * Judgment decisions — Core. How an agent's answer becomes the judgment the
 * pipeline stores, how that renders, which exit code it earns, and how a failed
 * attempt is retried.
 *
 * The agent attempt, the evidence file access and the judge-retry ledger line
 * arrive as arguments; the shell (`run-hermes-page-judge.mjs`) supplies them.
 */
import {
  AgentOutputError,
  EnvironmentError,
  EXIT_OK,
  EXIT_VERDICT_FAIL,
  isInterrupted,
} from "./errors.mjs";
import { decideSessions, listRunnerFiles, worstCause } from "./judge-verdict.mjs";
import { describeResult, situationLines, summarizeSituation } from "./situation-report.mjs";

const RECORDING_LABELS = { tracePath: "trace", harPath: "har", videoPath: "video" };

/** In a table row, free text may hold neither a line break nor a bare pipe. */
export function tableCell(value) {
  return String(value ?? "").replace(/\s+/g, " ").replace(/\|/g, "\\|").trim();
}

export function renderMarkdown(judgment) {
  const checkRows = (judgment.checks ?? []).map(check => {
    const detail = [check.detail, check.note && `Note: ${check.note}`].filter(Boolean).join(" ");
    return `| ${[describeResult(check), check.cause, check.item, check.promise, detail].map(tableCell).join(" | ")} |`;
  });

  return [
    `# Hermes QA Judgment — ${judgment.page}`,
    "",
    `- Status: **${judgment.status}**`,
    `- Cause: \`${judgment.cause}\``,
    `- Run: \`${judgment.runId}\` at ${judgment.judgedAt}`,
    `- Mode: \`browse\``,
    `- Page: \`${judgment.targetPath}\``,
    ...situationLines(summarizeSituation(judgment)).map(([label, text]) => `- ${label}: ${text}`),
    `- Plan source: ${judgment.planSource}`,
    `- Coverage: ${judgment.coverage.addressed}/${judgment.coverage.planned} planned checks addressed`,
    `- Source: ${judgment.source}`,
    ...(judgment.agentMeta
      ? [
          `- Adapter: ${judgment.agentMeta.adapter}${judgment.agentMeta.model ? ` (${judgment.agentMeta.model})` : ""}, ${Math.round(judgment.agentMeta.durationMs / 1000)}s`,
        ]
      : []),
    "",
    "## Summary",
    "",
    judgment.summary,
    "",
    ...(judgment.coverage.missing.length
      ? [
          "## Unaddressed planned checks",
          "",
          ...judgment.coverage.missing.map(item => `- ${item}`),
          "",
        ]
      : []),
    ...(checkRows.length
      ? [
          "## Checks",
          "",
          "| Result | Cause | Item | Promise | Detail |",
          "|--------|-------|------|---------|--------|",
          ...checkRows,
          "",
        ]
      : []),
    "## Evidence",
    "",
    ...(judgment.evidence?.length
      ? judgment.evidence.map(item => `- ${item}`)
      : ["- none"]),
    ...(judgment.runnerEvidence
      ? [
          "",
          "## Runner-captured evidence",
          "",
          ...(judgment.runnerEvidence.browserProvider?.name === "browserbase"
            ? [`- Browserbase session: [${judgment.runnerEvidence.browserProvider.sessionId}](https://www.browserbase.com/sessions/${encodeURIComponent(judgment.runnerEvidence.browserProvider.sessionId)})`]
            : []),
          ...[
            ...listRunnerFiles(judgment.runnerEvidence)
              .filter(({ kind }) => kind in RECORDING_LABELS)
              .map(({ kind, path }) => `- ${RECORDING_LABELS[kind]}: \`${path}\``),
            `- screenshots: ${judgment.runnerEvidence.screenshots?.length ?? 0}`,
            `- aria snapshots: ${judgment.runnerEvidence.ariaSnapshots?.length ?? 0}`,
            ...(judgment.runnerEvidence.violations ?? []).map(
              violation => `- violation: ${violation.kind} — ${violation.detail}`
            ),
          ].filter(Boolean),
        ]
      : []),
    "",
    "## Recommended action",
    "",
    judgment.recommendedAction || "none",
    "",
  ].join("\n");
}

export function verdictExitCode(status, failOn) {
  if (failOn === "never") return EXIT_OK;
  if (status === "fail") return EXIT_VERDICT_FAIL;
  if (status === "manual_review" && failOn === "manual_review") {
    return EXIT_VERDICT_FAIL;
  }
  return EXIT_OK;
}

/**
 * How a run settled which tests it judges. `source` says who decided: the
 * `survey` session, a person with the `flag` --state, or nobody, because every
 * document is read `always` or because the account is `unknown`. `change` says
 * that the account is no longer in the state the project expects, and `stopped`
 * what the guards kept the survey from doing.
 *
 * @typedef {import("./judge-situation.mjs").Situation &
 *   { source: "survey" | "flag" | "always" | "unknown", expected: string | null, change: string | null,
 *     stopped: Array<{ kind: string, detail: string }> }} SettledSituation
 */

/** Whether anybody looked at what the test is about. A skip looked at nothing, also when it was taken back later. */
export function wasJudged(check) {
  return (check.demotedFrom ?? check.result) !== "skip";
}

/**
 * The judgment record, before the shell stamps its schema. `io` is the
 * evidence file access (`evidenceIo` of node-io.mjs).
 *
 * `result.sessions` holds one entry per AI session: its answer, the checks it
 * covered and the evidence it may cite. `result.runnerEvidence` is the record
 * of the whole run. `lastJudged` says when each spec document was judged before.
 *
 * @param {{ run: any, plan: any, result: { sessions: any[], runnerEvidence: any, violations: any[] }, situation: SettledSituation,
 *           lastJudged: Record<string, string>, judgedAt: string }} inputs
 * @param {{ io: { fileExists: (path: string) => boolean, readText: (path: string) => string } }} ports
 */
export function buildJudgment({ run, plan, result, situation, lastJudged, judgedAt }, { io }) {
  const decision = decideSessions(result.sessions, {
    ...io,
    // A page judged in a state nobody asked for was not the test anyone
    // planned, so the run does not get to be green — but the reading still
    // stands, so this lowers the verdict instead of quarantining the run.
    violations: situation.change
      ? [...result.violations, { kind: "account-state-mismatch", detail: situation.change }]
      : result.violations,
  });
  // The checks below name the tests that were handed out.
  const { checkIds: _handedOut, ...account } = situation;
  const documentOf = new Map(plan.documents.flatMap(({ name, tests }) => tests.map(({ checkId }) => [checkId, name])));
  const policyOf = new Map(plan.plannedChecks.map(({ checkId, liveRunPolicy }) => [checkId, liveRunPolicy]));
  const checks = decision.checks.map(check => ({
    ...check,
    ...(documentOf.has(check.checkId) ? { document: documentOf.get(check.checkId) } : {}),
    ...(policyOf.get(check.checkId) ? { liveRunPolicy: policyOf.get(check.checkId) } : {}),
  }));
  const judgedFrom = name => checks.filter(check => check.document === name && wasJudged(check)).length;
  // A session's own record misses what the survey saw, and what a try saw that broke.
  const { violations } = decision;
  const runnerEvidence = violations.length ? { ...result.runnerEvidence, violations } : result.runnerEvidence ?? null;

  return {
    runId: run.runId,
    page: run.page,
    judgedAt,
    targetUrl: run.targetUrl,
    targetPath: run.targetPath,
    planSource: plan.planSource,
    specHash: plan.specHash,
    specDocHash: plan.specDocHash,
    situation: {
      ...account,
      documents: account.documents.map(document => {
        const judged = judgedFrom(document.name);
        const lastJudgedAt = judged ? undefined : lastJudged[document.name];
        return { ...document, judged, ...(lastJudgedAt ? { lastJudgedAt } : {}) };
      }),
    },
    status: decision.status,
    cause: decision.cause,
    summary: decision.summary,
    recommendedAction: decision.recommendedAction,
    source: decision.source,
    ...(decision.agentMeta ? { agentMeta: decision.agentMeta } : {}),
    checks,
    coverage: decision.coverage,
    evidence: decision.evidence,
    runnerEvidence,
  };
}

/**
 * Whether a run may keep the last verdict instead of judging again: a pass on
 * the same page, tests and sentences that passed every test which fits the
 * account now. An account without one such test has no pass to keep. That the
 * build is the same too is for the caller to know.
 *
 * @param {any} last the last judgment of the page, or null
 * @param {{ targetUrl: string, specHash: string, specDocHash: string }} now
 * @param {{ checkIds: string[], change: string | null }} situation
 */
export function stillAnswers(last, now, { checkIds, change }) {
  if (last?.status !== "pass" || ["targetUrl", "specHash", "specDocHash"].some(key => last[key] !== now[key])) return false;
  const passed = last.checks.filter(({ result }) => result === "pass").map(({ checkId }) => checkId);
  return !change && checkIds.length > 0 && checkIds.every(checkId => passed.includes(checkId));
}

/**
 * The review of this judgment. The one on disk may be about an earlier run,
 * when nobody reviewed the last one or its review broke, and says nothing then.
 */
export function reviewOf(judgment, review) {
  const reviewed = review?.reviewedRunId;
  return reviewed && judgment?.runId && reviewed !== judgment.runId ? null : review;
}

/** What a doubt calls the answer to a test that the run did not judge. */
export const LEFT_OUT = "left out";

/** The check as a person gets it: the doubt first, then what the judge saw. */
function takeBack({ skipReason: _settled, ...check }, { suggestedResult, reason }) {
  return {
    ...check,
    result: "manual_review",
    cause: suggestedResult === "fail" ? "PRODUCT_DEFECT" : "SPEC_GAP",
    demotedFrom: check.result,
    detail: `The review doubts this ${check.result}: ${reason}\nThe judge wrote: ${check.detail}`,
  };
}

/** Why a review flagged a run without naming an answer that it doubts. */
function objectionOf({ criteria = [], outvoted = [], summary }) {
  const failed = criteria.filter(({ verdict }) => verdict === "fail").map(({ id, detail }) => `${id} — ${detail}`);
  return [...failed, ...outvoted].join("; ") || summary;
}

const namesOf = tests => tests.map(({ item }) => item).join(", ");

/**
 * The judgment after its review. Every doubted answer goes to a person, and a
 * run the review flags is no pass any more, so nobody reads `pass` in one place
 * and a doubt in another. A review only lowers: the result it would rather have
 * seen is never taken over. Without anything to lower it returns the judgment
 * it was given.
 *
 * @template {{ status: string, cause: string, summary: string, recommendedAction: string, checks: any[] }} T
 * @param {T} judgment
 * @param {{ overallReview: string, summary: string, criteria: any[], doubts: any[], outvoted?: string[] }} review
 * @returns {T}
 */
export function applyReview(judgment, { doubts, ...review }) {
  const isAbout = (doubt, check) => (doubt.checkId ? doubt.checkId === check.checkId : doubt.item === check.item);
  const lowered = [];
  const checks = (judgment.checks ?? []).map(check => {
    const doubt = check.result === "manual_review" ? undefined : doubts.find(entry => isAbout(entry, check));
    if (!doubt) return check;
    lowered.push(takeBack(check, doubt));
    return lowered.at(-1);
  });
  const passed = judgment.status === "pass";
  const missed = doubts.filter(({ currentResult }) => currentResult === LEFT_OUT);
  const aboutMissed = `The review holds that this account should have been tested with: ${namesOf(missed)}.`;
  // No check changes for such a test, so a second review would say it again.
  const isNews = missed.length > 0 && !judgment.summary.includes(aboutMissed);
  if (!lowered.length && !isNews && !(passed && review.overallReview === "flagged")) return judgment;

  const toCheck = [...lowered, ...(isNews ? missed : [])];
  const findings = [
    lowered.length && `The review took back ${lowered.length} ${lowered.length === 1 ? "answer" : "answers"}: ${namesOf(lowered)}.`,
    isNews && aboutMissed,
  ].filter(Boolean).join(" ");
  return {
    ...judgment,
    ...(lowered.length ? { checks } : {}),
    ...(passed ? { status: "manual_review", cause: worstCause(lowered) } : {}),
    summary: `${judgment.summary}\n\n${findings || `The review does not stand behind this pass: ${objectionOf(review)}`}`,
    recommendedAction: [
      toCheck.length ? `Check by hand: ${namesOf(toCheck)}.` : "Read the review and check the page by hand.",
      // A run that passed had nothing to recommend.
      ...(passed ? [] : [judgment.recommendedAction]),
    ].filter(Boolean).join("\n"),
  };
}

/**
 * Bounded retries with cause routing. A flapping login or an unparseable answer
 * is worth one more attempt, a program that is not installed is not. Scenario
 * checks are never silently re-judged, so a completed judgment is returned as-is
 * however bad it is.
 *
 * `attempt` runs one judge attempt; `onRetry` receives the judge-retry entry
 * (attempt number, reason, error) for the shell to append to the ledger.
 *
 * @template T
 * @param {() => Promise<T> | T} attempt
 * @param {{ onRetry: (entry: { attempt: number, reason: string, error: string }) => void }} hooks
 * @returns {Promise<T>}
 */
export async function executeWithRetries(attempt, { onRetry }) {
  const budget = { environment: 2, agentOutput: 1 };
  for (let number = 1; ; number += 1) {
    try {
      return await attempt();
    } catch (error) {
      const kind =
        error instanceof EnvironmentError
          ? "environment"
          : error instanceof AgentOutputError
            ? "agentOutput"
            : null;
      // On exhaustion the last real failure is what propagates — never a
      // synthesised "final attempt" verdict.
      if (!kind || error.lasting || isInterrupted(error) || budget[kind] <= 0) throw error;
      budget[kind] -= 1;
      onRetry({ attempt: number, reason: kind, error: error.message });
    }
  }
}
