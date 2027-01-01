#!/usr/bin/env node
/**
 * Runs TLC on the judge run's model. Needs Java and tla2tools.jar:
 *
 *   TLA2TOOLS_JAR=~/tools/tla/tla2tools.jar node scripts/__tests__/formal/tla/check.mjs
 *
 * 1. The model as built must satisfy every requirement.
 * 2. With one safeguard switched off, the requirement it protects must break.
 *    A model that cannot fail shows nothing.
 * 3. The model must reach the cases that matter (the `Never…` operators).
 *
 * Exits 1 when any of these is not so. Output goes to .tla-check/ (git-ignored).
 */
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const base = readFileSync(join(here, "JudgeSession.cfg"), "utf8");
const constants = base.slice(base.indexOf("CONSTANTS"), base.indexOf("INVARIANTS"));

/** Each safeguard with a requirement it protects. One that protects two is listed twice. */
const SWITCHED_OFF = [
  ["RunnerCleansUp", "NoLeak"],
  ["SurveyInBrowser", "BrowseNeedsBrowser"],
  ["GuardsWhileRunning", "NoForbiddenWrite"],
  ["SurveyReadOnly", "NoForbiddenWrite"],
  ["ProofToLeaveOut", "LeftOutNeedsProof"],
  ["EmptyIsNoPass", "GreenNeedsAPass"],
  ["CloseBeforeNext", "OneProfileHolder"],
  ["StopIsRemembered", "StopIsFinal"],
  ["EvidencePerAttempt", "PassNeedsOwnEvidence"],
  ["EvidencePerAttempt", "LeftOutNeedsProof"],
  ["StopBeatsVerdict", "StoppedIsNotJudged"],
];
const REACHED = [
  "NeverPasses", "NeverJudgesTwoTests", "NeverLeavesATestOut", "NeverFindsNoTest", "NeverKeepsAtOnce", "NeverKeepsAfterASurvey",
  "NeverUsesEveryRetry", "NeverUsesEveryRetryOfTheSurvey", "NeverInterruptedWhileRunning", "NeverClaimsWithoutEvidence", "NeverLeavesOutWithoutEvidence",
];

/** Runs TLC in a folder of its own and resolves to what it found. */
export function runTlc(name, { spec = "JudgeSession", cfg, modules = {} }) {
  const jar = process.env.TLA2TOOLS_JAR;
  if (!jar) throw new Error("Set TLA2TOOLS_JAR to tla2tools.jar.");
  const dir = join(here, ".tla-check", name);
  rmSync(dir, { recursive: true, force: true });
  // TLC unpacks its standard modules into the temp folder; runs that share one overwrite each other's.
  const temp = join(dir, "tmp");
  mkdirSync(temp, { recursive: true });
  for (const file of ["JudgeSession.tla", "JudgeSessionTrace.tla"]) copyFileSync(join(here, file), join(dir, file));
  for (const [file, text] of Object.entries(modules)) writeFileSync(join(dir, file), text);
  writeFileSync(join(dir, `${spec}.cfg`), cfg);
  return new Promise(resolve => {
    const args = ["-XX:+UseParallelGC", `-Djava.io.tmpdir=${temp}`, "-cp", jar, "tlc2.TLC", "-workers", "2", "-metadir", join(dir, "states"), "-config", `${spec}.cfg`, spec];
    const tlc = spawn("java", args, { cwd: dir });
    let out = "";
    tlc.stdout.on("data", chunk => { out += chunk; });
    tlc.stderr.on("data", chunk => { out += chunk; });
    tlc.on("close", () => {
      writeFileSync(join(dir, "tlc.txt"), out);
      for (const scratch of [join(dir, "states"), temp]) rmSync(scratch, { recursive: true, force: true });
      resolve({
        clean: out.includes("Model checking completed. No error has been found."),
        violated: out.match(/Invariant (\w+) is violated/)?.[1] ?? (/Temporal properties were violated/.test(out) ? "temporal property" : null),
        states: Number(out.match(/([\d,]+) distinct states found, 0 states left/)?.[1].replaceAll(",", "") ?? 0),
        log: join(dir, "tlc.txt"),
      });
    });
  });
}

/** Runs the jobs three at a time. */
export async function inTurns(jobs) {
  const results = [];
  const queue = [...jobs.entries()];
  const work = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) results[next[0]] = await next[1]();
  };
  await Promise.all([work(), work(), work()]);
  return results;
}

async function main() {
  const safety = settings => `SPECIFICATION Spec\n\n${settings}`;
  const jobs = [
    async () => {
      const { clean, violated, states, log } = await runTlc("as-built", { cfg: base });
      return { name: "as built", ok: clean, found: clean ? `no counterexample in ${states} states` : `violates ${violated ?? `? see ${log}`}` };
    },
    ...SWITCHED_OFF.map(([constant, requirement]) => async () => {
      const cfg = safety(`${constants.replace(`${constant} = TRUE`, `${constant} = FALSE`)}INVARIANT ${requirement}\n`);
      const { violated, log } = await runTlc(`without-${constant}-${requirement}`, { cfg });
      return { name: `without ${constant}`, ok: violated === requirement, found: violated ? `violates ${violated}` : `nothing, see ${log}` };
    }),
    ...REACHED.map(operator => async () => {
      const { violated } = await runTlc(`reach-${operator}`, { cfg: safety(`${constants}INVARIANT ${operator}\n`) });
      return { name: `reaches the opposite of ${operator}`, ok: violated === operator, found: violated ? "reached" : "NOT reached" };
    }),
  ];
  const rows = await inTurns(jobs);
  for (const { name, ok, found } of rows) console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${found}`);
  process.exitCode = rows.every(row => row.ok) ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
