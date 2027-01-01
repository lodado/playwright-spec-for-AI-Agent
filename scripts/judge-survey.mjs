/**
 * Finds out which of a page's tests fit the live account, before one is judged
 * — Shell. It runs the survey session and puts the outcome on record. What the
 * session is asked and what its answer is worth is decided in
 * judge-situation.mjs.
 */
import { EnvironmentError } from "./errors.mjs";
import { capturesPages, runAgentInBrowser, stopsRequests, usesBrowserTools } from "./judge-agent-session.mjs";
import {
  SURVEY_CHECK_ID,
  SURVEY_MAX_TURNS,
  buildSurveyPrompt,
  decideSituation,
  describeFacts,
  findAccountChange,
  needsSurvey,
  parseStateOverride,
  renderSurveyDocuments,
} from "./judge-situation.mjs";
import { dedupeViolations, findCapturesOf } from "./judge-verdict.mjs";
import { maskEmailAddresses } from "./mask-email.mjs";
import { evidenceIo, ledgerIo } from "./node-io.mjs";
import { appendRunEvent } from "./qa-run-ledger.mjs";
import { isAuthRequired } from "./staging-qa-config.mjs";

/** @import { Situation, SituationDocument } from "./judge-situation.mjs" */
/** @import { SettledSituation } from "./judgment.mjs" */

const SURVEY_NOTES = {
  survey: "one AI session reads the account first and picks the tests that fit it",
  flag: "none, --state chooses the tests",
  always: "none, every document is read for every account",
  unknown: "none, the runner has no signed-in browser of its own to read the account in. "
    + "Every test is judged; --state chooses them by hand",
};

/**
 * What happens before the first test, and what nobody takes care of then.
 *
 * @param {any} run
 * @param {SettledSituation["source"]} source
 */
export function describeSurvey({ cloud, config: { expectedAccountState } }, source) {
  const isSurveyed = source === "survey";
  return [
    SURVEY_NOTES[source],
    ...(isSurveyed && cloud ? ["A rented browser stops no request, so only the prompt keeps that session from writing"] : []),
    ...(!isSurveyed && expectedAccountState ? [`The expectedAccountState ${expectedAccountState} is not checked`] : []),
  ].join(". ");
}

/**
 * Who decides which tests are judged. Nobody has to when a person chose them or
 * when they do not depend on the account. Nobody can when the runner does not
 * see the page, or when the agent would have to log in first: a login is a
 * write, and the survey may write nothing.
 *
 * @param {any} run
 * @param {SituationDocument[]} documents
 * @returns {SettledSituation["source"]}
 */
export function whoDecides(run, documents) {
  if (parseStateOverride(run.argv)) return "flag";
  if (!needsSurvey(documents)) return "always";
  const isSignedIn = run.preauthenticated || !isAuthRequired(run.config);
  return isSignedIn && capturesPages(run) ? "survey" : "unknown";
}

export function buildSurveyQuery(run, { stagingLogin, documents }) {
  return buildSurveyPrompt({ stagingLogin, accountUrl: run.accountUrl, documents, opensDocuments: usesBrowserTools(run) });
}

/** What the live guards report. Anything else was only noticed, not stopped. */
const GUARDED = new Set(["off-origin-navigation", "blocked-mutation", "blocked-off-site-mutation"]);

/**
 * Tells what the guards stopped from what happened. The former reached nothing
 * and no test was under way, so it goes on record without counting against the
 * run: an account page links to its payment provider, and many pages post
 * statistics by themselves.
 */
function splitStopped(run, seen) {
  const isStopped = ({ kind }) => stopsRequests(run) && GUARDED.has(kind);
  return { stopped: dedupeViolations(seen.filter(isStopped)), happened: seen.filter(violation => !isStopped(violation)) };
}

/** Every test on a page nobody can read would fail to run in the same way, one session at a time. */
function assertReadable({ page, saw }, stopped) {
  if (String(page).trim().toLowerCase() !== "blocked") return;
  const seen = maskEmailAddresses(String(saw || "nothing it could name"));
  throw new EnvironmentError(`The target page could not be read, so no test was judged. The agent saw: ${seen}`, {
    hint: [
      "Open the page with the QA account. A session that expired needs a new login; an error there can also be the product's.",
      ...(stopped.length
        ? [`The run writes nothing and stays on the site while it reads the account. It stopped: ${stopped.map(({ detail }) => detail).join(", ")}. If the page needs that, choose the tests with --state.`]
        : []),
    ].join(" "),
  });
}

/** @returns {Promise<Situation & { stopped: SettledSituation["stopped"] }>} */
async function surveyAccount(run, plan, { ask, violations, remoteSession }) {
  const { adapter, paths, runId } = run;
  const seen = [];
  const { raw, runnerEvidence, ownEvidence } = await ask(async () => {
    const session = await runAgentInBrowser(run, {
      query: buildSurveyQuery(run, plan),
      maxTurns: adapter.capabilities.supportsMaxTurns ? SURVEY_MAX_TURNS : null,
      label: `${paths.slug}-${runId}-state`,
      // An account page is where a plan is cancelled. What a test may write is no permission to write there.
      readOnly: true,
      plannedChecks: [{ checkId: SURVEY_CHECK_ID }],
      documents: renderSurveyDocuments(plan.documents),
      violations: seen,
      remoteSession,
      options: {
        paths: { ...paths, hermesQuery: paths.hermesDetectQuery, hermesRawOutput: paths.hermesDetectRawOutput },
        secrets: plan.secrets,
        // An agent that could not read the page has no facts to give.
        requiredKeys: ["page"],
        mode: "browse",
      },
    });
    assertReadable(session.raw, splitStopped(run, seen).stopped);
    return session;
  }, { stage: "survey" });
  const { stopped, happened } = splitStopped(run, seen);
  violations.push(...happened);

  const captures = [
    ...(runnerEvidence?.ariaSnapshots ?? []),
    ...(ownEvidence?.checkpoints ?? []).flatMap(checkpoint => checkpoint.evidenceRefs),
  ];
  const situation = decideSituation(raw, {
    documents: plan.documents,
    opened: usesBrowserTools(run) ? ownEvidence.documents : null,
    capturesOf: quotes => findCapturesOf(quotes, captures, evidenceIo),
  });
  return { ...situation, stopped };
}

/**
 * Settles which tests the run judges.
 *
 * @param {any} run
 * @param {any} plan the plan with every test the run may judge
 * @param {{ ask: <T>(session: () => Promise<T>, details: object) => Promise<T>, violations: any[], remoteSession: any }} session
 *   `ask` runs an agent session, and runs it again when it breaks
 * @returns {Promise<SettledSituation>}
 */
export async function settleSituation(run, plan, session) {
  const { config, page, paths, runId } = run;
  const source = whoDecides(run, plan.documents);
  const expected = config.expectedAccountState || null;
  const isSurveyed = source === "survey";
  if (source === "unknown" || (isSurveyed ? run.cloud : expected)) console.warn(`Account survey: ${describeSurvey(run, source)}.`);
  if (!isSurveyed) return { ...plan.situation, source, expected, change: null, stopped: [] };

  const situation = await surveyAccount(run, plan, session);
  const { facts, documents, checkIds, leftOut, stopped } = situation;
  const change = findAccountChange(expected, plan.documents, situation);
  appendRunEvent(paths.runsLedger, {
    runId, kind: "judge-situation", page, account: describeFacts(facts), judged: checkIds.length, leftOut: leftOut.length, expected, change, stopped,
  }, { io: ledgerIo });
  const used = documents.filter(document => document.judged > 0).map(document => document.name);
  console.log(`Account: ${describeFacts(facts) || "nothing that a capture shows"}`);
  if (stopped.length) console.log(`Stopped while the account was read: ${stopped.map(({ kind, detail }) => `${kind} ${detail}`).join(", ")}`);
  console.log(`Judging ${checkIds.length} of ${checkIds.length + leftOut.length} tests${used.length ? `, from ${used.join(", ")}` : ""}`);
  return { ...situation, source, expected, change };
}
