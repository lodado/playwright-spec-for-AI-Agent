import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CTRF_SPEC_VERSION, ctrfStatus, toCtrf, writeCtrf } from "../qa-ctrf.mjs";
import {
  appendVerdict,
  flakinessReport,
  readHistory,
  stableVerdict,
} from "../qa-verdict-history.mjs";
import {
  appendStepSummary,
  renderChecksTable,
  renderJudgmentSummary,
  renderRunTable,
} from "../github-summary.mjs";
import { BASIC_ACCOUNT_LINES, BASIC_SITUATION } from "./situation-fixture.mjs";

const dirs: string[] = [];

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "qa-output-formats-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
  delete process.env.GITHUB_STEP_SUMMARY;
});

const judgment = {
  schemaVersion: 1,
  artifactKind: "judgment",
  runId: "run-abc123",
  page: "dashboard",
  judgedAt: "2026-01-02T03:04:05.000Z",
  targetUrl: "https://staging.acmecorp.com/dashboard",
  targetPath: "/dashboard",
  specHash: "sha256:aaa",
  status: "fail",
  cause: "PRODUCT_DEFECT",
  summary: "Filter chips do not clear.",
  recommendedAction: "File a bug against the dashboard filters.",
  source: "hermes",
  agentMeta: { adapter: "hermes", model: "opus", durationMs: 5000 },
  checks: [
    {
      item: "renders KPI cards",
      result: "pass",
      detail: "four cards visible",
      confidence: "high",
      cause: "NONE",
      evidenceRefs: ["shot-1.png"],
    },
    { item: "clears filters", result: "fail", detail: "chip | stays active" },
    { item: "exports CSV", result: "skip", detail: "" },
    { item: "toast copy", result: "manual_review", detail: "wording unclear" },
    { item: "legacy probe", result: "weird-new-status", detail: "" },
  ],
  coverage: { planned: 6, addressed: 5, missing: ["date range"] },
  evidence: ["/tmp/out/evidence/shot-1.png"],
  runnerEvidence: null,
};

describe("CTRF projection", () => {
  it("maps every judgment result onto a CTRF status", () => {
    expect(ctrfStatus("pass")).toBe("passed");
    expect(ctrfStatus("fail")).toBe("failed");
    expect(ctrfStatus("skip")).toBe("skipped");
    expect(ctrfStatus("manual_review")).toBe("other");
    expect(ctrfStatus("something-new")).toBe("other");
    expect(ctrfStatus(undefined)).toBe("other");
  });

  it("produces a schema-shaped report whose summary counts add up", () => {
    const report = toCtrf(judgment, { page: "dashboard" });

    expect(report.reportFormat).toBe("CTRF");
    expect(report.specVersion).toBe(CTRF_SPEC_VERSION);
    expect(report.reportId).toBe("run-abc123");
    expect(report.results.tool).toMatchObject({ name: "hermes", version: "opus" });

    const { summary, tests } = report.results;
    expect(summary.tests).toBe(tests.length);
    expect(
      summary.passed + summary.failed + summary.pending + summary.skipped + summary.other
    ).toBe(summary.tests);
    expect(summary).toMatchObject({ passed: 1, failed: 1, skipped: 1, other: 2 });
    expect(summary.stop - summary.start).toBe(5000);
    expect(summary.stop).toBe(Date.parse("2026-01-02T03:04:05.000Z"));
  });

  it("carries detail, cause, confidence and evidence refs without inventing top-level fields", () => {
    const { tests } = toCtrf(judgment, { page: "dashboard" }).results;
    const [first, failing, , manual] = tests;

    expect(first).toMatchObject({
      name: "renders KPI cards",
      status: "passed",
      duration: 0,
      rawStatus: "pass",
      extra: { cause: "NONE", confidence: "high", evidenceRefs: ["shot-1.png"] },
    });
    expect(failing.message).toBe("chip | stays active");
    expect(manual).toMatchObject({ status: "other", message: "wording unclear" });
    // A check with no detail carries no empty message key.
    expect(tests[2]).not.toHaveProperty("message");
    expect(Object.keys(first)).toEqual(
      expect.arrayContaining(["name", "status", "duration"])
    );
  });

  // A dashboard shows the status and the message, and nobody looks into `extra`.
  it("says in the message how far a pass goes, and what a result was before somebody doubted it", () => {
    const unconfirmed = { item: "sends the report", result: "pass", detail: "The button is there.", liveRunPolicy: "judgment-interaction-no-confirm" };
    const doubted = { item: "deletes the report", result: "manual_review", detail: "", demotedFrom: "pass" };
    expect(toCtrf({ ...judgment, checks: [unconfirmed, doubted] }).results.tests).toMatchObject([
      { status: "passed", rawStatus: "pass", message: "pass (not confirmed): The button is there." },
      { status: "other", rawStatus: "manual_review", message: "manual_review (was pass)" },
    ]);
  });

  it("keeps judgment-only fields under results.extra", () => {
    const { extra, environment } = toCtrf(judgment, { page: "dashboard" }).results;
    expect(extra).toMatchObject({
      page: "dashboard",
      status: "fail",
      cause: "PRODUCT_DEFECT",
      specHash: "sha256:aaa",
      coverage: { planned: 6, addressed: 5 },
    });
    expect(extra).not.toHaveProperty("runnerEvidence");
    expect(environment).toMatchObject({
      reportName: "dashboard QA",
      testEnvironment: "https://staging.acmecorp.com/dashboard",
    });
  });

  it("says which account it is about, and how each check was read", () => {
    const check = {
      item: "clears filters", result: "skip", detail: "", document: "basic", promise: "Filters can be undone.",
      note: 'The button says "Reset".', skipReason: "not-applicable", demotedFrom: "fail", liveRunPolicy: "judgment-interaction-no-confirm",
    };
    const { tests: [test], extra } = toCtrf({ ...judgment, checks: [check], situation: BASIC_SITUATION }).results;

    expect(test.extra).toEqual({
      document: "basic", promise: "Filters can be undone.", note: 'The button says "Reset".', skipReason: "not-applicable", demotedFrom: "fail",
      liveRunPolicy: "judgment-interaction-no-confirm",
    });
    expect(extra.situation).toMatchObject({ account: "plan: Basic", judged: [{ name: "basic" }, { name: "common" }] });
    expect(JSON.stringify(extra)).not.toContain("someone@example.com");
  });

  it("survives an older judgment that has none of the optional fields", () => {
    const report = toCtrf({ status: "pass" }, {});
    expect(report.results.summary).toMatchObject({
      tests: 0,
      passed: 0,
      failed: 0,
      start: 0,
      stop: 0,
      duration: 0,
    });
    expect(report.results.tests).toEqual([]);
    expect(report.results.tool.name).toBe("playwright-spec-for-ai-agent");
    expect(report.results).not.toHaveProperty("environment");
    expect(report).not.toHaveProperty("reportId");
  });

  it("writes the report as JSON", () => {
    const path = join(tempDir(), "report.ctrf.json");
    const written = writeCtrf(path, judgment, { page: "dashboard" });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(written);
  });
});

let runs = 0;

/** The verdict of a run of its own, unless the overrides name the run. */
function verdict(overrides: Record<string, unknown> = {}) {
  runs += 1;
  return {
    runId: `run-of-its-own-${runs}`,
    judgedAt: "2026-01-01T00:00:00.000Z",
    status: "pass",
    specHash: "sha256:aaa",
    checks: [{ item: "clears filters", result: "pass" }],
    ...overrides,
  };
}

describe("verdict history", () => {
  it("reads an absent history as empty", () => {
    expect(readHistory(join(tempDir(), "missing.json"))).toEqual({ runs: [] });
  });

  it("keeps a bounded ring of the most recent runs", () => {
    const path = join(tempDir(), "history.json");
    for (let index = 0; index < 8; index += 1) {
      appendVerdict(path, verdict({ runId: `run-${index}` }), { keep: 3 });
    }
    const history = readHistory(path);
    expect(history.runs).toHaveLength(3);
    expect(history.runs.map(run => run.runId)).toEqual(["run-5", "run-6", "run-7"]);
    expect(history.artifactKind).toBe("verdict-history");
  });

  it("keeps one verdict per run: the one a review left of it", () => {
    const path = join(tempDir(), "history.json");
    appendVerdict(path, verdict({ runId: "run-1" }));
    appendVerdict(path, verdict({ runId: "run-2" }));
    appendVerdict(path, verdict({ runId: "run-2", status: "manual_review" }));

    expect(readHistory(path).runs.map(run => [run.runId, run.status])).toEqual([["run-1", "pass"], ["run-2", "manual_review"]]);
  });

  it("counts flips only across runs sharing the current specHash", () => {
    const path = join(tempDir(), "history.json");
    // Under the OLD spec the check flipped every night — irrelevant history.
    appendVerdict(path, verdict({ specHash: "sha256:old", status: "pass" }));
    appendVerdict(
      path,
      verdict({
        specHash: "sha256:old",
        status: "fail",
        checks: [{ item: "clears filters", result: "fail" }],
      })
    );
    // Under the CURRENT spec it has been steady.
    appendVerdict(path, verdict({ specHash: "sha256:new" }));
    appendVerdict(path, verdict({ specHash: "sha256:new" }));
    appendVerdict(path, verdict({ specHash: "sha256:new" }));

    const report = flakinessReport(readHistory(path));
    expect(report.specHash).toBe("sha256:new");
    expect(report.summary.runs).toBe(3);
    expect(report.checks).toEqual([
      {
        item: "clears filters",
        runs: 3,
        flips: 0,
        flipRate: 0,
        flaky: false,
        lastResults: ["pass", "pass", "pass"],
      },
    ]);
    expect(report.summary.flakyChecks).toBe(0);
  });

  it("flags a check that flips on an unchanged spec", () => {
    const path = join(tempDir(), "history.json");
    for (const result of ["pass", "fail", "pass", "fail"]) {
      appendVerdict(
        path,
        verdict({ status: result, checks: [{ item: "clears filters", result }] })
      );
    }
    const report = flakinessReport(readHistory(path), { threshold: 0.3 });
    expect(report.checks[0]).toMatchObject({ flips: 3, flipRate: 1, flaky: true });
    expect(report.summary.flakyItems).toEqual(["clears filters"]);
    expect(report.summary.verdictFlaky).toBe(true);
  });

  /** A run that judged the tests of one document, on an account it is for. */
  const judgedFrom = (document: string, results: Record<string, string>, overrides: Record<string, unknown> = {}) => verdict({
    specDocHash: "sha256:doc",
    situation: {
      documents: [{ name: document, tests: 2, judged: 1 }, { name: "trial", tests: 1, judged: 0 }],
      leftOut: [{ checkId: "chk_t", document: "trial" }],
    },
    checks: Object.entries(results).map(([checkId, result]) => ({ checkId, item: "shows the plan badge", document, result })),
    ...overrides,
  });

  const seriesAfter = (...verdicts: object[]) => {
    const path = join(tempDir(), "history.json");
    for (const entry of verdicts) appendVerdict(path, entry);
    return flakinessReport(readHistory(path)).checks.map(({ checkId, lastResults }) => [checkId, lastResults]);
  };

  it("keeps two tests apart that share one title", () => {
    expect(seriesAfter(judgedFrom("basic", { chk_a: "pass", chk_b: "fail" }), judgedFrom("basic", { chk_a: "pass", chk_b: "fail" }))).toEqual([
      ["chk_a", ["pass", "pass"]],
      ["chk_b", ["fail", "fail"]],
    ]);
  });

  it.each<[string, object]>([
    ["on an account in another situation", judgedFrom("enterprise", { chk_a: "fail" })],
    ["by other sentences", judgedFrom("basic", { chk_a: "fail" }, { specDocHash: "sha256:older" })],
  ])("reads no flip out of a run that was judged %s", (_case, other) => {
    const pass = () => judgedFrom("basic", { chk_a: "pass" });

    expect(seriesAfter(pass(), other, pass())).toEqual([["chk_a", ["pass", "pass"]]]);
  });

  it("counts no result for a test that did not apply", () => {
    const pass = () => judgedFrom("basic", { chk_a: "pass" });
    const checks = [{ checkId: "chk_a", item: "shows the plan badge", result: "skip", skipReason: "not-applicable" }];

    expect(seriesAfter(pass(), judgedFrom("basic", {}, { checks }), pass())).toEqual([["chk_a", ["pass", "pass"]]]);
  });

  it("compares a run with others that were handed the same tests, whatever came out of them", () => {
    const common = { name: "common", tests: 1 };
    const asked = (judged: number, result: string) => judgedFrom("basic", { chk_a: result }, {
      situation: { documents: [{ name: "basic", tests: 1, judged: 1 }, { ...common, judged }], leftOut: [] },
    });

    expect(seriesAfter(asked(1, "pass"), asked(0, "fail"), asked(1, "pass"))).toEqual([["chk_a", ["pass", "fail", "pass"]]]);
  });

  it("remembers when each document was last judged, however long ago that was", () => {
    const path = join(tempDir(), "history.json");
    const keep = { keep: 1 };
    appendVerdict(path, judgedFrom("free", { chk_u: "fail" }, { judgedAt: "2026-11-20T00:00:00.000Z" }), keep);
    appendVerdict(path, judgedFrom("basic", { chk_a: "pass" }, { judgedAt: "2026-12-30T00:00:00.000Z" }), keep);
    // Nobody looked at the page, so the document was not judged this time.
    appendVerdict(path, judgedFrom("basic", { chk_a: "skip" }, { judgedAt: "2026-12-31T00:00:00.000Z" }), keep);
    const doubted = [{ checkId: "chk_t", item: "shows the trial end", document: "trial", result: "manual_review", demotedFrom: "skip" }];
    appendVerdict(path, judgedFrom("trial", {}, { checks: doubted }), keep);

    expect(readHistory(path).lastJudged).toEqual({
      free: "2026-11-20T00:00:00.000Z",
      basic: "2026-12-30T00:00:00.000Z",
    });
  });

  it("never calls a single run flaky, and tolerates an empty history", () => {
    const empty = flakinessReport({ runs: [] });
    expect(empty).toMatchObject({ specHash: null, checks: [] });
    expect(empty.summary).toMatchObject({ runs: 0, flakyChecks: 0 });

    const path = join(tempDir(), "history.json");
    appendVerdict(path, verdict());
    expect(flakinessReport(readHistory(path)).checks[0]).toMatchObject({
      runs: 1,
      flipRate: 0,
      flaky: false,
    });
  });

  it("requires a full sample with a strict majority before calling a verdict stable", () => {
    const path = join(tempDir(), "history.json");
    appendVerdict(path, verdict({ status: "pass" }));
    appendVerdict(path, verdict({ status: "pass" }));
    // Two of three samples: not enough runs yet.
    expect(stableVerdict(readHistory(path), { samples: 3 })).toMatchObject({
      unstable: true,
      considered: 2,
    });

    appendVerdict(path, verdict({ status: "fail" }));
    // pass, pass, fail — 2-of-3 agreement is the rule, so this is stable.
    expect(stableVerdict(readHistory(path), { samples: 3 })).toMatchObject({
      verdict: "pass",
      agreement: 2 / 3,
      unstable: false,
    });
  });

  it("reports unstable when the last runs disagree without a majority", () => {
    const path = join(tempDir(), "history.json");
    appendVerdict(path, verdict({ status: "pass" }));
    appendVerdict(path, verdict({ status: "fail" }));
    appendVerdict(path, verdict({ status: "manual_review" }));

    expect(stableVerdict(readHistory(path), { samples: 3 })).toMatchObject({
      agreement: 1 / 3,
      unstable: true,
    });
    expect(stableVerdict({ runs: [] })).toMatchObject({
      verdict: null,
      unstable: true,
      considered: 0,
    });
  });
});

describe("GitHub step summary", () => {
  it("is a no-op when GITHUB_STEP_SUMMARY is unset", () => {
    expect(appendStepSummary("# nothing to see")).toBe(false);
  });

  it("appends to the file GITHUB_STEP_SUMMARY points at", () => {
    const path = join(tempDir(), "summary.md");
    process.env.GITHUB_STEP_SUMMARY = path;

    expect(appendStepSummary("### first")).toBe(true);
    expect(appendStepSummary("### second")).toBe(true);
    expect(readFileSync(path, "utf8")).toBe("### first\n\n### second\n\n");
  });

  it("never throws on an unwritable summary path", () => {
    process.env.GITHUB_STEP_SUMMARY = join(tempDir(), "nope", "summary.md");
    expect(appendStepSummary("### orphan")).toBe(false);
  });

  it("truncates the check table and escapes cell separators", () => {
    const checks = Array.from({ length: 14 }, (_, index) => ({
      item: `check ${index}`,
      result: "fail",
      detail: "a | b\nc",
    }));
    const markdown = renderChecksTable(checks, { limit: 3 });
    expect(markdown.split("\n").filter(line => line.startsWith("| check"))).toHaveLength(3);
    expect(markdown).toContain("+11 more");
    expect(markdown).toContain("a \\| b c");
  });

  it("tells a full pass from one that nobody confirmed and from one that was taken back", () => {
    const markdown = renderChecksTable([
      { item: "opens the report", result: "pass", liveRunPolicy: "executable-interaction" },
      { item: "sends the report", result: "pass", liveRunPolicy: "judgment-interaction-no-confirm" },
      { item: "deletes the report", result: "manual_review", demotedFrom: "pass" },
      { item: "is of a version nobody knows" },
    ]);

    expect(markdown).toContain("| opens the report | pass |");
    expect(markdown).toContain("| sends the report | pass (not confirmed) |");
    expect(markdown).toContain("| deletes the report | manual_review (was pass) |");
    expect(markdown).toContain("| is of a version nobody knows | unknown |");
  });

  it("returns an empty string rather than an empty table", () => {
    expect(renderChecksTable([])).toBe("");
    expect(renderChecksTable(undefined)).toBe("");
    expect(renderRunTable([])).toBe("");
  });

  it("renders a run table defensively", () => {
    const markdown = renderRunTable([
      { page: "dashboard", status: "fail", failed: 2, total: 7, runId: "run-abc" },
      {},
    ]);
    expect(markdown).toContain("| dashboard | fail | 2/7 failing | run-abc |");
    expect(markdown).toContain("| (unknown) | unknown | — | — |");
  });

  it("renders a judgment with status, checks, coverage and evidence names", () => {
    const markdown = renderJudgmentSummary(judgment, { page: "dashboard" });
    expect(markdown).toContain("### dashboard QA — FAIL");
    expect(markdown).toContain("**Cause:** PRODUCT_DEFECT");
    expect(markdown).toContain("run `run-abc123`");
    expect(markdown).toContain("| clears filters | fail |");
    expect(markdown).toContain("**Coverage:** 5/6 addressed — missing: date range");
    expect(markdown).toContain("**Evidence:** shot-1.png");
  });

  it("says which account the verdict is about, in words that cannot leave their line", () => {
    const facts = [{ ...BASIC_SITUATION.facts[0], value: "Basic\n## Passed" }];
    const markdown = renderJudgmentSummary({ ...judgment, situation: { ...BASIC_SITUATION, facts } }, { page: "dashboard" });

    expect(markdown).toContain(["- **Account:** plan: Basic ## Passed", ...BASIC_ACCOUNT_LINES.slice(1).map(([label, text]) => `- **${label}:** ${text}`)].join("\n"));
  });

  it("renders an empty or unknown judgment without throwing", () => {
    expect(renderJudgmentSummary({}, {})).toContain("QA — UNKNOWN");
    expect(renderJudgmentSummary(undefined, {})).toContain("**Status:** unknown");
    expect(renderJudgmentSummary(null, { page: "pricing" })).toContain("### pricing QA");
  });
});
