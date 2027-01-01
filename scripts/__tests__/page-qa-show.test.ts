import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  loadProjectConfig,
  resetProjectConfigForTests,
} from "../hermes-qa-project-config.mjs";
import { buildShowReport, renderShowReport } from "../page-qa-show.mjs";
import { BASIC_ACCOUNT_LINES, BASIC_SITUATION } from "./situation-fixture.mjs";

let root = "";
let qaDir = "";

const JUDGMENT = {
  schemaVersion: 1,
  artifactKind: "judgment",
  runId: "run-1234abcd",
  page: "demo",
  judgedAt: "2026-08-28T02:00:00.000Z",
  targetUrl: "https://staging.acme.test/dashboard",
  planSource: "spec-live.md",
  specHash: "sha256:deadbeef",
  status: "fail",
  cause: "PRODUCT_DEFECT",
  summary: "The health score widget never rendered.",
  recommendedAction: "Roll back the widget deploy.",
  agentMeta: { adapter: "hermes", model: "opus", durationMs: 42_000 },
  checks: [
    {
      item: "shows the plan name",
      result: "pass",
      detail: "Growth is visible in the header",
      confidence: "high",
      cause: "NONE",
      evidenceRefs: [],
    },
    {
      item: "shows an account health score",
      result: "fail",
      detail: "the score area stayed empty after the page settled",
      confidence: "high",
      cause: "PRODUCT_DEFECT",
      evidenceRefs: ["evidence/health.png"],
    },
  ],
  coverage: { planned: 3, addressed: 2, missing: ["opens the plan details panel"] },
  evidence: ["screenshot: health.png"],
  runnerEvidence: {
    tracePath: "/nowhere/trace.zip",
    harPath: null,
    videoPath: null,
    screenshots: [],
    ariaSnapshots: [],
    violations: [],
  },
};

async function useProject() {
  const configPath = join(root, "playwright-spec-for-ai-agent.config.mjs");
  writeFileSync(
    configPath,
    `export default ${JSON.stringify(
      {
        root,
        paths: { specDir: join(root, "specs"), outputDir: qaDir },
        pages: { demo: { baseUrl: "https://staging.acme.test", targetPath: "/dashboard" } },
      },
      null,
      2
    )};\n`
  );
  await loadProjectConfig([`--config=${configPath}`, `--project-root=${root}`]);
}

function writeArtifact(name: string, body: unknown) {
  writeFileSync(join(qaDir, name), `${JSON.stringify(body, null, 2)}\n`);
}

const escapeForRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

beforeEach(async () => {
  resetProjectConfigForTests();
  root = mkdtempSync(join(tmpdir(), "qa-show-"));
  qaDir = join(root, "__QA__");
  mkdirSync(qaDir, { recursive: true });
  await useProject();
});

afterEach(() => {
  resetProjectConfigForTests();
  rmSync(root, { recursive: true, force: true });
});

describe("buildShowReport", () => {
  it("reads verdict, identity, checks, coverage, and review", () => {
    writeArtifact("demo-hermes-judgment.json", JUDGMENT);
    writeArtifact("demo-hermes-judge-review.json", {
      overallReview: "flagged",
      summary: "Evidence is thin for the failing check.",
      criteria: [
        { id: "sufficient-evidence", verdict: "concern", detail: "one screenshot only" },
      ],
    });

    const report = buildShowReport("demo");

    expect(report.judgment?.status).toBe("fail");
    expect(report.judgment?.cause).toBe("PRODUCT_DEFECT");
    expect(report.checks).toHaveLength(2);
    expect(report.coverage?.missing).toEqual(["opens the plan details panel"]);
    expect(report.review?.overallReview).toBe("flagged");
    expect(report.runnerEvidence).toEqual([
      { kind: "tracePath", path: "/nowhere/trace.zip", exists: false },
    ]);
  });

  it("reports a page with no artifacts as not run instead of throwing", () => {
    const report = buildShowReport("demo");

    expect(report.judgment).toBeNull();
    expect(report.review).toBeNull();
    expect(report.checks).toEqual([]);
    expect(() => renderShowReport(report)).not.toThrow();
    expect(renderShowReport(report)).toContain("Verdict: not run");
    expect(renderShowReport(report)).toContain("Review:\n  not run.");
  });

  it("survives an unparseable judgment and an older artifact without the new fields", () => {
    writeFileSync(join(qaDir, "demo-hermes-judgment.json"), "{ not json");
    expect(buildShowReport("demo").judgment).toBeNull();

    writeArtifact("demo-hermes-judgment.json", {
      status: "pass",
      summary: "All good.",
      checks: [{ item: "legacy check", result: "pass", detail: "fine" }],
    });
    const report = buildShowReport("demo");

    expect(report.judgment?.status).toBe("pass");
    expect(report.coverage).toBeNull();
    expect(report.spec.state).toBe("unrecorded");
    expect(renderShowReport(report)).toContain("not recorded by this judgment");
  });

  it("flags a judgment whose spec hash no longer matches the spec on disk", () => {
    writeArtifact("demo-hermes-judgment.json", JUDGMENT);
    writeArtifact("demo-qa-spec.json", { scenarios: [{ scenarioId: "ACTIVE", tests: [] }] });

    const report = buildShowReport("demo");

    expect(report.spec.state).toBe("stale");
    expect(renderShowReport(report)).toContain("STALE");
  });
});

describe("renderShowReport", () => {
  it("prints the verdict, the failing check, and the missing coverage", () => {
    writeArtifact("demo-hermes-judgment.json", JUDGMENT);
    const text = renderShowReport(buildShowReport("demo"));

    expect(text).toContain("Verdict: FAIL (PRODUCT_DEFECT)");
    expect(text).toContain("The health score widget never rendered.");
    expect(text).toContain("run-1234abcd");
    expect(text).toContain("hermes (opus), 42s");
    expect(text).toContain("shows an account health score");
    expect(text).toContain("2/3 planned checks addressed.");
    expect(text).toContain("- opens the plan details panel");
    expect(text).toContain("MISSING tracePath");
  });

  it("prints the account, every test that was left out and why, and what was stopped while it was read", () => {
    writeArtifact("demo-hermes-judgment.json", { ...JUDGMENT, situation: BASIC_SITUATION });
    const report = buildShowReport("demo");
    const text = renderShowReport(report);

    for (const [label, line] of BASIC_ACCOUNT_LINES) expect(text).toMatch(new RegExp(`^ {2}${label}: +${escapeForRegExp(line)}$`, "m"));
    expect(text).toContain("    - shows the contract (enterprise.md) — plan: Basic");
    expect(text).toContain("    - blocked-mutation POST /api/stats");
    expect(report.situation).toMatchObject({ account: "plan: Basic", leftOut: [{ item: "shows the contract" }] });
    expect(JSON.stringify(report)).not.toContain("someone@example.com");
  });

  it("tells how a check was read, where it is from, and that it was a pass before somebody doubted it", () => {
    const doubted = {
      checkId: "chk_b", document: "basic", item: "shows an account health score", result: "manual_review", demotedFrom: "pass",
      detail: "The review doubts this pass.", promise: "The user sees a score.", note: 'The heading says "Health".',
    };
    const notApplicable = { item: "opens the plan details panel", result: "skip", skipReason: "not-applicable", detail: "no such plan" };
    writeArtifact("demo-hermes-judgment.json", { ...JUDGMENT, checks: [doubted, notApplicable] });
    const report = buildShowReport("demo");

    expect(report.checks).toMatchObject([doubted, notApplicable]);
    expect(renderShowReport(report)).toMatch(/^ {2}manual_review \(was pass\) +shows an account health score/m);
  });

  it("tells a pass that stopped before the step that confirms from a full one", () => {
    const unconfirmed = { item: "sends the report", result: "pass", detail: "The button is there.", liveRunPolicy: "judgment-interaction-no-confirm" };
    writeArtifact("demo-hermes-judgment.json", { ...JUDGMENT, checks: [unconfirmed], situation: BASIC_SITUATION });
    const report = buildShowReport("demo");

    expect(report.checks).toMatchObject([unconfirmed]);
    const text = renderShowReport(report);
    expect(text).toMatch(/^ {2}pass \(not confirmed\) +sends the report/m);
    expect(text).toContain("\n  Account:       plan: Basic\n");
    expect(text).toContain("\n  Not confirmed: 1 test passed up to the step that confirms");
  });

  it("names the answers without a second look, and shows no review of an earlier run", () => {
    const review = { overallReview: "approved", summary: "Fine.", criteria: [], unchecked: ["shows the plan name"], reviewedRunId: JUDGMENT.runId };
    writeArtifact("demo-hermes-judgment.json", JUDGMENT);

    writeArtifact("demo-hermes-judge-review.json", review);
    expect(renderShowReport(buildShowReport("demo"))).toContain("  No second look at:\n    - shows the plan name");

    writeArtifact("demo-hermes-judge-review.json", { ...review, reviewedRunId: "run-of-yesterday" });
    expect(renderShowReport(buildShowReport("demo"))).toContain("Review:\n  not run.");
  });

  it("shows a quarantine banner with its reason when the run is marked invalid", () => {
    writeArtifact("demo-hermes-judgment.json", JUDGMENT);
    writeArtifact("demo-qa-run.invalid", {
      reason: "hermes exited 1 before writing a verdict",
      at: "2026-08-28T02:03:04.000Z",
    });

    const text = renderShowReport(buildShowReport("demo"));

    expect(text).toContain("QUARANTINED");
    expect(text).toContain("hermes exited 1 before writing a verdict");
    expect(text).toContain("2026-08-28T02:03:04.000Z");
  });

  it("--failed keeps only the non-pass checks", () => {
    writeArtifact("demo-hermes-judgment.json", JUDGMENT);
    const text = renderShowReport(buildShowReport("demo"), {
      checksOnly: true,
      failed: true,
    });

    expect(text).toContain("shows an account health score");
    expect(text).not.toContain("shows the plan name");
  });

  it("--evidence prints only paths, with an existence marker", () => {
    writeArtifact("demo-hermes-judgment.json", JUDGMENT);
    const text = renderShowReport(buildShowReport("demo"), { evidence: true });

    expect(text).toContain("hermesJudgmentJson");
    expect(text).toContain("MISSING tracePath");
    expect(text).not.toContain("Verdict:");
  });
});
