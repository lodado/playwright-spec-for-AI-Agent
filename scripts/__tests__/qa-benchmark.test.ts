import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { LIVE_QUESTION, PLAN_READING, RESULT_RULES } from "../judge-rules.mjs";
import { ACCOUNTS, DOCUMENTS, SCREENS, WRONG_ANSWERS } from "../qa-benchmark-cases.mjs";
import {
  QUESTIONS,
  benchmarkExitCode,
  describeScore,
  runBenchmark,
  runEvidenceAdapterBenchmark,
} from "../qa-benchmark.mjs";

const outputDir = mkdtempSync(join(tmpdir(), "qa-benchmark-test-"));
afterAll(() => rmSync(outputDir, { recursive: true, force: true }));

type Question = (typeof QUESTIONS)[number];

const shownScreens = ({ kind, spec }: Question): string[] =>
  kind === "screen" ? spec.captures : spec.screens.map(({ aria }: { aria: string }) => aria);

/** An adapter that answers each case as the test says, and keeps what it was asked. */
function installAdapter(name: string, answerTo: (question: Question) => unknown, capabilities: object = { supportsToolsetDisable: true }) {
  const file = join(outputDir, `${name}.mjs`);
  const log = join(outputDir, `${name}.log`);
  const answers = QUESTIONS.map(question => ({ screens: shownScreens(question), answer: answerTo(question) }));
  writeFileSync(log, "");
  writeFileSync(
    file,
    `import { appendFileSync } from "node:fs";
export const capabilities = ${JSON.stringify(capabilities)};
export const resolveModel = () => "mock-model";
const answers = ${JSON.stringify(answers)};
export async function run(query, turns, options) {
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ query, options }) + "\\n");
  return structuredClone(answers.find(({ screens }) => screens.every(screen => query.includes(screen))).answer);
}`
  );
  return {
    file,
    calls: (): Array<{ query: string; options: Record<string, unknown> }> =>
      readFileSync(log, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)),
  };
}

describe("the recorded corpus", () => {
  it("has at least 30 cases with names of their own, and screens nobody can mix up", () => {
    const names = [...SCREENS, ...ACCOUNTS, ...WRONG_ANSWERS].map(({ name }) => name);
    const screens = QUESTIONS.map(question => shownScreens(question).join("\n"));

    expect(names.length).toBeGreaterThanOrEqual(30);
    expect(new Set(names).size).toBe(names.length);
    expect(new Set(screens).size).toBe(screens.length);
  });

  it("asks for every outcome a test can have", () => {
    expect(new Set(SCREENS.map(({ expected }) => expected))).toEqual(new Set(["pass", "fail", "blocked", "not-applicable", "manual_review"]));
    expect(new Set(ACCOUNTS.map(({ page }) => page))).toEqual(new Set(["ok", "blocked"]));
  });
});

describe("the benchmark without a model", () => {
  it("lets every right answer stand, catches every wrong one, and writes the report", () => {
    const output = join(outputDir, "report.json");

    const report = runBenchmark({ repeat: 2, output });

    const wrong = report.runs.flatMap(run => run.cases).filter(({ pass }) => !pass);
    expect(wrong).toEqual([]);
    expect(report).toMatchObject({
      mode: "offline-harness-validation",
      accuracyDisclaimer: expect.stringContaining("not model or live-browser accuracy"),
      repeat: 2,
      corpusCases: SCREENS.length + ACCOUNTS.length + WRONG_ANSWERS.length,
      falsePassRate: 0,
      falseFailRate: 0,
      mismatchCount: 0,
    });
    expect(report.latencyMs.p95).toBeGreaterThanOrEqual(report.latencyMs.p50);
    expect(JSON.parse(readFileSync(output, "utf8")).runs).toHaveLength(2);
    expect(benchmarkExitCode(report)).toBe(0);
  });

  it("rejects a number of repetitions it cannot run", () => {
    expect(() => runBenchmark({ repeat: 0 })).toThrow(/repeat/);
    expect(() => runBenchmark({ repeat: 101 })).toThrow(/repeat/);
  });
});

describe("the benchmark with a model", () => {
  it("gives it the prompts of the real stages and the screens, never the answer", async () => {
    const adapter = installAdapter("right", ({ right }) => right);

    const report = await runEvidenceAdapterBenchmark({ adapter: adapter.file });

    const calls = adapter.calls();
    expect(calls).toHaveLength(QUESTIONS.length);
    for (const [index, { query, options }] of calls.entries()) {
      const question = QUESTIONS[index];
      const isScreen = question.kind === "screen";
      for (const sentence of isScreen ? [LIVE_QUESTION, PLAN_READING, ...RESULT_RULES, question.spec.title] : DOCUMENTS.map(({ readWhen }) => readWhen)) {
        expect(query).toContain(sentence);
      }
      for (const screen of shownScreens(question)) expect(query).toContain(screen);
      expect(query).not.toContain(question.spec.why);
      expect(query).not.toContain(question.spec.name);
      expect(options).toMatchObject({ mode: "text-only", disabledToolsets: "browser,web,terminal" });
    }
    expect(report).toMatchObject({
      corpusCases: QUESTIONS.length,
      skippedHarnessCases: WRONG_ANSWERS.length,
      adapterProvenance: { name: adapter.file, model: "mock-model", toolsDisabled: true },
      mismatchCount: 0,
    });
    expect(report.runs[0].cases.map(({ name }) => name)).toEqual(QUESTIONS.map(({ spec }) => spec.name));
    expect(benchmarkExitCode(report)).toBe(0);
  });

  it("counts false passes, false failures and abstentions against what was possible", async () => {
    const [passA, passB] = QUESTIONS.filter(({ spec }) => spec.expected === "pass");
    const [broken] = QUESTIONS.filter(({ spec }) => spec.expected === "fail");
    const instead = new Map<Question, unknown>([
      [passA, { ...passA.right, status: "fail", checks: [{ ...passA.right.checks[0], result: "fail", cause: "PRODUCT_DEFECT" }] }],
      [passB, { ...passB.right, status: "manual_review", checks: [{ ...passB.right.checks[0], result: "manual_review", cause: "SPEC_GAP" }] }],
      [broken, { ...broken.right, status: "pass", checks: [{ ...broken.right.checks[0], result: "pass", cause: "NONE" }] }],
    ]);
    const adapter = installAdapter("mixed", question => instead.get(question) ?? question.right);

    const report = await runEvidenceAdapterBenchmark({ adapter: adapter.file, repeat: 2 });

    const possiblePasses = 2 * SCREENS.filter(({ expected }) => expected === "pass").length;
    const possibleOthers = 2 * SCREENS.length - possiblePasses;
    expect(report).toMatchObject({
      falsePassCount: 2,
      falsePassDenominator: possibleOthers,
      falsePassRate: 2 / possibleOthers,
      falseFailCount: 2,
      falseFailDenominator: possiblePasses,
      falseFailRate: 2 / possiblePasses,
      abstentionCount: 2,
      mismatchCount: 6,
    });
    expect(report.confusion.fail.pass).toBe(2);
    expect(describeScore(report).split("\n").filter(line => line.includes(broken.spec.name))).toEqual([
      `- ${broken.spec.name}: expected fail, got pass`,
      `- ${broken.spec.name}: expected fail, got pass`,
    ]);
    expect(benchmarkExitCode(report)).toBe(1);
  });

  it("tells a test that was left out from one that was judged for nothing", async () => {
    const [first, second] = QUESTIONS.filter(({ kind, spec }) => kind === "account" && spec.judged.length);
    const ids = DOCUMENTS.flatMap(({ tests }) => tests.map(({ id }) => id));
    const answerWith = ({ right }: Question, id: string, applies: string) => ({
      ...right,
      tests: right.tests.map((test: object, index: number) => (ids[index] === id ? { ...test, applies } : test)),
    });
    const fits = first.spec.judged[0];
    const other = ids.find(id => ![...second.spec.judged, ...second.spec.either].includes(id)) ?? "";
    const adapter = installAdapter("account", question => {
      if (question === first) return answerWith(question, fits, "no");
      if (question === second) return answerWith(question, other, "yes");
      return question.right;
    });

    const report = await runEvidenceAdapterBenchmark({ adapter: adapter.file });

    const byName = new Map(report.runs[0].cases.map(result => [result.name, result]));
    expect(byName.get(first.spec.name)).toMatchObject({ leftOutWrongly: [fits], judgedNeedlessly: [], pass: false });
    expect(byName.get(second.spec.name)).toMatchObject({ leftOutWrongly: [], judgedNeedlessly: [other], pass: false });
    expect(report.accounts).toMatchObject({ leftOutWrongly: 1, judgedNeedlessly: 1 });
    expect(report.mismatchCount).toBe(2);
    const thatFit = ACCOUNTS.reduce((total, { judged }) => total + judged.length, 0);
    expect(describeScore(report).split("\n")).toEqual([
      `${QUESTIONS.length} answers, 2 wrong`,
      `passed although the promise was not kept: 0 of ${report.falsePassDenominator}`,
      `failed although it was kept: 0 of ${report.falseFailDenominator}`,
      `left out although the test fits the account: 1 of ${thatFit}`,
      `- ${first.spec.name}: left out ${fits}`,
      `- ${second.spec.name}: judged for nothing ${other}`,
    ]);
  });

  it("says in the report that an adapter kept its tools, and restores the adapter that was chosen", async () => {
    const previous = process.env.QA_AI_ADAPTER;
    const adapter = installAdapter("with-tools", ({ right }) => right, {});

    const report = await runEvidenceAdapterBenchmark({ adapter: adapter.file });

    expect(report.adapterProvenance).toMatchObject({ toolsDisabled: false });
    expect(process.env.QA_AI_ADAPTER).toBe(previous);
  });

  it("starts nothing more once a case could not be answered", async () => {
    const adapter = installAdapter("broken", () => null, { supportsToolsetDisable: true, blocksEventLoop: false });
    writeFileSync(adapter.file, `${readFileSync(adapter.file, "utf8").replace(/return structuredClone.*/, 'throw new Error("no model");')}`);

    await expect(runEvidenceAdapterBenchmark({ adapter: adapter.file })).rejects.toThrow("no model");

    expect(adapter.calls().length).toBeLessThan(QUESTIONS.length);
  });
});
