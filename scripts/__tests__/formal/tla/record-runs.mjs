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
import { writeCurrentSpecDoc } from "../../spec-doc-fixture.mjs";
import { inTurns, runTlc } from "./check.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const scripts = join(here, "../../..");
const cfg = readFileSync(join(here, "JudgeSession.cfg"), "utf8");
const constants = cfg.slice(cfg.indexOf("CONSTANTS"), cfg.indexOf("INVARIANTS"));

const RUNS = [
  // `agents` counts the CLIs that must have started: a run that never got that far shows nothing.
  { name: "two sessions that answer", ending: "answer", states: ["ACTIVE"], tests: 2, outcome: "judged", agents: 2, exitCode: 0 },
  { name: "a detection, then one session", ending: "answer", states: ["ACTIVE", "TRIAL"], tests: 1, outcome: "judged", agents: 2, exitCode: 0 },
  { name: "a public page", ending: "answer", states: ["ACTIVE"], tests: 1, isPublic: true, outcome: "judged", agents: 1, exitCode: 0 },
  { name: "answers that are not JSON", ending: "not json", states: ["ACTIVE"], tests: 1, outcome: "failed", agents: 2, exitCode: 4 },
  { name: "a CLI that crashes", ending: "crash", states: ["ACTIVE"], tests: 1, outcome: "failed", agents: 3, exitCode: 3 },
  { name: "a CLI that times out", ending: "hang", timeoutMs: 1500, states: ["ACTIVE"], tests: 1, outcome: "failed", agents: 3, exitCode: 3 },
  { name: "Ctrl+C while the agent works", ending: "hang", signal: "SIGINT", states: ["ACTIVE"], tests: 1, outcome: "interrupted", agents: 1, exitCode: 130 },
  { name: "SIGTERM while the agent works", ending: "hang", signal: "SIGTERM", states: ["ACTIVE"], tests: 1, outcome: "interrupted", agents: 1, exitCode: 143 },
  { name: "SIGTERM while the browser opens", ending: "hang", stopAt: "browser login", states: ["ACTIVE"], tests: 1, outcome: "interrupted", agents: 0, exitCode: 143 },
];
const SESSION_COOKIE = { name: "session", value: "recorded-run", domain: "127.0.0.1", path: "/", expires: -1, httpOnly: false, secure: false, sameSite: "Lax" };

const specFile = (state, tests) => `import { test, expect } from "@playwright/test";
// @qa-scenario: ${state}
test.describe("Billing — ${state}", () => {
${Array.from({ length: tests }, (_, i) => `  // @qa-live-policy: readonly
  test("shows value ${i + 1} of ${state}", async ({ page }) => { await expect(page.getByText("Plan")).toBeVisible(); });`).join("\n")}
});
`;

function createProject(root, base, { states, tests, isPublic = false }) {
  const specDir = join(root, "e2e/demo");
  mkdirSync(specDir, { recursive: true });
  for (const state of states) writeFileSync(join(specDir, `${state.toLowerCase()}.spec.ts`), specFile(state, tests));
  writeFileSync(join(root, "state.json"), JSON.stringify({ cookies: [SESSION_COOKIE], origins: [] }));
  writeFileSync(join(root, "playwright-spec-for-ai-agent.config.mjs"), `export default {
  paths: { specDir: "e2e/{page}", outputDir: "qa/{page}" },
  staging: { baseUrl: ${JSON.stringify(base)}, ${isPublic ? "authRequired: false" : 'storageState: "state.json"'} },
  pages: { demo: { targetPath: "/" } },
};
`);
  const spec = spawnSync(process.execPath, [join(scripts, "../bin/playwright-spec-for-ai-agent.mjs"), "spec", "--page=demo"], { cwd: root, encoding: "utf8" });
  if (spec.status !== 0) throw new Error(spec.stdout + spec.stderr);
  const definition = JSON.parse(readFileSync(join(root, "qa/demo/demo-qa-spec.json"), "utf8"));
  writeCurrentSpecDoc(join(specDir, "demo.qa-spec.md"), { page: "demo", definition, sources: loadSpecSourceFiles(specDir) });
}

/** Judges once and returns the lines that were recorded, and what was left behind. */
async function record(run) {
  const root = mkdtempSync(join(tmpdir(), "qa-record-"));
  const clis = installFakeClis({ claude: run.ending });
  const site = createServer((_, response) => response.end("<title>Billing</title><p>Plan: Trial, 7 days left</p>")).listen(0, "127.0.0.1");
  await new Promise(listening => site.once("listening", listening));
  createProject(root, `http://127.0.0.1:${site.address().port}`, run);
  writeFileSync(clis.events, "");

  const judge = spawn(process.execPath, [
    "--import", pathToFileURL(join(here, "traced-modules.mjs")).href, join(scripts, "run-hermes-page-judge.mjs"), "--page=demo",
  ], {
    cwd: root,
    env: { ...process.env, ...clis.env, QA_AI_ADAPTER: "claude", QA_AGENT_TIMEOUT_MS: String(run.timeoutMs ?? 30_000), QA_RECORD_TO: clis.events, QA_RECORD_STOP_AT: run.stopAt ?? "" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  judge.stderr.on("data", chunk => { stderr += chunk; });
  const ended = new Promise(done => judge.on("close", done));
  const lines = () => readFileSync(clis.events, "utf8").split("\n").filter(Boolean);
  if (run.signal) {
    const deadline = Date.now() + 30_000;
    while (!lines().includes("agent") && Date.now() < deadline) await new Promise(tick => setTimeout(tick, 5));
    judge.kill(run.signal);
  }
  await ended;
  const judged = existsSync(join(root, "qa/demo/demo-hermes-judgment.json"));
  const { exitCode } = judge;
  const result = {
    events: lines(),
    outcome: judged ? "judged" : exitCode === 130 || exitCode === 143 ? "interrupted" : "failed",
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
function toTrace({ events, outcome }) {
  let now = { browsers: "{}", server: false, workspace: false, agents: 0, outcome: "running" };
  const seen = [now];
  const change = next => { seen.push(now = { ...now, ...next }); };
  for (const line of events) {
    if (line.startsWith("browser ")) change({ browsers: line === "browser closed" ? "{}" : `{"${line.slice(8)}"}` });
    else if (line.startsWith("server")) change({ server: line === "server" });
    else if (line.startsWith("workspace")) change({ workspace: line === "workspace" });
    else if (line === "agent") change({ agents: now.agents + 1 });
  }
  // The process is gone, and with it whatever it still held.
  change({ browsers: "{}", server: false, workspace: false, outcome });
  return seen;
}

function asModule(trace) {
  const bool = value => (value ? "TRUE" : "FALSE");
  const entries = trace.map(({ browsers, server, workspace, agents, outcome }) =>
    `  [browsers |-> ${browsers}, server |-> ${bool(server)}, workspace |-> ${bool(workspace)}, agents |-> ${agents}, outcome |-> "${outcome}"]`);
  return `---- MODULE RecordedRun ----\nEXTENDS Naturals\nTrace == <<\n${entries.join(",\n")}\n>>\n====\n`;
}

async function canFollow(name, trace) {
  const { violated, clean, log } = await runTlc(name.replaceAll(/\W+/g, "-"), {
    spec: "JudgeSessionTrace",
    cfg: `SPECIFICATION TraceSpec\n\n${constants}INVARIANT NotYetReplayed\nCHECK_DEADLOCK FALSE\n`,
    modules: { "RecordedRun.tla": asModule(trace) },
  });
  if (!clean && violated !== "NotYetReplayed") throw new Error(`TLC gave no answer, see ${log}`);
  return violated === "NotYetReplayed";
}

const rows = await inTurns(RUNS.map(run => async () => {
  const recorded = await record(run);
  const trace = toTrace(recorded);
  const left = recorded.left.folders.length + recorded.left.processes.length;
  const follows = await canFollow(run.name, trace);
  // The same run, except that one cleanup is missing from the record.
  const leaky = trace.filter((entry, i) => !(trace[i - 1]?.workspace && !entry.workspace && entry.outcome === "running"));
  const tampered = leaky.length === trace.length ? "no cleanup to leave out"
    : await canFollow(`${run.name} tampered`, leaky) ? "tampered record ACCEPTED" : "tampered record rejected";
  const asExpected = recorded.outcome === run.outcome && recorded.exitCode === run.exitCode && trace.at(-1).agents === run.agents;
  const ok = follows && !tampered.endsWith("ACCEPTED") && left === 0 && asExpected;
  return { run, ok, follows, tampered, left, recorded, steps: trace.length };
}));
for (const { run, ok, follows, tampered, left, recorded, steps } of rows) {
  console.log(`${ok ? "ok  " : "FAIL"} ${run.name}: ${recorded.outcome} (exit ${recorded.exitCode}), ${recorded.events.filter(line => line === "agent").length} agents, ${steps} observations, ` +
    `model ${follows ? "follows" : "CANNOT follow"}, ${tampered}, ${left} left behind`);
  if (!ok) console.log(`     ${recorded.events.join(" | ")}\n     left: ${JSON.stringify(recorded.left)}\n     ${recorded.stderr.slice(-600)}`);
}
process.exitCode = rows.every(row => row.ok) ? 0 : 1;
