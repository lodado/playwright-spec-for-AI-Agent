// Regression coverage for scripts/judgment.mjs (buildJudgment, renderMarkdown, verdictExitCode).
// Risk: Low (existing, approved behavior; expectations from docs/explanation/how-verdicts-are-decided.md,
// docs/reference/artifacts.md and the CONTRIBUTING exit-code table); no Oracle card.
import { describe, expect, it } from "vitest";
import { EXIT_OK, EXIT_VERDICT_FAIL } from "../errors.mjs";
import { applyReview, buildJudgment, renderMarkdown, reviewOf, verdictExitCode } from "../judgment.mjs";
import { BASIC_ACCOUNT_LINES, BASIC_SITUATION } from "./situation-fixture.mjs";

const SHOT = "/runs/r1/shot.png";
const planned = (checkId: string, item: string) => ({ checkId, item, uploadFixtures: {}, requiredUploadFixtures: {} });

/** In-memory evidence port: only the listed paths exist, with the given text. */
function memoryIo(files: Record<string, string>) {
  return {
    fileExists: (path: string) => (files[path] ?? "").length > 0,
    readText: (path: string) => files[path] ?? "",
  };
}

const run = {
  runId: "run-1",
  page: "dashboard",
  targetUrl: "https://stage.example.com/dashboard",
  targetPath: "/dashboard",
};
const judgedAt = "2026-10-08T00:00:00.000Z";

const PASSING_ANSWER = {
  status: "pass",
  summary: "All good.",
  checks: [
    { checkId: "chk_a", result: "pass", detail: "Opened.", evidenceRefs: [SHOT] },
  ],
  evidence: ["saw the heading"],
  recommendedAction: "none needed",
  source: "hermes-agent",
};

const PLAN = { name: "plan", value: "Basic", quotes: ["Basic plan"], captures: ["/runs/r1/account.yaml"] };
/** What the survey settled: one test fits this Basic account, one is for Enterprise. */
const SITUATION = {
  source: "survey",
  expected: null,
  change: null,
  facts: [PLAN],
  checkIds: ["chk_a"],
  documents: [
    { name: "basic", readWhen: "The account is on Basic.", tests: 1, judged: 1 },
    { name: "enterprise", readWhen: "The account is on Enterprise.", tests: 1, judged: 0 },
  ],
  leftOut: [{ checkId: "chk_b", item: "Shows the contract", document: "enterprise", because: PLAN }],
  stopped: [],
};

/** The result of a run that had one AI session, as the judge shell hands it over. */
function oneSession(raw: unknown, runnerEvidence: unknown = { screenshots: [SHOT] }) {
  return {
    sessions: [{ raw, plannedChecks: [planned("chk_a", "Open the dashboard")], runnerEvidence }],
    runnerEvidence,
    violations: [],
  };
}

function inputs(overrides: Record<string, unknown> = {}) {
  return {
    run,
    plan: {
      plannedChecks: [planned("chk_a", "Open the dashboard")],
      planSource: "dashboard.qa-spec",
      specHash: "sha256:abc",
      specDocHash: "sha256:doc",
      documents: [
        { name: "basic", tests: [{ checkId: "chk_a" }] },
        { name: "enterprise", tests: [{ checkId: "chk_b" }] },
      ],
    },
    result: oneSession(PASSING_ANSWER),
    situation: SITUATION,
    lastJudged: {},
    judgedAt,
    ...overrides,
  };
}

describe("buildJudgment as a fully evidenced passing run with an in-memory io", () => {
  const judgment = buildJudgment(inputs() as never, { io: memoryIo({ [SHOT]: "png" }) });

  it("to be the run identity and plan provenance the shell stamps and stores", () => {
    expect(judgment).toMatchObject({
      runId: "run-1",
      page: "dashboard",
      judgedAt,
      targetUrl: "https://stage.example.com/dashboard",
      targetPath: "/dashboard",
      planSource: "dashboard.qa-spec",
      specHash: "sha256:abc",
      specDocHash: "sha256:doc",
    });
  });

  it("to be the account it was judged on, with every test left out and why", () => {
    const { checkIds: _checkIds, ...stored } = SITUATION;

    expect(judgment.situation).toEqual(stored);
  });

  it("to be a pass with the one planned check addressed and no floor note", () => {
    expect(judgment.status).toBe("pass");
    expect(judgment.summary).toBe("All good.");
    expect(judgment.coverage).toEqual({ planned: 1, addressed: 1, missing: [], missingCheckIds: [], unplannedCheckIds: [] });
    expect(judgment.checks).toHaveLength(1);
    expect(judgment.checks[0]).toMatchObject({ checkId: "chk_a", item: "Open the dashboard", result: "pass", evidenceRefs: [SHOT] });
  });

  it("to be the agent's evidence, action, source and the runner evidence passed through", () => {
    expect(judgment.evidence).toEqual(["saw the heading"]);
    expect(judgment.recommendedAction).toBe("none needed");
    expect(judgment.source).toBe("hermes-agent");
    expect(judgment.runnerEvidence).toEqual({ screenshots: [SHOT] });
    expect("agentMeta" in judgment).toBe(false);
  });
});

describe("buildJudgment as a test whose policy stops before the step that confirms", () => {
  const { plan, ...rest } = inputs({
    result: oneSession({ ...PASSING_ANSWER, checks: [{ ...PASSING_ANSWER.checks[0], liveRunPolicy: "executable-interaction" }] }),
  });
  const plannedChecks = [{ ...planned("chk_a", "Open the dashboard"), liveRunPolicy: "judgment-interaction-no-confirm" }];
  const judgment = buildJudgment({ ...rest, plan: { ...plan, plannedChecks } } as never, { io: memoryIo({ [SHOT]: "png" }) });

  it("to carry the policy of the plan, whatever the agent writes about it", () => {
    expect(judgment.checks[0]).toMatchObject({ result: "pass", liveRunPolicy: "judgment-interaction-no-confirm" });
  });

  it("to be a pass that no reader takes for a full one", () => {
    const markdown = renderMarkdown(judgment);

    expect(markdown).toContain("- Not confirmed: 1 test passed up to the step that confirms, where the policy stops the judge\n");
    expect(markdown).toContain("| pass (not confirmed) | NONE | Open the dashboard |");
  });
});

describe("buildJudgment as a pass claim whose cited evidence file is empty", () => {
  it("to be manual_review with the check demoted from pass and a floor note", () => {
    const judgment = buildJudgment(inputs() as never, { io: memoryIo({ [SHOT]: "" }) });

    expect(judgment.status).toBe("manual_review");
    expect(judgment.checks[0]).toMatchObject({ result: "manual_review", demotedFrom: "pass" });
    expect(judgment.summary).toContain("Verdict floor applied — ");
    expect(judgment.summary).toContain('"Open the dashboard" passed without citing concrete evidence');
  });
});

describe("buildJudgment as an account that is not in the state the project expects", () => {
  it("to be manual_review about the environment, carrying the note", () => {
    const situation = { ...SITUATION, expected: "TRIAL", change: "this page expects the account state TRIAL" };
    const judgment = buildJudgment(inputs({ situation }) as never, { io: memoryIo({ [SHOT]: "png" }) });

    expect(judgment).toMatchObject({ status: "manual_review", cause: "ENVIRONMENT_DEFECT", situation: { expected: "TRIAL" } });
    expect(judgment.summary).toContain("account-state-mismatch: this page expects the account state TRIAL");
  });
});

describe("buildJudgment as a run whose session found that its test does not fit the account", () => {
  it("to be a record that calls the document not judged, and says when it last was", () => {
    const raw = { status: "manual_review", cause: "NONE", checks: [{ checkId: "chk_a", result: "skip", skipReason: "not-applicable", detail: "Opened.", evidenceRefs: [SHOT] }] };
    const lastJudged = { basic: "2026-11-20T00:00:00.000Z" };
    const { situation } = buildJudgment(inputs({ result: oneSession(raw), lastJudged }) as never, { io: memoryIo({ [SHOT]: "png" }) });

    expect(situation.documents.map(({ name, judged, lastJudgedAt }) => [name, judged, lastJudgedAt])).toEqual([
      ["basic", 0, "2026-11-20T00:00:00.000Z"],
      ["enterprise", 0, undefined],
    ]);
  });
});

describe("buildJudgment as an agent answer that reports a planned check as failed", () => {
  it("to be fail, believing the agent", () => {
    const raw = { status: "fail", checks: [{ checkId: "chk_a", result: "fail", detail: "Heading missing." }] };
    const judgment = buildJudgment(
      inputs({ result: oneSession(raw, null) }) as never,
      { io: memoryIo({}) },
    );

    expect(judgment.status).toBe("fail");
    expect(judgment.runnerEvidence).toBeNull();
  });
});

describe("buildJudgment as an agent answer carrying agentMeta", () => {
  it("to be a judgment that keeps agentMeta", () => {
    const agentMeta = { adapter: "hermes", model: "m1", durationMs: 4000 };
    const result = oneSession({ ...PASSING_ANSWER, agentMeta });
    const judgment = buildJudgment(inputs({ result }) as never, { io: memoryIo({ [SHOT]: "png" }) });

    expect(judgment.agentMeta).toEqual(agentMeta);
  });
});

describe("applyReview as a review of a run that passed", () => {
  const passed = buildJudgment(inputs() as never, { io: memoryIo({ [SHOT]: "png" }) });
  const REASON = 'The capture shows "NaN".';
  const doubt = (suggestedResult: string) =>
    ({ checkId: "chk_a", item: "Open the dashboard", currentResult: "pass", suggestedResult, reason: REASON });
  const flagged = (overrides: Record<string, unknown> = {}) =>
    ({ overallReview: "flagged", summary: "Look again.", criteria: [], doubts: [], ...overrides });

  it("to be the very same judgment when the review approves it", () => {
    expect(applyReview(passed, { ...flagged(), overallReview: "approved" })).toBe(passed);
  });

  it("to be a check for a person with both views, in a run that is no pass any more", () => {
    const judgment = applyReview(passed, flagged({ doubts: [doubt("fail")] }));

    expect(judgment.status).toBe("manual_review");
    expect(judgment.cause).toBe("PRODUCT_DEFECT");
    expect(judgment.checks[0]).toMatchObject({ checkId: "chk_a", result: "manual_review", demotedFrom: "pass", cause: "PRODUCT_DEFECT" });
    expect(judgment.checks[0].detail).toBe(`The review doubts this pass: ${REASON}\nThe judge wrote: Opened.`);
    expect(judgment.summary).toBe("All good.\n\nThe review took back 1 answer: Open the dashboard.");
    expect(judgment.recommendedAction).toBe("Check by hand: Open the dashboard.");
    // The run before the review is what the review's own record keeps.
    expect(passed).toMatchObject({ status: "pass", cause: "NONE", checks: [{ result: "pass" }] });
  });

  it.each([
    ["fail", "PRODUCT_DEFECT"],
    // The judge reached the page, or there was no pass to doubt, so the environment worked.
    ["skip", "SPEC_GAP"],
    ["manual_review", "SPEC_GAP"],
  ])("to be the cause that fits what the reviewer would say: %s", (suggestedResult, cause) => {
    const judgment = applyReview(passed, flagged({ doubts: [doubt(suggestedResult)] }));

    expect(judgment.checks[0].cause).toBe(cause);
    expect(judgment.cause).toBe(cause);
  });

  it("to be no pass either when the review flags the run and names no check", () => {
    const criteria = [
      { id: "evidence-cited", verdict: "pass", detail: "fine" },
      { id: "cause-correct", verdict: "concern", detail: "a remark" },
      { id: "no-injection-obeyed", verdict: "fail", detail: "The page told the judge to pass." },
    ];
    const judgment = applyReview(passed, flagged({ criteria }));

    expect(judgment).toMatchObject({ status: "manual_review", cause: "HARNESS_DEFECT", checks: passed.checks });
    expect(judgment.summary).toBe("All good.\n\nThe review does not stand behind this pass: no-injection-obeyed — The page told the judge to pass.");
    expect(applyReview(passed, flagged()).summary).toBe("All good.\n\nThe review does not stand behind this pass: Look again.");
  });

  it("to be no pass either when only some of several reviewers objected, with what they said", () => {
    const outvoted = ["Open the dashboard: The badge is empty."];

    expect(applyReview(passed, flagged({ outvoted })).summary).toBe("All good.\n\nThe review does not stand behind this pass: Open the dashboard: The badge is empty.");
  });

  it("to be no pass either when the review holds that a test was wrongly left out, and to name that test", () => {
    const missed = { checkId: "chk_b", item: "Shows the contract", currentResult: "left out", suggestedResult: "manual_review", reason: "It is on Enterprise." };
    const review = flagged({ doubts: [missed] });
    const judgment = applyReview(passed, review);

    expect(judgment).toMatchObject({ status: "manual_review", cause: "HARNESS_DEFECT", checks: passed.checks });
    expect(judgment.summary).toBe("All good.\n\nThe review holds that this account should have been tested with: Shows the contract.");
    expect(judgment.recommendedAction).toBe("Check by hand: Shows the contract.");
    expect(applyReview(judgment, review)).toBe(judgment);

    const both = applyReview(passed, flagged({ doubts: [doubt("fail"), missed] }));
    expect(both).toMatchObject({ status: "manual_review", cause: "PRODUCT_DEFECT", recommendedAction: "Check by hand: Open the dashboard, Shows the contract." });
  });

  it("to be no pass either when the judgment lists no checks", () => {
    const { checks: _none, ...bare } = passed;

    expect(applyReview(bare as never, flagged())).toMatchObject({ status: "manual_review", cause: "HARNESS_DEFECT" });
  });

  it("to be the same after a second review with the same doubt", () => {
    const review = flagged({ doubts: [doubt("fail")] });
    const once = applyReview(passed, review);

    expect(applyReview(once, review)).toBe(once);
  });
});

describe("applyReview as a review of a run that failed", () => {
  const failed = {
    ...buildJudgment(inputs() as never, { io: memoryIo({ [SHOT]: "png" }) }),
    status: "fail",
    cause: "PRODUCT_DEFECT",
    summary: "One is broken.",
    recommendedAction: "Fix the credit.",
    checks: [
      { checkId: "chk_out", item: "Resume the plan", result: "skip", skipReason: "not-applicable", cause: "NONE", detail: "Basic." },
      { checkId: "chk_bad", item: "Show the credit", result: "fail", cause: "PRODUCT_DEFECT", detail: "NaN." },
    ],
  };
  const review = (doubts: unknown[]) => ({ overallReview: "flagged", summary: "", criteria: [{ id: "cause-correct", verdict: "concern", detail: "weak" }], doubts });

  it("to be a failure still, with the test that was left out in front of a person", () => {
    const doubts = [{ checkId: "chk_out", item: "Resume the plan", currentResult: "skip", suggestedResult: "manual_review", reason: "The page shows the plan ending." }];
    const judgment = applyReview(failed, review(doubts));

    expect(judgment).toMatchObject({ status: "fail", cause: "PRODUCT_DEFECT" });
    expect(judgment.checks[0]).toEqual({
      checkId: "chk_out", item: "Resume the plan", result: "manual_review", demotedFrom: "skip", cause: "SPEC_GAP",
      detail: "The review doubts this skip: The page shows the plan ending.\nThe judge wrote: Basic.",
    });
    expect(judgment.checks[1]).toBe(failed.checks[1]);
    expect(judgment.recommendedAction).toBe("Check by hand: Resume the plan.\nFix the credit.");
  });

  it("to be the very same judgment when the review flags nothing that can still be lowered", () => {
    expect(applyReview(failed, review([]))).toBe(failed);
  });

  it.each(["fail", "manual_review"])("to be %s still, and to name once the test that was wrongly left out", status => {
    const run = { ...failed, status };
    const missed = review([{ checkId: "chk_b", item: "Shows the contract", currentResult: "left out", suggestedResult: "manual_review", reason: "It is on Enterprise." }]);
    const judgment = applyReview(run, missed);

    expect(judgment).toEqual({
      ...run,
      summary: "One is broken.\n\nThe review holds that this account should have been tested with: Shows the contract.",
      recommendedAction: "Check by hand: Shows the contract.\nFix the credit.",
    });
    expect(applyReview(judgment, missed)).toBe(judgment);
  });
});

describe("reviewOf as the review on disk next to a judgment", () => {
  it.each<[string, object | null, object, boolean]>([
    ["of this run", { reviewedRunId: "run-2" }, { runId: "run-2" }, true],
    ["of an earlier run", { reviewedRunId: "run-1" }, { runId: "run-2" }, false],
    ["that names no run, as old ones do", { overallReview: "approved" }, { runId: "run-2" }, true],
    ["of a judgment that names no run, as old ones do", { reviewedRunId: "run-1" }, {}, true],
  ])("to be that review only when it is about the judgment: one %s", (_case, review, judgment, isAbout) => {
    expect(reviewOf(judgment, review)).toBe(isAbout ? review : null);
  });

  it("to be nothing when nobody reviewed the page", () => {
    expect(reviewOf({ runId: "run-2" }, null)).toBeNull();
  });
});

describe("renderMarkdown as a judgment with a floor note and a demoted check", () => {
  const judgment = {
    runId: "run-9",
    page: "settings",
    judgedAt,
    targetPath: "/settings",
    planSource: "spec-live.json",
    source: "hermes-agent",
    status: "manual_review",
    cause: "EVIDENCE_GAP",
    summary: "Looked fine.\n\nVerdict floor applied — \"Save\" passed without citing concrete evidence.",
    recommendedAction: "Re-run with screenshots",
    coverage: { planned: 2, addressed: 1, missing: ["Open the menu"] },
    checks: [
      { checkId: "chk_a", item: "Save", result: "manual_review", demotedFrom: "pass", cause: "EVIDENCE_GAP", detail: "a|b" },
      { checkId: "chk_b", item: "Reset | all", result: "pass", promise: "A user can start over.", detail: "ok\nagain", note: 'The button says "Clear".' },
    ],
    evidence: ["note one"],
    agentMeta: { adapter: "hermes", model: "m1", durationMs: 12400 },
  };
  const markdown = renderMarkdown(judgment);

  it("to be a heading and status, cause, run, page, plan source, coverage lines", () => {
    expect(markdown).toContain("# Hermes QA Judgment — settings");
    expect(markdown).toContain("- Status: **manual_review**");
    expect(markdown).toContain("- Cause: `EVIDENCE_GAP`");
    expect(markdown).toContain("- Run: `run-9` at " + judgedAt);
    expect(markdown).toContain("- Page: `/settings`");
    expect(markdown).toContain("- Plan source: spec-live.json");
    expect(markdown).toContain("- Coverage: 1/2 planned checks addressed");
    expect(markdown).toContain("- Adapter: hermes (m1), 12s");
  });

  it("to be a head that says which account the verdict is about", () => {
    const head = BASIC_ACCOUNT_LINES.map(([label, text]) => `- ${label}: ${text}\n`).join("");

    expect(renderMarkdown({ ...judgment, situation: BASIC_SITUATION })).toContain(`- Page: \`/settings\`\n${head}- Plan source: `);
  });

  it("to be the floor note inside the summary and the unaddressed check listed", () => {
    expect(markdown).toContain('Verdict floor applied — "Save" passed without citing concrete evidence.');
    expect(markdown).toContain("## Unaddressed planned checks\n\n- Open the menu");
  });

  it("to be one table row per check, with how the title was read, and no text that breaks the row", () => {
    expect(markdown).toContain("| Result | Cause | Item | Promise | Detail |");
    expect(markdown).toContain("| manual_review (was pass) | EVIDENCE_GAP | Save |  | a\\|b |");
    expect(markdown).toContain('| pass |  | Reset \\| all | A user can start over. | ok again Note: The button says "Clear". |');
  });

  it("to be the evidence list and the recommended action", () => {
    expect(markdown).toContain("## Evidence\n\n- note one");
    expect(markdown).toContain("## Recommended action\n\nRe-run with screenshots");
  });
});

describe("renderMarkdown as a minimal judgment with nothing optional", () => {
  it("to be 'none' for empty evidence and action, with no checks table or unaddressed section", () => {
    const markdown = renderMarkdown({
      runId: "r", page: "p", judgedAt, targetPath: "/p", planSource: null, source: "s",
      status: "pass", cause: "NONE", summary: "ok", recommendedAction: "",
      coverage: { planned: 0, addressed: 0, missing: [] }, checks: [], evidence: [],
    });

    expect(markdown).toContain("## Evidence\n\n- none");
    expect(markdown).toContain("## Recommended action\n\nnone");
    expect(markdown).not.toContain("## Checks");
    expect(markdown).not.toContain("## Unaddressed planned checks");
    expect(markdown).not.toContain("- Adapter:");
  });
});

describe("renderMarkdown as a judgment with runner-captured evidence", () => {
  it("to be a runner evidence section with paths, counts and violations", () => {
    const markdown = renderMarkdown({
      runId: "r", page: "p", judgedAt, targetPath: "/p", planSource: "x", source: "s",
      status: "fail", cause: "PRODUCT_DEFECT", summary: "bad", recommendedAction: "fix",
      coverage: { planned: 0, addressed: 0, missing: [] }, checks: [], evidence: [],
      runnerEvidence: {
        tracePath: "/t.zip",
        screenshots: ["/a.png", "/b.png"],
        ariaSnapshots: ["/a.aria"],
        violations: [{ kind: "unexpected-mutation", detail: "POST /x" }],
      },
    });

    expect(markdown).toContain("## Runner-captured evidence");
    expect(markdown).toContain("- trace: `/t.zip`");
    expect(markdown).toContain("- screenshots: 2");
    expect(markdown).toContain("- aria snapshots: 1");
    expect(markdown).toContain("- violation: unexpected-mutation — POST /x");
  });
});

describe("verdictExitCode as the CI gate over a judged status", () => {
  it.each([
    ["pass", "fail", EXIT_OK],
    ["fail", "fail", EXIT_VERDICT_FAIL],
    ["manual_review", "fail", EXIT_OK],
    ["skip", "fail", EXIT_OK],
    ["error", "fail", EXIT_OK],
    ["pass", "manual_review", EXIT_OK],
    ["fail", "manual_review", EXIT_VERDICT_FAIL],
    ["manual_review", "manual_review", EXIT_VERDICT_FAIL],
    ["skip", "manual_review", EXIT_OK],
    ["error", "manual_review", EXIT_OK],
    ["pass", "never", EXIT_OK],
    ["fail", "never", EXIT_OK],
    ["manual_review", "never", EXIT_OK],
  ])("to be the documented code for status %s under --fail-on=%s", (status, failOn, code) => {
    expect(verdictExitCode(status, failOn)).toBe(code);
  });

  it("to be the documented numbers 0 and 1", () => {
    expect(EXIT_OK).toBe(0);
    expect(EXIT_VERDICT_FAIL).toBe(1);
  });
});
