import { describe, expect, it } from "vitest";
import {
  decideSessions,
  listRunnerFiles,
  mergeRunnerEvidence,
  normalizeBrowseDecision,
  shareRunnerEvidence,
} from "../judge-verdict.mjs";

const FILES: Record<string, string> = {
  "/e/score.yaml": '- text: "98%"\n',
  "/e/badge.yaml": '- text: "Pro plan"\n',
  "/e/free.yaml": '- text: "Free plan"\n',
  "/e/final.yaml": '- text: "Signed out"\n',
};
const io = {
  fileExists: (path: string) => path in FILES,
  readText: (path: string) => FILES[path] ?? "",
};

const SCORE = { checkId: "chk_score", item: "shows the score" };
const BADGE = { checkId: "chk_badge", item: "shows the plan badge" };

type Check = Record<string, unknown>;

/** One session: the test it was asked about, what it answered, and what its own browser captured. */
function session(planned: typeof SCORE, check: Check, { snapshot = "/e/score.yaml", ...raw }: Record<string, unknown> = {}) {
  return {
    plannedChecks: [planned],
    runnerEvidence: { ariaSnapshots: [snapshot] },
    raw: { status: "pass", summary: `${planned.item} done`, checks: [{ ...planned, confidence: "high", ...check }], ...raw },
  };
}

const scorePasses = () => session(SCORE, { result: "pass", detail: 'the card reads "98%"' });
const badgePasses = () => session(BADGE, { result: "pass", detail: 'the badge reads "Pro plan"' }, { snapshot: "/e/badge.yaml" });
const badgeSkipped = (skipReason?: string, { detail = 'the badge reads "Free plan"', status = "manual_review" } = {}) =>
  session(BADGE, { result: "skip", detail, skipReason }, { status, cause: "ENVIRONMENT_DEFECT", snapshot: "/e/free.yaml" });

describe("decideSessions as one session per test", () => {
  it("to be a pass when every session's own evidence shows what it quotes", () => {
    const decision = decideSessions([scorePasses(), badgePasses()], io);

    expect(decision.status).toBe("pass");
    expect(decision.cause).toBe("NONE");
    expect(decision.coverage).toMatchObject({ planned: 2, addressed: 2, missing: [] });
    expect(decision.summary).toBe("shows the score: shows the score done\nshows the plan badge: shows the plan badge done");
  });

  it("to be no pass for a quote that only another session's browser showed", () => {
    const quotesTheOtherPage = session(BADGE, { result: "pass", detail: 'the card reads "98%"' }, { snapshot: "/e/badge.yaml" });

    const decision = decideSessions([scorePasses(), quotesTheOtherPage], io);

    expect(decision.status).toBe("manual_review");
    expect(decision.checks.map(check => check.result)).toEqual(["pass", "manual_review"]);
  });

  it("to be a fail with the failing session's cause, whatever the others say", () => {
    const badgeFails = session(BADGE, { result: "fail", detail: "no badge", cause: "PRODUCT_DEFECT" }, { status: "fail", cause: "PRODUCT_DEFECT" });

    const decision = decideSessions([scorePasses(), badgeFails, badgeSkipped("blocked")], io);

    expect(decision.status).toBe("fail");
    expect(decision.cause).toBe("PRODUCT_DEFECT");
  });

  it("to be an uncovered test when a session answers for another session's test", () => {
    const answersForScore = { ...badgePasses(), raw: scorePasses().raw };

    const decision = decideSessions([scorePasses(), answersForScore], io);

    expect(decision.status).toBe("manual_review");
    expect(decision.coverage).toMatchObject({ planned: 2, addressed: 1, missing: [BADGE.item], missingCheckIds: [BADGE.checkId] });
  });

  it("to be the same decision as before for a run with one session", () => {
    const { raw, plannedChecks, runnerEvidence } = scorePasses();
    const withMeta = { ...raw, agentMeta: { adapter: "claude", durationMs: 5 }, evidence: ["saw it"], recommendedAction: "none" };

    const decision = decideSessions([{ raw: withMeta, plannedChecks, runnerEvidence }], io);

    expect(decision).toEqual(normalizeBrowseDecision(withMeta, { plannedChecks, runnerEvidence, ...io }));
    expect(decision.summary).toBe("shows the score done");
    expect(decision.agentMeta).toEqual({ adapter: "claude", durationMs: 5 });
  });

  it("to be the summed time of its sessions", () => {
    const timed = (base: ReturnType<typeof scorePasses>, durationMs: number) =>
      ({ ...base, raw: { ...base.raw, agentMeta: { adapter: "claude", durationMs } } });

    expect(decideSessions([timed(scorePasses(), 26_000), timed(badgePasses(), 14_000)], io).agentMeta)
      .toEqual({ adapter: "claude", durationMs: 40_000, sessions: 2 });
  });
});

describe("decideSessions as a session that skipped its test", () => {
  it.each([
    ["does not apply to this account", "not-applicable", "pass"],
    ["could not be reached", "blocked", "manual_review"],
    ["was skipped for no stated reason", undefined, "manual_review"],
    ["was skipped for a reason that does not exist", "too-hard", "manual_review"],
  ])("to be the right verdict when the test %s", (_situation, skipReason, status) => {
    expect(decideSessions([scorePasses(), badgeSkipped(skipReason)], io).status).toBe(status);
  });

  it("to be no way out of a test for an agent that shows nothing on the page to back it", () => {
    const unshown = badgeSkipped("not-applicable", { detail: 'the badge reads "Enterprise"' });

    const decision = decideSessions([scorePasses(), unshown], io);

    expect(decision.status).toBe("manual_review");
    expect(decision.summary).toContain('"shows the plan badge" was called not applicable without citing concrete evidence');
    expect(decision.checks[1]).not.toHaveProperty("skipReason");
  });

  it("to be no pass for a session that ran nothing, even when it calls itself one", () => {
    expect(decideSessions([scorePasses(), badgeSkipped("blocked", { status: "pass" })], io).status).toBe("manual_review");
  });

  it("to be a fail when the session itself says fail, whatever reason its skip gives", () => {
    expect(decideSessions([scorePasses(), badgeSkipped("not-applicable", { status: "fail" })], io).status).toBe("fail");
  });

  it.each([
    ["session", { cause: "PRODUCT_DEFECT" }, {}],
    ["session", { cause: "HARNESS_DEFECT" }, {}],
    ["check", {}, { cause: "PRODUCT_DEFECT" }],
    ["session, in its own spelling,", { cause: " product_defect" }, {}],
    ["check, in its own spelling,", {}, { cause: "Harness_Defect " }],
    ["status, in its own spelling,", { status: "FAIL", cause: undefined }, {}],
  ])("to be manual_review when the %s blames a defect while calling its test not applicable", (_who, raw, check) => {
    const blames = session(
      BADGE,
      { result: "skip", skipReason: "not-applicable", detail: 'the badge reads "Free plan"', ...check },
      { status: "manual_review", cause: "ENVIRONMENT_DEFECT", snapshot: "/e/free.yaml", ...raw },
    );

    expect(decideSessions([scorePasses(), blames], io).status).toBe("manual_review");
  });

  it("to be manual_review about the spec when no test applied, whatever the sessions blame, because nothing was verified", () => {
    const decision = decideSessions([badgeSkipped("not-applicable"), badgeSkipped("not-applicable")], io);

    expect(decision).toMatchObject({ status: "manual_review", cause: "SPEC_GAP" });
    expect(decision.summary).toContain("no check was executed");
  });

  it("to be no cause of what another session could not decide", () => {
    const undecided = session(SCORE, { result: "manual_review", detail: "two cards show a score" }, { status: "manual_review" });
    const wrongAccount = session(
      BADGE,
      { result: "skip", skipReason: "not-applicable", detail: 'the badge reads "Free plan"', cause: "ENVIRONMENT_DEFECT" },
      { status: "manual_review", snapshot: "/e/free.yaml" },
    );

    expect(decideSessions([undecided, wrongAccount], io)).toMatchObject({ status: "manual_review", cause: "HARNESS_DEFECT" });
  });

  it("to be a skip that keeps its reason, and no reason on any other result", () => {
    const passes = session(SCORE, { result: "pass", detail: 'the card reads "98%"', skipReason: "not-applicable" });

    const [score, badge] = decideSessions([passes, badgeSkipped("not-applicable")], io).checks as Check[];

    expect(badge.skipReason).toBe("not-applicable");
    expect(score).not.toHaveProperty("skipReason");
  });
});

describe("decideSessions as an answer that says how it read the title", () => {
  it("to be that promise and the note beside the check, and neither when the agent gave none", () => {
    const reads = session(SCORE, {
      result: "pass", detail: 'the card reads "98%"', promise: " A user sees how healthy the account is.\n", note: "The label is new.",
    });

    const [score, badge] = decideSessions([reads, badgePasses()], io).checks as Check[];

    expect(score).toMatchObject({ result: "pass", promise: "A user sees how healthy the account is.", note: "The label is new." });
    expect(badge).not.toHaveProperty("promise");
    expect(badge).not.toHaveProperty("note");
  });
});

describe("decideSessions as a run with no test to judge", () => {
  const judgedNothing = (violations: Array<{ kind: string, detail: string }> = []) => decideSessions([], { ...io, violations });

  it("to be manual_review about the spec, because nothing shows that the page works", () => {
    const decision = judgedNothing();

    expect(decision).toMatchObject({ status: "manual_review", cause: "SPEC_GAP", checks: [], coverage: { planned: 0, addressed: 0 } });
    expect(decision.summary).toMatch(/^No test was judged\./);
  });

  it.each([
    ["off-origin-navigation", "fail", "HARNESS_DEFECT"],
    ["blocked-mutation", "manual_review", "SPEC_GAP"],
    ["account-state-mismatch", "manual_review", "ENVIRONMENT_DEFECT"],
  ])("to still answer for what the run did before, here %s", (kind, status, cause) => {
    expect(judgedNothing([{ kind, detail: "x" }])).toMatchObject({ status, cause });
  });
});

describe("decideSessions as a plan with nothing written to check", () => {
  it("to be manual_review for a run without a single planned test, whatever the agent invents", () => {
    const { raw, runnerEvidence } = scorePasses();

    const decision = decideSessions([{ raw, plannedChecks: [], runnerEvidence }], io);

    expect(decision.status).toBe("manual_review");
    expect(decision.summary).toContain("the plan has no test");
  });

  it.each([
    ["a pass", { result: "pass" }],
    ["not applicable", { result: "skip", skipReason: "not-applicable" }],
  ])("to be manual_review for a test whose sentences nobody wrote, even when the agent calls it %s", (_claim, check) => {
    const unwritten = session({ ...BADGE, unwritten: true } as typeof BADGE, { detail: 'the badge reads "Pro plan"', ...check }, { snapshot: "/e/badge.yaml" });

    const decision = decideSessions([scorePasses(), unwritten], io);

    expect(decision.status).toBe("manual_review");
    expect(decision.checks[1].result).toBe("manual_review");
    expect(decision.summary).toContain('"shows the plan badge" has no sentences in the spec document');
  });
});

describe("runner evidence as a run with several browsers", () => {
  const first = { tracePath: "/e/1.zip", harPath: "/e/1.har", videoPath: null, screenshots: ["/e/1.png"], ariaSnapshots: ["/e/1.yaml"], violations: [{ kind: "a" }], uploads: [{ receiptId: "u1" }] };
  const second = { tracePath: "/e/2.zip", harPath: null, videoPath: null, screenshots: ["/e/2.png"], ariaSnapshots: [], violations: [], checkpoints: [{ checkId: "chk_badge" }] };

  it("to be one record that still names every session's recordings and captures", () => {
    const merged = mergeRunnerEvidence([first, second]);

    expect(merged).toMatchObject({ screenshots: ["/e/1.png", "/e/2.png"], violations: [{ kind: "a" }], uploads: [{ receiptId: "u1" }], checkpoints: [{ checkId: "chk_badge" }] });
    expect(listRunnerFiles(merged).map(file => file.path).sort())
      .toEqual(["/e/1.har", "/e/1.png", "/e/1.yaml", "/e/1.zip", "/e/2.png", "/e/2.zip"]);
  });

  it("to be the lone record unchanged, or null when no browser was the runner's", () => {
    expect(mergeRunnerEvidence([first])).toBe(first);
    expect(mergeRunnerEvidence([null, null])).toBeNull();
    expect(listRunnerFiles(null)).toEqual([]);
  });
});

describe("runner evidence as one remote browser shared by every session", () => {
  const score = { checkId: "chk_score", evidenceRefs: ["/e/score.yaml"] };
  const badge = { checkId: "chk_badge", evidenceRefs: ["/e/badge.yaml"] };
  const evidence = {
    ariaSnapshots: ["/e/score.yaml", "/e/badge.yaml", "/e/final.yaml"],
    screenshots: [],
    checkpoints: [score, badge],
    uploads: [],
  };

  it("to be each session's own captures, with the closing capture left to the last", () => {
    const shared = shareRunnerEvidence([
      { plannedChecks: [SCORE], ownEvidence: { checkpoints: [score], uploads: [] } },
      { plannedChecks: [BADGE], ownEvidence: { checkpoints: [badge], uploads: [] } },
    ], evidence);

    expect(shared.map(({ runnerEvidence }) => runnerEvidence.ariaSnapshots)).toEqual([
      ["/e/score.yaml"],
      ["/e/badge.yaml", "/e/final.yaml"],
    ]);
  });

  it("to be no pass on what an earlier, failed attempt at the same test captured or uploaded", () => {
    const lost = { receiptId: "upload_1", checkId: "chk_score", path: "/f.pdf" };
    const upload = { ...SCORE, uploadFixtures: { doc: "/f.pdf" } };
    const claims = session(upload, { result: "pass", detail: 'the card reads "98%"', uploadRefs: ["upload_1"] });

    const [shared] = shareRunnerEvidence(
      [{ ...claims, ownEvidence: { checkpoints: [], uploads: [] } }],
      { ...evidence, uploads: [lost] },
    );

    expect(shared.runnerEvidence).toMatchObject({ ariaSnapshots: ["/e/final.yaml"], checkpoints: [], uploads: [] });
    expect(decideSessions([shared], io).status).toBe("manual_review");
  });
});
