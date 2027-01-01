/** The account record of a judgment: a Basic account, read by the survey. `quotes` hold what its page said. */
const PLAN = { name: "plan", value: "Basic", quotes: ["Your plan: Basic, someone@example.com"], captures: ["/runs/r1/account.yaml"] };

export const BASIC_SITUATION = {
  source: "survey",
  expected: null,
  change: null,
  facts: [PLAN],
  documents: [
    { name: "basic", readWhen: "Basic.", tests: 4, judged: 4 },
    { name: "common", readWhen: "always", tests: 3, judged: 2 },
    { name: "enterprise", readWhen: "Enterprise.", tests: 1, judged: 0 },
    { name: "trial", readWhen: "A trial.", tests: 5, judged: 0, lastJudgedAt: "2026-11-20T02:00:00.000Z" },
  ],
  leftOut: [{ checkId: "chk_e", item: "shows the contract", document: "enterprise", because: PLAN }],
  stopped: [{ kind: "blocked-mutation", detail: "POST /api/stats" }],
};

/** What every report on that judgment says about it, by label. */
export const BASIC_ACCOUNT_LINES = [
  ["Account", "plan: Basic"],
  ["Judged", "basic.md (4 of 4 tests), common.md (2 of 3 tests)"],
  ["Not judged", "enterprise.md (1 test, no verdict on record), trial.md (5 tests, last judged 2026-11-20)"],
];
