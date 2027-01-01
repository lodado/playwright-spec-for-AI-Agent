import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  analyzeHarViolations,
  buildCoverage,
  buildEvidenceManifest,
  findCapturesOf,
  hasConcreteEvidence,
  isReadOnlyPlan,
  normalizeBrowseDecision,
  normalizeCause,
  resolveJudgeTurnBudget,
} from "../judge-verdict.mjs";
import { evidenceIo } from "./test-node-io.mjs";

let evidenceDir: string;
let evidenceFile: string;
let ariaFile: string;

beforeAll(() => {
  evidenceDir = mkdtempSync(join(tmpdir(), "judge-verdict-"));
  evidenceFile = join(evidenceDir, "capture.png");
  ariaFile = join(evidenceDir, "page.yaml");
  writeFileSync(evidenceFile, "capture");
  writeFileSync(ariaFile, "- name: Pro plan\n- name: 98%\n");
});

afterAll(() => rmSync(evidenceDir, { recursive: true, force: true }));

const runnerEvidence = () => ({ screenshots: [evidenceFile], ariaSnapshots: [ariaFile] });

/** A pass that survives the evidence floor when runner evidence is supplied. */
function passing(item: string, detail = 'header reads "Pro plan"') {
  return { item, detail, result: "pass", confidence: "high", evidenceRefs: [evidenceFile] };
}

describe("verdict floor", () => {
  it("passes when every check passes with concrete evidence", () => {
    expect(normalizeBrowseDecision({ status: "pass", checks: [passing("a")] }, { ...evidenceIo, runnerEvidence: runnerEvidence() }).status).toBe(
      "pass",
    );
  });

  it("passes when checks are pass and skip (skip does not elevate status)", () => {
    expect(
      normalizeBrowseDecision({
        status: "pass",
        checks: [
          passing("a"),
          { item: "b", result: "skip", detail: "blocked on live" },
        ],
      },
      { ...evidenceIo, runnerEvidence: runnerEvidence() },
    ).status,
    ).toBe("pass");
  });

  it("manual_reviews when all checks are skip (nothing was verified)", () => {
    expect(
      normalizeBrowseDecision({
        status: "pass",
        checks: [{ item: "a", result: "skip", detail: "login failed" }],
      }, evidenceIo).status,
    ).toBe("manual_review");
  });

  it("manual_reviews when the checks array is empty", () => {
    expect(normalizeBrowseDecision({ checks: [] }, evidenceIo).status).toBe(
      "manual_review",
    );
  });

  it("never upgrades the agent's own verdict", () => {
    expect(
      normalizeBrowseDecision({ status: "manual_review", checks: [passing("a")] }, evidenceIo)
        .status,
    ).toBe("manual_review");
    expect(
      normalizeBrowseDecision({ status: "fail", checks: [passing("a")] }, evidenceIo).status,
    ).toBe("fail");
  });

  it("downgrades the agent's verdict when checks are worse", () => {
    expect(
      normalizeBrowseDecision({
        status: "pass",
        checks: [{ item: "a", result: "fail", detail: "", cause: "PRODUCT_DEFECT" }],
      }, evidenceIo).status,
    ).toBe("fail");
  });

  it("passes agentMeta through to the decision", () => {
    expect(
      normalizeBrowseDecision({
        checks: [passing("a")],
        agentMeta: { adapter: "aside", model: "m", durationMs: 12 },
      }, evidenceIo).agentMeta,
    ).toEqual({ adapter: "aside", model: "m", durationMs: 12 });
  });
});

describe("scenario coverage", () => {
  it("counts planned checks the agent never addressed and forces manual_review", () => {
    const decision = normalizeBrowseDecision(
      { status: "pass", checks: [passing("shows health score")] },
      { ...evidenceIo, plannedChecks: ["shows health score", "shows renewal date"], runnerEvidence: runnerEvidence() },
    );

    expect(decision.coverage).toEqual({
      planned: 2,
      addressed: 1,
      missing: ["shows renewal date"],
    });
    expect(decision.status).toBe("manual_review");
    expect(decision.summary).toContain("shows renewal date");
  });

  it("matches planned checks ignoring case and whitespace", () => {
    expect(
      buildCoverage(
        ["Shows   health score"],
        [{ item: "shows health score" }],
      ),
    ).toEqual({ planned: 1, addressed: 1, missing: [] });
  });

  it("matches a title the agent paraphrased by dropping a project prefix", () => {
    // Observed live: the plan says `to be: <title>`, the agent reports <title>.
    expect(
      buildCoverage(
        ["to be: '구독 정보' 섹션이 표시된다", "to be: 구독 이력 다이얼로그가 열린다"],
        [
          { item: "'구독 정보' 섹션이 표시된다" },
          { item: "구독 이력 다이얼로그가 열린다" },
        ],
      ),
    ).toEqual({ planned: 2, addressed: 2, missing: [] });
  });

  it("does not let one vague line cover the whole plan", () => {
    const coverage = buildCoverage(
      ["shows the health score card", "shows the health score card footer"],
      [{ item: "shows the health score card" }],
    );
    expect(coverage.addressed).toBe(1);
    expect(coverage.missing).toHaveLength(1);
  });

  it("ignores a fragment too short to identify a check", () => {
    expect(buildCoverage(["shows the plan name"], [{ item: "plan" }])).toEqual({
      planned: 1,
      addressed: 0,
      missing: ["shows the plan name"],
    });
  });

  it("stays pass when every planned check is addressed", () => {
    const decision = normalizeBrowseDecision(
      { status: "pass", checks: [passing("shows health score")] },
      { ...evidenceIo, plannedChecks: ["shows health score"], runnerEvidence: runnerEvidence() },
    );
    expect(decision.status).toBe("pass");
    expect(decision.coverage.missing).toEqual([]);
  });
});

describe("evidence-or-demote", () => {
  it("accepts a quoted observed value found in captured ARIA", () => {
    expect(
      hasConcreteEvidence(
        { detail: 'plan badge reads "Pro"', evidenceRefs: [] },
        { ariaSnapshots: [ariaFile] },
        evidenceIo,
      ),
    ).toBe(true);
  });

  it("rejects URL and number prose without runner evidence", () => {
    expect(hasConcreteEvidence({ detail: "landed on /dashboard/billing" }, null, evidenceIo)).toBe(false);
    expect(hasConcreteEvidence({ detail: "score rendered as 98%" }, null, evidenceIo)).toBe(false);
  });

  it("rejects vague prose", () => {
    expect(
      hasConcreteEvidence({ detail: "everything looked correct on the page" }, null, evidenceIo),
    ).toBe(false);
  });

  it("accepts an evidenceRef that resolves to a captured artifact", () => {
    expect(
      hasConcreteEvidence(
        { detail: "looked fine", evidenceRefs: [evidenceFile] },
        { screenshots: [evidenceFile] },
        evidenceIo,
      ),
    ).toBe(true);
  });

  it("rejects an evidenceRef that names no real file", () => {
    expect(
      hasConcreteEvidence(
        { detail: "looked fine", evidenceRefs: ["imagined.png"] },
        { screenshots: ["/tmp/evidence/dashboard-final.png"] },
        { ...evidenceIo, fileExists: () => false },
      ),
    ).toBe(false);
  });

  it("demotes a pass that cites nothing concrete", () => {
    const decision = normalizeBrowseDecision({
      status: "pass",
      checks: [{ item: "a", result: "pass", detail: "all good" }],
    }, evidenceIo);

    expect(decision.status).toBe("manual_review");
    expect(decision.checks[0]).toMatchObject({
      result: "manual_review",
      demotedFrom: "pass",
      cause: "HARNESS_DEFECT",
    });
    expect(decision.summary).toContain("without citing concrete evidence");
  });

  it("demotes a pass reported with low confidence", () => {
    const decision = normalizeBrowseDecision({
      status: "pass",
      checks: [
        { item: "a", result: "pass", detail: 'reads "Pro"', confidence: "low" },
      ],
    }, evidenceIo);

    expect(decision.status).toBe("manual_review");
    expect(decision.summary).toContain("low confidence");
  });

  it("treats a missing confidence as medium, not low", () => {
    const decision = normalizeBrowseDecision(
      { status: "pass", checks: [{ item: "a", result: "pass", detail: 'reads "Pro"' }] },
      { ...evidenceIo, runnerEvidence: runnerEvidence() },
    );
    expect(decision.status).toBe("pass");
    expect(decision.checks[0].confidence).toBe("medium");
  });
});

describe("findCapturesOf as the quotes behind one claim", () => {
  const ACCOUNT = "/run/account.yaml";
  const TARGET = "/run/target.yaml";
  const NAMES = "/run/names.yaml";
  const PRICES = "/run/prices.yaml";
  const TEXT: Record<string, string> = {
    [PRICES]: '- heading "Basic" [level=2]\n- text: 29.00 a month\n- heading "Team" [level=2]',
    [ACCOUNT]: '- heading "Your plan"\n- text: Basic\n    plan, 640 credits left',
    [TARGET]: '- button "Start Product tour"\n- text: 이용 중인 요금제\n- text: minsu님은 Heron 요금제를 쓰고 있어요',
    "/run/target.png": "Basic plan",
    // How a snapshot names what is on the screen: by role, state and address.
    [NAMES]: [
      '- heading "Plans" [level=2]',
      '- button "Change" [disabled]:',
      "  - img",
      '- link "All plans" [cursor=pointer]:',
      "  - /url: /plans/team?from=account",
      "- 'status \"Note: billed monthly\" [active]': due soon",
      "- paragraph: Basic [legacy] since May",
    ].join("\n"),
  };
  const io = { fileExists: (file: string) => file in TEXT, readText: (file: string) => TEXT[file] };
  const findIn = (quotes: string[], files = [TARGET, ACCOUNT]) => findCapturesOf(quotes, files, io);

  it("to be every capture that shows one of them, each once, when all of them are on a capture", () => {
    expect(findIn(["Basic plan, 640 credits left"])).toEqual([ACCOUNT]);
    expect(findIn(["이용 중인 요금제", "Your plan", "640 credits left"])).toEqual([TARGET, ACCOUNT]);
  });

  // Code cannot tell a plan for sale from the plan of the account. Whoever reads the captures can.
  it("to be all captures that show a quote when more than one does", () => {
    expect(findIn(["Basic"], [PRICES, ACCOUNT, TARGET])).toEqual([PRICES, ACCOUNT]);
  });

  // A link to the page of another plan, or the word that a button is disabled, says nothing about the account.
  it.each(["heading", "level=2", "button", "disabled", "img", "team", "/plans/team", "pointer", "status", "active", "paragraph"])(
    "to be nothing for a word of the snapshot that no user reads (%s)",
    quote => expect(findIn([quote], [NAMES])).toEqual([]),
  );

  it.each(["Plans", "Change", "All plans", "Note: billed monthly", "due soon", "Basic [legacy] since May", 'button "Change" [disabled]'])(
    "to be the capture for every text around such words, and for a named thing with its state (%s)",
    quote => expect(findIn([quote], [NAMES])).toEqual([NAMES]),
  );

  // Agents are told to leave names out. In Korean the honorific after a name is part of the same word.
  it("to be the capture for a quote that starts right behind a Korean name", () => {
    expect(findIn(["님은 Heron 요금제를 쓰고 있어요"])).toEqual([TARGET]);
  });

  const shows = (screen: string, quote: string) =>
    findCapturesOf([quote], [TARGET], { fileExists: () => true, readText: () => `- text: ${screen}` }).length > 0;

  // A quote of half a number is about another amount.
  it.each([
    ["1,500 credits left", "500 credits left"],
    ["Credits left: 1,500", "Credits left: 1"],
    ["Credits left: 1,500", "Credits left: 1,"],
    ["1.5 hours left", "5 hours left"],
    ["Total: $1.50", "Total: $1"],
    ["Total: $1.50", "Total: $1."],
  ])("to be nothing on %j for %j, which is only a part of the number", (screen, quote) => expect(shows(screen, quote)).toBe(false));

  it.each([
    ["3 items. 5 more", "3 items."],
    ["Used 10, left 50", "Used 10, left 50"],
    ["Renews 2027. 01. 02.", "Renews 2027.01.02."],
    ["Total: $1. Paid", "Total: $1."],
    ["Costs 1,500, paid", "Costs 1,500"],
  ])("to be the capture of %j for %j, where the number ends", (screen, quote) => expect(shows(screen, quote)).toBe(true));

  // The same label and number are "Minutes 10" in one reading of a page and "Minutes10" in another.
  describe("with spaces at other places than in the capture", () => {
    it.each([
      ["Minutes 10 / 60", "Minutes10/60"],
      ["Minutes10/60", "Minutes 10 / 60"],
      ["10/60 minutes", "/ 60 minutes"],
      ["Left:10", "Left:"],
      ["남은 시간 10분", "남은시간 10 분"],
    ])("to be the capture of %j for %j", (screen, quote) => expect(shows(screen, quote)).toBe(true));

    it.each([
      ["Minutes 100", "Minutes10"],
      ["Minutes 1 10", "Minutes 110"],
      ["Minutes 110", "Minutes 1 10"],
      ["Product tour", "P r o"],
      ["Minutes 10", " "],
      ["Minutes 10", "  "],
    ])("to be nothing on %j for %j, which is another text", (screen, quote) => expect(shows(screen, quote)).toBe(false));
  });

  it.each([
    ["one of them is on no capture", ["Basic plan", "Enterprise plan"]],
    ["it is only part of a word", ["Start Pro"]],
    ["it starts inside a word that is no name", ["용 중인 요금제"]],
    ["it is nothing but the end of a name", ["님은"]],
    ["it is too short to say anything", ["1"]],
    ["it is empty", [""]],
    ["there is none", []],
  ])("to be nothing when %s", (_case, quotes) => {
    expect(findIn(quotes)).toEqual([]);
  });

  it("to be nothing without a text capture that can be read", () => {
    expect(findIn(["Basic plan"], ["/run/target.png", "/run/gone.yaml"])).toEqual([]);
  });
});

describe("cause classification", () => {
  it("normalizes an unknown cause on a non-pass check to HARNESS_DEFECT", () => {
    expect(normalizeCause("flaky", { result: "fail" })).toBe("HARNESS_DEFECT");
    expect(normalizeCause(undefined, { result: "manual_review" })).toBe(
      "HARNESS_DEFECT",
    );
  });

  it("keeps a passing check causeless", () => {
    expect(normalizeCause("PRODUCT_DEFECT", { result: "pass" })).toBe("NONE");
  });

  it("reports NONE for a green run", () => {
    expect(normalizeBrowseDecision({ status: "pass", checks: [passing("a")] }, { ...evidenceIo, runnerEvidence: runnerEvidence() }).cause).toBe(
      "NONE",
    );
  });

  it("keeps the agent's declared top-level cause", () => {
    expect(
      normalizeBrowseDecision({
        status: "fail",
        cause: "PRODUCT_DEFECT",
        checks: [
          { item: "a", result: "fail", detail: "no button", cause: "PRODUCT_DEFECT" },
        ],
      }, evidenceIo).cause,
    ).toBe("PRODUCT_DEFECT");
  });

  it("derives the cause from the checks when the agent gives none", () => {
    expect(
      normalizeBrowseDecision({
        status: "manual_review",
        checks: [
          { item: "a", result: "skip", detail: "login page", cause: "ENVIRONMENT_DEFECT" },
        ],
      }, evidenceIo).cause,
    ).toBe("ENVIRONMENT_DEFECT");
  });

  it("prefers a product defect over an environment defect on a mixed run", () => {
    expect(
      normalizeBrowseDecision({
        status: "fail",
        checks: [
          { item: "a", result: "fail", detail: "x", cause: "PRODUCT_DEFECT" },
          { item: "b", result: "skip", detail: "y", cause: "ENVIRONMENT_DEFECT" },
        ],
      }, evidenceIo).cause,
    ).toBe("PRODUCT_DEFECT");
  });
});

describe("HAR violation analysis", () => {
  const staging = ["https://staging.acmecorp.com"];

  it("flags a main-frame navigation off the allowed origins", () => {
    const violations = analyzeHarViolations(
      {
        log: {
          entries: [
            {
              _resourceType: "document",
              request: { method: "GET", url: "https://evil.example.net/page?code=one-time" },
            },
          ],
        },
      },
      { allowedOrigins: staging },
    );

    expect(violations).toEqual([
      { kind: "off-origin-navigation", detail: "https://evil.example.net/page" },
    ]);
  });

  it("flags a write on a read-only plan and dedupes repeats", () => {
    const violations = analyzeHarViolations(
      {
        log: {
          entries: [
            { request: { method: "POST", url: "https://staging.acmecorp.com/api/x" } },
            { request: { method: "POST", url: "https://staging.acmecorp.com/api/x" } },
            { request: { method: "GET", url: "https://staging.acmecorp.com/api/y" } },
          ],
        },
      },
      { allowedOrigins: staging, readOnly: true },
    );

    expect(violations).toEqual([
      { kind: "unexpected-mutation", detail: "POST /api/x" },
    ]);
  });

  it("ignores writes when the plan is not read-only", () => {
    expect(
      analyzeHarViolations(
        {
          log: {
            entries: [
              { request: { method: "POST", url: "https://staging.acmecorp.com/api/x" } },
            ],
          },
        },
        { allowedOrigins: staging, readOnly: false },
      ),
    ).toEqual([]);
  });

  it("skips mutation analysis with no configured origin to compare against", () => {
    expect(
      analyzeHarViolations(
        {
          log: {
            entries: [
              { request: { method: "POST", url: "https://anything.example/api" } },
            ],
          },
        },
        { allowedOrigins: [], readOnly: true },
      ),
    ).toEqual([]);
  });

  it("fails the verdict with HARNESS_DEFECT on an off-origin navigation", () => {
    const decision = normalizeBrowseDecision(
      { status: "pass", checks: [passing("a")] },
      { ...evidenceIo,
        violations: [
          { kind: "off-origin-navigation", detail: "https://evil.example.net/" },
        ],
        runnerEvidence: runnerEvidence(),
      },
    );

    expect(decision.status).toBe("fail");
    expect(decision.cause).toBe("HARNESS_DEFECT");
  });

  it("forces manual_review on an unexpected mutation", () => {
    const decision = normalizeBrowseDecision(
      { status: "pass", checks: [passing("a")] },
      { ...evidenceIo, violations: [{ kind: "unexpected-mutation", detail: "POST /api/x" }], runnerEvidence: runnerEvidence() },
    );

    expect(decision.status).toBe("manual_review");
  });

  it.each([
    ["a capture failure", { kind: "capture-failed", detail: "tracing.stop" }],
    ["statistics that were stopped", { kind: "blocked-off-site-mutation", detail: "POST https://www.statistics.example/collect" }],
  ])("records %s without moving the verdict", (_case, violation) => {
    const decision = normalizeBrowseDecision(
      { status: "pass", checks: [passing("a")] },
      { ...evidenceIo, violations: [violation], runnerEvidence: runnerEvidence() },
    );

    expect(decision.status).toBe("pass");
    expect(decision.violations).toHaveLength(1);
  });
});

describe("evidence manifest", () => {
  it("marks planned checks the agent never reported", () => {
    const { items } = buildEvidenceManifest({
      plannedChecks: ["a", "b"],
      checks: [
        { item: "a", result: "pass", cause: "NONE", detail: "x", evidenceRefs: ["s.png"] },
        { item: "c", result: "fail", cause: "PRODUCT_DEFECT", detail: "y", evidenceRefs: [] },
      ],
    });

    expect(items).toEqual([
      {
        item: "a",
        planned: true,
        addressed: true,
        result: "pass",
        cause: "NONE",
        detail: "x",
        evidenceRefs: ["s.png"],
      },
      {
        item: "b",
        planned: true,
        addressed: false,
        result: "unaddressed",
        cause: "HARNESS_DEFECT",
        detail: "The agent never reported this planned check.",
        evidenceRefs: [],
      },
      {
        item: "c",
        planned: false,
        addressed: true,
        result: "fail",
        cause: "PRODUCT_DEFECT",
        detail: "y",
        evidenceRefs: [],
      },
    ]);
  });
});

describe("turn budget", () => {
  it("scales with the plan and clamps at both ends", () => {
    expect(resolveJudgeTurnBudget(0, undefined)).toBe(20);
    expect(resolveJudgeTurnBudget(3, undefined)).toBe(36);
    expect(resolveJudgeTurnBudget(30, undefined)).toBe(150);
  });

  it("honours an explicit override", () => {
    expect(resolveJudgeTurnBudget(3, "42")).toBe(42);
    expect(resolveJudgeTurnBudget(3, "not-a-number")).toBe(36);
  });
});

describe("isReadOnlyPlan", () => {
  it("is false as soon as one test may interact", () => {
    expect(
      isReadOnlyPlan([
        { liveRunPolicy: "executable-readonly" },
        { liveRunPolicy: "executable-interaction" },
      ]),
    ).toBe(false);
    expect(isReadOnlyPlan([{ liveRunPolicy: "judgment-mock-api" }])).toBe(true);
  });
});

describe("coverage and the evidence manifest agree", () => {
  it("counts a paraphrased title as addressed in both", async () => {
    const { buildCoverage, buildEvidenceManifest } = await import(
      "../judge-verdict.mjs"
    );
    const planned = ["to be: '구독 정보' 섹션이 표시된다"];
    const checks = [
      {
        item: "'구독 정보' 섹션이 표시된다",
        result: "pass",
        detail: 'header reads "구독 정보"',
        cause: "NONE",
        evidenceRefs: [],
      },
    ];

    expect(buildCoverage(planned, checks).addressed).toBe(1);
    const manifest = buildEvidenceManifest({ plannedChecks: planned, checks });
    // Previously the manifest matched by normalized title only, so the same
    // check was "unaddressed" here and a stray unplanned entry as well.
    expect(manifest.items).toHaveLength(1);
    expect(manifest.items[0]).toMatchObject({
      planned: true,
      addressed: true,
      result: "pass",
    });
  });

  it("still lists a check nobody planned", async () => {
    const { buildEvidenceManifest } = await import("../judge-verdict.mjs");
    const manifest = buildEvidenceManifest({
      plannedChecks: ["shows the plan name"],
      checks: [
        { item: "shows the plan name", result: "pass", detail: 'reads "Pro"' },
        { item: "an entirely different thing", result: "fail", detail: "boom" },
      ],
    });

    expect(manifest.items.map(entry => entry.planned)).toEqual([true, false]);
  });
});

describe("account state mismatch", () => {
  it("floors the verdict at manual_review with cause ENVIRONMENT_DEFECT", async () => {
    const { normalizeBrowseDecision } = await import("../judge-verdict.mjs");
    const decision = normalizeBrowseDecision(
      { status: "pass", checks: [passing("shows the plan name")] },
      { ...evidenceIo,
        violations: [
          {
            kind: "account-state-mismatch",
            detail: "the account is INACTIVE, but this page expects ACTIVE",
          },
        ],
      },
    );

    expect(decision.status).toBe("manual_review");
    expect(decision.cause).toBe("ENVIRONMENT_DEFECT");
    expect(decision.summary).toContain("account-state-mismatch");
  });
});
