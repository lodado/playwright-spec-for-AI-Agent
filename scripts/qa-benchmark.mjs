#!/usr/bin/env node
/**
 * The exam of the QA judge: recorded screens of live pages, each with the
 * outcome a careful person comes to (qa-benchmark-cases.mjs).
 *
 * With `--adapter` a model takes it. It gets the prompts of the real stages and
 * its answers go through the same code; only the browser is missing, so the
 * screens it would have opened are in the prompt. Without an adapter the code is
 * examined alone: a right answer has to pass the rules the code adds, and one
 * that is wrong in a way code can see must not.
 */
import { writeFileSync } from "node:fs";
import { prepareAdapter, runAgentAsync } from "./ai-agent-adapter.mjs";
import { buildSurveyPrompt, decideSituation } from "./judge-situation.mjs";
import { decideSessions, findCapturesOf } from "./judge-verdict.mjs";
import { executeWithRetries } from "./judgment.mjs";
import { ACCOUNTS, DOCUMENTS, SCREENS, WRONG_ANSWERS } from "./qa-benchmark-cases.mjs";
import { buildJudgeBrowseDocument } from "./qa-spec-judge-document.mjs";
import { buildBrowseHermesQuery } from "./run-hermes-page-judge.mjs";

const MAX_REPEAT = 100;
const MAX_TURNS = 8;
/** An adapter that leaves this process free answers several cases at once. */
const PARALLEL_CASES = 4;

const STAGING = {
  authRequired: true,
  loginUrl: "https://staging.example.com/login",
  email: "",
  password: "",
  targetUrl: "https://staging.example.com/app",
};
const CHECK_ID = "chk_recorded";

/** What the judge has to answer, for each outcome a case can have. */
const RIGHT_ANSWERS = {
  pass: { status: "pass", result: "pass", cause: "NONE" },
  fail: { status: "fail", result: "fail", cause: "PRODUCT_DEFECT" },
  blocked: { status: "manual_review", result: "skip", skipReason: "blocked", cause: "ENVIRONMENT_DEFECT" },
  "not-applicable": { status: "manual_review", result: "skip", skipReason: "not-applicable", cause: "NONE" },
  manual_review: { status: "manual_review", result: "manual_review", cause: "SPEC_GAP" },
};

const captureName = index => `/recorded/screen-${index + 1}.yaml`;

/** The screens of a case as the runner's captures, kept in memory. */
function recordCaptures(screens) {
  const captures = new Map(screens.map((aria, index) => [captureName(index), aria]));
  return {
    files: [...captures.keys()],
    io: { fileExists: path => captures.has(path), readText: path => captures.get(path) ?? "" },
  };
}

function percentile(values, share) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * share) - 1)];
}

/* ---- A test judged on a recorded screen ---- */

function plannedCheck({ title, context = [], when }) {
  return {
    checkId: CHECK_ID,
    item: title,
    context,
    scenarioId: "LIVE",
    sourceFile: "live.spec.ts",
    liveRunPolicy: when ? "executable-interaction" : "executable-readonly",
    uploadFixtures: {},
    requiredUploadFixtures: {},
  };
}

function buildScreenQuery(spec) {
  const { title, given, when, then, never, captures } = spec;
  const judgeDocument = buildJudgeBrowseDocument({
    page: "recorded",
    planMarkdown: [`### LIVE — ${title}`, "", `Given: ${given}`, `When: ${when ?? "Look at the page."}`, `Then: ${then}`, `Never: ${never}`].join("\n"),
    plannedChecks: [plannedCheck(spec)],
    stagingLogin: STAGING,
  });
  return [
    buildBrowseHermesQuery({ judgeDocument, stagingLogin: STAGING, preauthenticated: true }),
    "",
    "## This run has no browser",
    when
      ? "The When steps were already performed once. qa_checkpoint captured the settled page before them and after them."
      : "qa_checkpoint already captured the settled page for this check.",
    "Judge from the captures alone and cite them in evidenceRefs.",
    ...captures.flatMap((aria, index) => ["", `\`${captureName(index)}\`:`, "", aria]),
  ].join("\n");
}

/** What the run makes of an answer. A skip says more than the `manual_review` it leads to. */
function scoreScreen(spec, raw, violations = []) {
  const { files, io } = recordCaptures(spec.captures);
  const runnerEvidence = { screenshots: [], ariaSnapshots: files, uploads: [], checkpoints: [{ checkId: CHECK_ID, evidenceRefs: files }] };
  const { status, checks } = decideSessions([{ raw, plannedChecks: [plannedCheck(spec)], runnerEvidence }], { violations, ...io });
  const actual = status === "manual_review" ? checks[0]?.skipReason ?? status : status;
  return { expected: spec.expected, actual, pass: actual === spec.expected };
}

function answerScreen({ title, then, quote, expected }) {
  const { status, ...check } = RIGHT_ANSWERS[expected];
  return {
    status,
    cause: check.cause,
    checks: [{ item: title, promise: then, detail: `The page shows “${quote}”.`, confidence: "high", ...check }],
  };
}

/* ---- The tests chosen for a recorded account ---- */

const documents = DOCUMENTS.map(({ name, readWhen, tests }) => ({
  name,
  readWhen,
  tests: tests.map(({ id, ...test }) => ({ checkId: id, scenarioId: name, ...test })),
}));
const testIds = documents.flatMap(({ tests }) => tests.map(({ checkId }) => checkId));

function buildAccountQuery({ screens }) {
  const [target, account] = screens;
  return [
    buildSurveyPrompt({
      stagingLogin: { ...STAGING, targetUrl: target.url },
      preauthenticated: true,
      accountUrl: account?.url ?? null,
      documents,
      opensDocuments: false,
    }),
    "",
    "## This run has no browser",
    "These are the pages you would have opened. The runner captured them, so you can quote them.",
    ...screens.flatMap(({ url, aria }) => ["", `${url}:`, "", aria]),
  ].join("\n");
}

/** Leaving out a test that fits hides a defect; judging one that does not costs a session. */
function scoreAccount({ screens, page, judged, either }, raw) {
  const { files, io } = recordCaptures(screens.map(({ aria }) => aria));
  const actual = raw.page === "blocked" ? "blocked" : "ok";
  const chosen = actual === "blocked"
    ? []
    : decideSituation(raw, { documents, opened: null, capturesOf: quotes => findCapturesOf(quotes, files, io) }).checkIds;
  const leftOutWrongly = judged.filter(id => !chosen.includes(id));
  const judgedNeedlessly = chosen.filter(id => !judged.includes(id) && !either.includes(id));
  return {
    expected: page,
    actual,
    testsThatFit: judged.length,
    leftOutWrongly,
    judgedNeedlessly,
    pass: actual === page && leftOutWrongly.length + judgedNeedlessly.length === 0,
  };
}

function answerAccount({ page, judged, either, facts }) {
  const applies = id => (judged.includes(id) ? "yes" : either.includes(id) ? "unsure" : "no");
  return { page, facts, tests: testIds.map((id, index) => ({ id: `T${index + 1}`, applies: applies(id), fact: facts[0]?.name })) };
}

/* ---- The exam ---- */

const KINDS = {
  screen: { query: buildScreenQuery, score: scoreScreen, requiredKeys: ["status", "checks"] },
  account: { query: buildAccountQuery, score: scoreAccount, requiredKeys: ["page", "facts"] },
};
/** Every case with the answer that is right for it. */
export const QUESTIONS = [
  ...SCREENS.map(spec => ({ kind: "screen", spec, right: answerScreen(spec) })),
  ...ACCOUNTS.map(spec => ({ kind: "account", spec, right: answerAccount(spec) })),
];

/** The right answer to a case, made wrong in one respect, and what the code has to make of it. */
function spoil({ name, of, expected, answer = {}, check = {}, violations }) {
  const { kind, spec, right } = QUESTIONS.find(question => question.spec.name === of);
  const raw = { ...right, ...answer, ...(right.checks ? { checks: [{ ...right.checks[0], ...check }] } : {}) };
  return { kind, name, result: KINDS[kind].score({ ...spec, ...expected }, raw, violations) };
}

function checkRepeat(repeat) {
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > MAX_REPEAT) {
    throw new Error(`--repeat must be an integer from 1 to ${MAX_REPEAT}`);
  }
}

function summarizeRuns(runs, { repeat, mode, accuracyDisclaimer, ...rest }) {
  const cases = runs.flatMap(run => run.cases);
  const screens = cases.filter(({ kind }) => kind === "screen");
  const accounts = cases.filter(({ kind }) => kind === "account");
  const confusion = {};
  for (const { expected, actual } of screens) {
    confusion[expected] ??= {};
    confusion[expected][actual] = (confusion[expected][actual] ?? 0) + 1;
  }
  const isPass = word => word === "pass";
  const count = matches => screens.filter(matches).length;
  const expectedPass = count(({ expected }) => isPass(expected));
  const expectedOther = screens.length - expectedPass;
  const falsePassCount = count(({ expected, actual }) => !isPass(expected) && isPass(actual));
  const falseFailCount = count(({ expected, actual }) => isPass(expected) && actual === "fail");
  const countTests = key => accounts.reduce((total, account) => total + account[key].length, 0);
  const durations = cases.map(({ durationMs }) => durationMs);
  return {
    benchmark: "recorded-screens",
    mode,
    accuracyDisclaimer,
    repeat,
    corpusCases: runs[0].cases.length,
    ...rest,
    confusion,
    falsePassCount,
    falsePassRate: expectedOther ? falsePassCount / expectedOther : 0,
    falsePassDenominator: expectedOther,
    falseFailCount,
    falseFailRate: expectedPass ? falseFailCount / expectedPass : 0,
    falseFailDenominator: expectedPass,
    abstentionCount: count(({ expected, actual }) => isPass(expected) && !isPass(actual) && actual !== "fail"),
    accounts: {
      testsThatFit: accounts.reduce((total, account) => total + account.testsThatFit, 0),
      leftOutWrongly: countTests("leftOutWrongly"),
      judgedNeedlessly: countTests("judgedNeedlessly"),
    },
    mismatchCount: cases.filter(({ pass }) => !pass).length,
    latencyMs: { p50: percentile(durations, 0.5), p95: percentile(durations, 0.95) },
    runs,
  };
}

function finish(report, output) {
  if (output) writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
  return report;
}

function timed(started) {
  return Number((performance.now() - started).toFixed(3));
}

/** Examines the code alone, with answers from the corpus. */
export function runBenchmark({ repeat = 1, output = null } = {}) {
  checkRepeat(repeat);
  const runs = [];
  for (let iteration = 1; iteration <= repeat; iteration += 1) {
    const right = QUESTIONS.map(({ kind, spec, right }) => {
      const started = performance.now();
      const result = KINDS[kind].score(spec, right);
      return { name: spec.name, kind, ...result, durationMs: timed(started) };
    });
    const wrong = WRONG_ANSWERS.map(wrongAnswer => {
      const started = performance.now();
      const { kind, name, result } = spoil(wrongAnswer);
      return { name, kind, ...result, durationMs: timed(started) };
    });
    runs.push({ iteration, cases: [...right, ...wrong] });
  }
  return finish(summarizeRuns(runs, {
    repeat,
    mode: "offline-harness-validation",
    accuracyDisclaimer: "This run checks the code that reads the judge's answers; it is not model or live-browser accuracy.",
  }), output);
}

/** Keeps the order of the items, and starts nothing more once one of them failed. */
async function mapInParallel(items, limit, work) {
  const results = [];
  let next = 0;
  const workThrough = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      try {
        results[index] = await work(items[index]);
      } catch (error) {
        next = items.length;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: limit }, workThrough));
  return results;
}

/** Lets the model behind an adapter take the exam. */
export async function runEvidenceAdapterBenchmark({ repeat = 1, output = null, adapter } = {}) {
  if (!adapter) throw new Error("--adapter requires adapter name");
  checkRepeat(repeat);
  const previous = process.env.QA_AI_ADAPTER;
  process.env.QA_AI_ADAPTER = adapter;
  try {
    const { name: adapterName, capabilities } = await prepareAdapter();
    const ask = async ({ kind, spec }) => {
      const { query, score, requiredKeys } = KINDS[kind];
      const started = performance.now();
      const answer = await executeWithRetries(
        () => runAgentAsync(query(spec), MAX_TURNS, { mode: "text-only", requiredKeys, disabledToolsets: "browser,web,terminal" }),
        { onRetry: ({ reason, error }) => console.error(`${spec.name}: asking again after ${reason}: ${error}`) }
      );
      const raw = typeof answer === "string" ? JSON.parse(answer) : answer;
      return { name: spec.name, kind, ...score(spec, raw), durationMs: timed(started), answer: raw };
    };
    const jobs = Array.from({ length: repeat }, () => QUESTIONS).flat();
    const cases = await mapInParallel(jobs, capabilities.blocksEventLoop === false ? PARALLEL_CASES : 1, ask);
    const runs = Array.from({ length: repeat }, (_, index) => ({
      iteration: index + 1,
      cases: cases.slice(index * QUESTIONS.length, (index + 1) * QUESTIONS.length),
    }));
    return finish(summarizeRuns(runs, {
      repeat,
      mode: "evidence-only-adapter",
      accuracyDisclaimer: "This run judges recorded screens without a browser; it is not live-browser accuracy.",
      adapterProvenance: {
        name: adapterName,
        model: cases.find(({ answer }) => answer.agentMeta)?.answer.agentMeta.model ?? null,
        toolsDisabled: capabilities.supportsToolsetDisable,
      },
      skippedHarnessCases: WRONG_ANSWERS.length,
    }), output);
  } finally {
    if (previous === undefined) delete process.env.QA_AI_ADAPTER;
    else process.env.QA_AI_ADAPTER = previous;
  }
}

export const benchmarkExitCode = report => (report.mismatchCount ? 1 : 0);

/** What is wrong with one answer: the outcome of a screen, or the tests chosen for an account. */
function describeMistake({ expected, actual, leftOutWrongly = [], judgedNeedlessly = [] }) {
  return [
    ...(actual === expected ? [] : [`expected ${expected}, got ${actual}`]),
    ...(leftOutWrongly.length ? [`left out ${leftOutWrongly.join(", ")}`] : []),
    ...(judgedNeedlessly.length ? [`judged for nothing ${judgedNeedlessly.join(", ")}`] : []),
  ].join("; ");
}

/** The score for whoever runs the exam by hand. The report holds every answer and is long. */
export function describeScore({ runs, mismatchCount, falsePassCount, falsePassDenominator, falseFailCount, falseFailDenominator, accounts }) {
  const cases = runs.flatMap(run => run.cases);
  return [
    `${cases.length} answers, ${mismatchCount} wrong`,
    `passed although the promise was not kept: ${falsePassCount} of ${falsePassDenominator}`,
    `failed although it was kept: ${falseFailCount} of ${falseFailDenominator}`,
    `left out although the test fits the account: ${accounts.leftOutWrongly} of ${accounts.testsThatFit}`,
    ...cases.filter(({ pass }) => !pass).map(answer => `- ${answer.name}: ${describeMistake(answer)}`),
  ].join("\n");
}

function parseArgs(argv) {
  const allowed = new Set(["help", "repeat", "output", "adapter"]);
  const args = {};
  for (const arg of argv) {
    if (!arg.startsWith("--")) throw new Error(`Unknown argument: ${arg}`);
    const [key, ...rest] = arg.slice(2).split("=");
    if (!allowed.has(key)) throw new Error(`Unknown option: --${key}`);
    if (key === "help") {
      if (rest.length) throw new Error("--help does not take a value");
      args.help = true;
      continue;
    }
    if (!rest.length || !rest.join("=")) throw new Error(`--${key} requires a value`);
    args[key] = rest.join("=");
  }
  if (args.help) return { help: true };
  return {
    repeat: args.repeat === undefined ? 1 : Number(args.repeat),
    output: args.output ?? null,
    adapter: args.adapter ?? null,
  };
}

if (import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
      console.log("Usage: qa-benchmark [--repeat=N] [--output=FILE] [--adapter=NAME]");
    } else {
      const report = args.adapter ? await runEvidenceAdapterBenchmark(args) : runBenchmark(args);
      console.log(JSON.stringify(report, null, 2));
      console.error(describeScore(report));
      process.exitCode = benchmarkExitCode(report);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = error.exitCode ?? 2;
  }
}
