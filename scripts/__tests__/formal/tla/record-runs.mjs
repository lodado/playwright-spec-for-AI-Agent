#!/usr/bin/env node
/**
 * Runs the real judge stage with a real browser and stand-in CLIs, once per way
 * a run can end, and asks TLC whether the model can do what the run did:
 *
 *   TLA2TOOLS_JAR=~/tools/tla/tla2tools.jar node scripts/__tests__/formal/tla/record-runs.mjs
 *
 * Needs Node 22.15 or newer for module hooks. Exits 1 when the model cannot
 * follow a run, or when it can follow one that was tampered with.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadSpecSourceFiles } from "../../../qa-spec-artifacts.mjs";
import { installFakeClis } from "../../fake-ai-cli.mjs";
import { writeCurrentSpecDocs } from "../../spec-doc-fixture.mjs";
import { inTurns, runTlc } from "./check.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const scripts = join(here, "../../..");
const cfg = readFileSync(join(here, "JudgeSession.cfg"), "utf8");
const constants = cfg.slice(cfg.indexOf("CONSTANTS"), cfg.indexOf("INVARIANTS"));

/** Two tests, each in a document for one plan. The account under test is on a trial. */
const BY_PLAN = { states: ["ACTIVE", "TRIAL"], survey: true };
const NOT_FOR_US = { states: ["ACTIVE", "FREE"], survey: true };
const ONE_TEST = { states: ["TRIAL"] };
const JUDGED = { outcome: "judged", status: "pass", exitCode: 0 };
const KEPT = { ...JUDGED, outcome: "kept" };
const FAILED = { outcome: "failed", exitCode: 3 };

/**
 * `agents` counts the CLIs that must have started: a run that never got that
 * far shows nothing. `passed` are the tests that an earlier run passed, whose
 * verdict this one may keep.
 */
const RUNS = [
  { name: "two tests", ...BY_PLAN, survey: false, ending: "work", ...JUDGED, agents: 2 },
  { name: "a survey, then the one test that fits", ...BY_PLAN, ending: "work", ...JUDGED, agents: 2 },
  { name: "a survey that finds no test for this account", ...NOT_FOR_US, ending: "work", ...JUDGED, status: "manual_review", agents: 1 },
  { name: "a survey of an account whose test passed last time", ...BY_PLAN, ending: "work", passed: [2], ...KEPT, agents: 1 },
  { name: "the tests of the last pass, without a survey", ...ONE_TEST, ending: "work", passed: [1], ...KEPT, agents: 0 },
  { name: "a public page", ...ONE_TEST, ending: "work", isPublic: true, ...JUDGED, agents: 1 },
  { name: "answers without evidence", ...ONE_TEST, ending: "answer", ...JUDGED, status: "manual_review", agents: 1 },
  { name: "a survey whose answers are not JSON", ...BY_PLAN, ending: "not json", ...FAILED, agents: 2, exitCode: 4 },
  { name: "a CLI that crashes", ...ONE_TEST, ending: "crash", ...FAILED, agents: 3 },
  { name: "a CLI that times out", ...ONE_TEST, ending: "hang", timeoutMs: 1500, ...FAILED, agents: 3 },
  { name: "no CLI on this machine", ...ONE_TEST, ending: null, ...FAILED, agents: 0 },
  { name: "no agent-browser on this machine", ...BY_PLAN, ending: "work", agentBrowser: null, ...FAILED, agents: 0 },
  { name: "Ctrl+C while the agent works", ...ONE_TEST, ending: "hang", signal: "SIGINT", outcome: "interrupted", agents: 1, exitCode: 130 },
  { name: "SIGTERM while the agent works", ...ONE_TEST, ending: "hang", signal: "SIGTERM", outcome: "interrupted", agents: 1, exitCode: 143 },
  { name: "SIGTERM while the account is read", ...BY_PLAN, ending: "hang", signal: "SIGTERM", outcome: "interrupted", agents: 1, exitCode: 143 },
  { name: "SIGTERM while the browser opens", ...ONE_TEST, ending: "hang", stopAt: "browser login", outcome: "interrupted", agents: 0, exitCode: 143 },
];
const SESSION_COOKIE = { name: "session", value: "recorded-run", domain: "127.0.0.1", path: "/", expires: -1, httpOnly: false, secure: false, sameSite: "Lax" };

const specFile = state => `import { test, expect } from "@playwright/test";
// @qa-scenario: ${state}
test.describe("Billing — ${state}", () => {
  // @qa-live-policy: readonly
  test("shows the plan of ${state}", async ({ page }) => { await expect(page.getByText("Plan")).toBeVisible(); });
});
`;

function createProject(root, base, { states, survey = false, isPublic = false }) {
  const specDir = join(root, "e2e/demo");
  mkdirSync(specDir, { recursive: true });
  for (const state of states) writeFileSync(join(specDir, `${state.toLowerCase()}.spec.ts`), specFile(state));
  writeFileSync(join(root, "state.json"), JSON.stringify({ cookies: [SESSION_COOKIE], origins: [] }));
  writeFileSync(join(root, "playwright-spec-for-ai-agent.config.mjs"), `export default {
  paths: { specDir: "e2e/{page}", outputDir: "qa/{page}" },
  staging: { baseUrl: ${JSON.stringify(base)}, ${isPublic ? "authRequired: false" : 'storageState: "state.json"'} },
  pages: { demo: { targetPath: "/" } },
};
`);
  const spec = spawnSync(process.execPath, [join(scripts, "../bin/playwright-spec-for-ai-agent.mjs"), "spec", "--page=demo"], { cwd: root, encoding: "utf8" });
  if (spec.status !== 0) throw new Error(spec.stdout + spec.stderr);
  writeCurrentSpecDocs(join(specDir, "demo.qa-spec"), {
    page: "demo",
    definition: readJson(join(root, "qa/demo/demo-qa-spec.json")),
    sources: loadSpecSourceFiles(specDir),
    headOf: ([{ scenarioId }]) => ({ readWhen: survey ? `The account is on ${scenarioId}.` : "always" }),
  });
}

const readJson = path => JSON.parse(readFileSync(path, "utf8"));
const linesOf = path => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : []);

/** Runs the judge stage once, and stops it when the run says so. */
async function judge(root, clis, { timeoutMs = 30_000, stopAt = "", signal }, args = []) {
  const child = spawn(process.execPath, [
    "--import", pathToFileURL(join(here, "traced-modules.mjs")).href, join(scripts, "run-hermes-page-judge.mjs"), "--page=demo", ...args,
  ], {
    cwd: root,
    env: { ...process.env, ...clis.env, QA_AI_ADAPTER: "claude", QA_AGENT_TIMEOUT_MS: String(timeoutMs), QA_RECORD_TO: clis.events, QA_RECORD_STOP_AT: stopAt },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  const ended = new Promise(done => { child.on("close", done); });
  if (signal) {
    const deadline = Date.now() + 30_000;
    while (!linesOf(clis.events).includes("agent") && Date.now() < deadline) await new Promise(tick => { setTimeout(tick, 5); });
    child.kill(signal);
  }
  await ended;
  return { exitCode: child.exitCode, stderr };
}

/** What the run itself put on record as its end. */
function outcomeOf(event, exitCode) {
  if (event?.kind === "judge-kept") return "kept";
  if (event?.kind === "judge" && event.status !== "error") return "judged";
  return exitCode === 130 || exitCode === 143 ? "interrupted" : "failed";
}

/** Judges once and returns the lines that were recorded, and what was left behind. */
async function record(run) {
  const root = mkdtempSync(join(tmpdir(), "qa-record-"));
  const clis = installFakeClis({ claude: run.ending, agentBrowser: run.agentBrowser });
  const site = createServer((_, response) => response.end("<title>Billing</title><p>Plan: Trial, 7 days left</p>")).listen(0, "127.0.0.1");
  await new Promise(listening => { site.once("listening", listening); });
  createProject(root, `http://127.0.0.1:${site.address().port}`, run);
  const ledger = join(root, "qa/demo/demo-qa-runs.jsonl");

  if (run.passed) await judge(root, clis, {});
  const eventsBefore = linesOf(ledger).length;
  writeFileSync(clis.events, "");
  const { exitCode, stderr } = await judge(root, clis, run, run.passed ? ["--reuse-pass"] : []);

  const entries = linesOf(ledger).slice(eventsBefore).map(line => JSON.parse(line));
  const outcome = outcomeOf(entries.at(-1), exitCode);
  const hasVerdict = outcome === "judged" || outcome === "kept";
  const result = {
    events: linesOf(clis.events),
    outcome,
    status: hasVerdict ? readJson(join(root, "qa/demo/demo-hermes-judgment.json")).status : undefined,
    chosen: hasVerdict ? (entries.find(({ kind }) => kind === "judge-situation")?.judged ?? run.states.length) : 0,
    exitCode,
    left: clis.leftovers(),
    stderr,
  };
  site.close();
  clis.remove();
  rmSync(root, { recursive: true, force: true });
  return result;
}

/** The recorded lines as the sequence of what an onlooker sees, one entry per change. */
function toTrace({ events, outcome, chosen }) {
  let now = { browsers: "{}", server: false, workspace: false, agents: 0, outcome: "running", chosen: 0 };
  const seen = [now];
  const change = next => { seen.push(now = { ...now, ...next }); };
  for (const line of events) {
    if (line.startsWith("browser ")) change({ browsers: line === "browser closed" ? "{}" : `{"${line.slice(8)}"}` });
    else if (line.startsWith("server")) change({ server: line === "server" });
    else if (line.startsWith("workspace")) change({ workspace: line === "workspace" });
    else if (line === "agent") change({ agents: now.agents + 1 });
  }
  // The process is gone, and with it whatever it still held.
  change({ browsers: "{}", server: false, workspace: false, outcome, chosen });
  return seen;
}

/** Records nobody can have made: without one of the cleanups, and with the other way to end green. */
function tamperWith(trace) {
  const leaky = trace.filter((entry, i) => !(trace[i - 1]?.workspace && !entry.workspace && entry.outcome === "running"));
  const other = { judged: "kept", kept: "judged" }[trace.at(-1).outcome];
  return [
    ...(leaky.length < trace.length ? [["without a cleanup", leaky]] : []),
    ...(other ? [[`ending as ${other}`, [...trace.slice(0, -1), { ...trace.at(-1), outcome: other }]]] : []),
  ];
}

const bool = value => (value ? "TRUE" : "FALSE");

/** The run as TLA+: what kind it was, and what was seen. */
function asModule({ states, survey = false, isPublic = false, passed = [] }, trace) {
  const entries = trace.map(({ browsers, server, workspace, agents, outcome, chosen }) =>
    `  [browsers |-> ${browsers}, server |-> ${bool(server)}, workspace |-> ${bool(workspace)}, agents |-> ${agents}, outcome |-> "${outcome}", chosen |-> ${chosen}]`);
  return [
    "---- MODULE RecordedRun ----",
    "EXTENDS Naturals",
    `Kind == [survey |-> ${bool(survey)}, public |-> ${bool(isPublic)}, readOnly |-> TRUE, tests |-> ${states.length}, passed |-> {${passed.join(", ")}}]`,
    `Trace == <<\n${entries.join(",\n")}\n>>`,
    "====",
    "",
  ].join("\n");
}

async function canFollow(name, run, trace) {
  const { violated, clean, log } = await runTlc(name.replaceAll(/\W+/g, "-"), {
    spec: "JudgeSessionTrace",
    cfg: `SPECIFICATION TraceSpec\n\n${constants}INVARIANT NotYetReplayed\nCHECK_DEADLOCK FALSE\n`,
    modules: { "RecordedRun.tla": asModule(run, trace) },
  });
  if (!clean && violated !== "NotYetReplayed") throw new Error(`TLC gave no answer, see ${log}`);
  return violated === "NotYetReplayed";
}

const rows = await inTurns(RUNS.map(run => async () => {
  const recorded = await record(run);
  const trace = toTrace(recorded);
  const left = recorded.left.folders.length + recorded.left.processes.length;
  const follows = await canFollow(run.name, run, trace);
  const tampered = [];
  for (const [how, record_] of tamperWith(trace)) tampered.push({ how, accepted: await canFollow(`${run.name} ${how}`, run, record_) });
  const asExpected = ["outcome", "status", "exitCode"].every(key => recorded[key] === run[key]) && trace.at(-1).agents === run.agents;
  const ok = follows && tampered.every(({ accepted }) => !accepted) && left === 0 && asExpected;
  return { run, ok, follows, tampered, left, recorded, trace };
}));
for (const { run, ok, follows, tampered, left, recorded, trace } of rows) {
  const { outcome, status, exitCode } = recorded;
  console.log(`${ok ? "ok  " : "FAIL"} ${run.name}: ${outcome}${status ? ` ${status}` : ""} (exit ${exitCode}), ${trace.at(-1).agents} agents, ${trace.length} observations, ` +
    `model ${follows ? "follows" : "CANNOT follow"}, ${tampered.map(({ how, accepted }) => `${how} ${accepted ? "ACCEPTED" : "rejected"}`).join(", ") || "nothing to tamper with"}, ${left} left behind`);
  if (!ok) console.log(`     ${recorded.events.join(" | ")}\n     left: ${JSON.stringify(recorded.left)}\n     ${recorded.stderr.slice(-600)}`);
}
process.exitCode = rows.every(row => row.ok) ? 0 : 1;
