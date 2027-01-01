/**
 * What a report says about the account of a run — Core.
 *
 * A verdict holds for the situation it was judged in. Every report that names
 * one therefore says which situation that was, and which spec documents nobody
 * judged, or a green page would hide the plans it was never checked on.
 *
 * The facts are words the survey chose, so whoever renders them treats them as
 * text of an agent. What the account page itself said stays in the judgment.
 *
 * It also says how far a pass goes: a judge that had to stop before the step
 * that confirms never saw what the step brings.
 */
import { describeFacts } from "./judge-situation.mjs";

/** Whether a test passed although its policy kept the judge from the step that confirms. */
const isUnconfirmed = ({ result, liveRunPolicy }) => result === "pass" && liveRunPolicy === "judgment-interaction-no-confirm";

/** What a table says of one check: its result, and what a reader has to know to trust it. */
export function describeResult(check) {
  if (check.demotedFrom) return `${check.result} (was ${check.demotedFrom})`;
  return isUnconfirmed(check) ? "pass (not confirmed)" : check.result;
}

/** What stands in for the account when nobody read it, by who chose the tests. */
const NOT_READ = {
  flag: "not read, --state chose the tests",
  always: "not read, no test depends on it",
  unknown: "not read, the runner had no signed-in browser of its own; every test was judged",
};

/**
 * @typedef {object} SituationSummary
 * @property {string} account the facts a capture shows, or why there are none
 * @property {Array<{ name: string, tests: number, judged: number }>} judged documents with a test that was judged
 * @property {Array<{ name: string, tests: number, lastJudgedAt: string | null }>} notJudged the others; `lastJudgedAt` is null when no run on record judged them
 * @property {Array<{ item: string, document: string, because: string }>} leftOut every test that the survey found not to fit the account
 * @property {number} fitting how many tests do fit it: neither the survey nor the test's own session said otherwise
 * @property {string[]} unconfirmed the tests that passed without the step that confirms, which their policy forbids
 * @property {string[]} stopped what the guards kept the survey from doing
 */

const describeReason = ({ name, value }) => `${name}: ${value}`;

/** @returns {SituationSummary | null} null for a judgment that version 8 wrote: it names an account state, but not what was judged for it */
export function summarizeSituation(judgment) {
  const situation = judgment?.situation;
  if (!situation) return null;
  const { source, facts, documents, leftOut, stopped } = situation;
  const checks = judgment.checks ?? [];
  const ofAnotherAccount = checks.filter(({ skipReason }) => skipReason === "not-applicable");
  return {
    account: NOT_READ[source] ?? (describeFacts(facts) || "nothing that a capture shows"),
    judged: documents.filter(({ judged }) => judged > 0).map(({ name, tests, judged }) => ({ name, tests, judged })),
    notJudged: documents
      .filter(({ judged }) => judged === 0)
      .map(({ name, tests, lastJudgedAt }) => ({ name, tests, lastJudgedAt: lastJudgedAt ?? null })),
    leftOut: leftOut.map(({ item, document, because }) => ({ item, document, because: describeReason(because) })),
    fitting: documents.reduce((count, { tests }) => count + tests, 0) - leftOut.length - ofAnotherAccount.length,
    unconfirmed: checks.filter(isUnconfirmed).map(({ item }) => item),
    stopped: stopped.map(({ kind, detail }) => `${kind} ${detail}`),
  };
}

const countTests = count => `${count} ${count === 1 ? "test" : "tests"}`;

/**
 * The head of a report: a label and a text per line.
 *
 * @param {SituationSummary | null} summary
 * @returns {Array<[label: string, text: string]>}
 */
export function situationLines(summary) {
  if (!summary) return [];
  const { account, judged, notJudged, fitting, unconfirmed } = summary;
  const lastCheck = at => (at ? `last judged ${at.slice(0, 10)}` : "no verdict on record");
  const nothing = `nothing, ${fitting === 0 ? "no test fits this account" : "every test that fits this account was skipped"}`;
  return [
    ["Account", account],
    ["Judged", judged.map(({ name, tests, judged: count }) => `${name}.md (${count} of ${countTests(tests)})`).join(", ") || nothing],
    ...(notJudged.length
      ? [["Not judged", notJudged.map(({ name, tests, lastJudgedAt }) => `${name}.md (${countTests(tests)}, ${lastCheck(lastJudgedAt)})`).join(", ")]]
      : []),
    ...(unconfirmed.length
      ? [["Not confirmed", `${countTests(unconfirmed.length)} passed up to the step that confirms, where the policy stops the judge`]]
      : []),
  ];
}
