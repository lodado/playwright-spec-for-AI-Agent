import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LIVE_RUN_POLICIES, resetProjectConfigForTests } from "../hermes-qa-project-config.mjs";
import { buildBrowseChecklist } from "../spec-annotation-reader.mjs";
import { AgentOutputError, EnvironmentError, UsageError } from "../errors.mjs";
import * as uploadPreflight from "../qa-upload-preflight.mjs";

const mocks = vi.hoisted(() => ({
  runAgent: vi.fn(),
  prelogin: vi.fn(),
  launchAuthenticatedBrowser: vi.fn(),
  connectExistingBrowser: vi.fn(),
  hasSessionProfile: vi.fn(() => false),
  resolveSpecForJudge: vi.fn(),
  readSpecDocuments: vi.fn(),
  uploadFixtures: {} as Record<string, string>,
  capabilities: {
    auth: "credentials-in-prompt",
    supportsMaxTurns: true,
    supportsToolsetDisable: false,
    supportsVideo: false,
    blocksEventLoop: true,
  },
}));

vi.mock("../ai-agent-adapter.mjs", () => ({
  prepareAdapter: async () => ({
    name: "test-adapter",
    run: mocks.runAgent,
    capabilities: mocks.capabilities,
    prelogin: mocks.prelogin,
  }),
  runAgent: mocks.runAgent,
  runAgentAsync: mocks.runAgent,
  resolveAdapterName: () => "test-adapter",
}));

vi.mock("../qa-browser-session.mjs", () => ({
  hasSessionProfile: mocks.hasSessionProfile,
  launchAuthenticatedBrowser: mocks.launchAuthenticatedBrowser,
  connectExistingBrowser: mocks.connectExistingBrowser,
  SESSION_PROFILE_DIR: ".private/qa-browser-profile",
}));

// Session seeding reads a real storageState file and drives a browser; the
// auth-mode rows only need to know that a configured state was used.
vi.mock("../qa-session-seed.mjs", async importOriginal => ({
  ...(await importOriginal<typeof import("../qa-session-seed.mjs")>()),
  readStorageState: () => ({ cookies: [], origins: [] }),
  seedAsideSession: () => ({ cookies: 0 }),
  seedProfileSession: async () => ({ cookies: 0 }),
}));

vi.mock("../qa-spec-artifacts.mjs", () => ({
  buildUploadFixturesPayload: () => ({
    projectRoot: "/tmp",
    defaults: mocks.uploadFixtures,
    byCheckId: {},
  }),
}));

vi.mock("../resolve-spec-for-judge.mjs", () => ({
  resolveSpecForJudge: mocks.resolveSpecForJudge,
  readSpecDocuments: mocks.readSpecDocuments,
}));

import { buildBrowseHermesQuery, main } from "../run-hermes-page-judge.mjs";
import { JUDGING_STEPS, LIVE_QUESTION, PLAN_READING, RESULT_RULES } from "../judge-rules.mjs";

const SPEC = {
  scenarios: [
    {
      scenarioId: "ACTIVE",
      label: "Dashboard — ACTIVE",
      sourceFile: "dashboard.spec.ts",
      alwaysRun: false,
      liveSkip: false,
      tests: [
        {
          title: "shows health score",
          checkId: "shows-health-score",
          liveRunPolicy: "executable-readonly",
          stagingMode: "read-only",
          expectations: [],
        },
      ],
    },
  ],
};

const ARGV = ["--page=dashboard", "--target-path=/dashboard"];

function agentPayload(overrides: Record<string, unknown> = {}) {
  return {
    status: "pass",
    cause: "NONE",
    summary: "ok",
    checks: [
      {
        checkId: buildBrowseChecklist(SPEC)[0].checkId,
        item: "shows health score",
        detail: 'score reads "98%"',
        result: "pass",
        confidence: "high",
        cause: "NONE",
        evidenceRefs: [],
      },
    ],
    evidence: [],
    recommendedAction: "",
    source: "hermes-agent",
    ...overrides,
  };
}

let root: string;
let outputDir: string;
let previousCwd: string;
const originalEnv = { ...process.env };
/** The stub below stands for the target; an agent reaches the runner's tools over real HTTP. */
const realFetch = globalThis.fetch;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "judge-wiring-"));
  outputDir = join(root, "__QA__", "dashboard");
  mkdirSync(outputDir, { recursive: true });

  previousCwd = process.cwd();
  process.chdir(root);
  resetProjectConfigForTests();

  process.env.QA_OUTPUT_DIR = outputDir;
  process.env.STAGING_QA_BASE_URL = "https://staging.test.internal";
  process.env.STAGING_QA_EMAIL = "qa@test.internal";
  process.env.STAGING_QA_PASSWORD = "pw";
  process.env.CI = "true";
  delete process.env.QA_RECORD_VIDEO;
  delete process.env.QA_JUDGE_MAX_TURNS;
  delete process.env.GITHUB_STEP_SUMMARY;

  vi.restoreAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async () => ({ status: 200 })));

  mocks.capabilities = {
    auth: "credentials-in-prompt",
    supportsMaxTurns: true,
    supportsToolsetDisable: false,
    supportsVideo: false,
    blocksEventLoop: true,
  };
  mocks.runAgent.mockReset().mockReturnValue(agentPayload());
  mocks.uploadFixtures = {};
  mocks.prelogin.mockReset();
  mocks.launchAuthenticatedBrowser.mockReset();
  mocks.connectExistingBrowser.mockReset();
  mocks.hasSessionProfile.mockReset().mockReturnValue(false);
  mocks.resolveSpecForJudge.mockReset().mockReturnValue({
    path: join(outputDir, "dashboard-qa-spec.json"),
    definition: SPEC,
    specHash: "sha256:abc",
    staleness: { ok: true, expected: null, actual: null },
  });
  mocks.readSpecDocuments.mockReset().mockImplementation((_page, definition) => ({
    source: "dashboard.qa-spec",
    hash: "sha256:doc",
    planFor: (checkIds: string[]) =>
      buildBrowseChecklist(definition)
        .filter(check => checkIds.includes(check.checkId))
        .map(check => `### ${check.scenarioId} — ${check.title}\nThen: ${check.title}\n`)
        .join("\n"),
    documents: documentsOf(definition, () => "always"),
  }));
});

/** One spec document per scenario, named after it. */
function documentsOf(definition: any, readWhen: (scenarioId: string) => string) {
  const checks = buildBrowseChecklist(definition);
  return [...new Set(checks.map(check => check.scenarioId))].map(scenarioId => ({
    name: scenarioId.toLowerCase(),
    readWhen: readWhen(scenarioId),
    tests: checks
      .filter(check => check.scenarioId === scenarioId)
      .map(({ checkId, title }) => ({ checkId, scenarioId, title, context: [], given: `The account is on ${scenarioId}.` })),
  }));
}

afterEach(() => {
  process.chdir(previousCwd);
  resetProjectConfigForTests();
  vi.unstubAllGlobals();
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
});

function readJudgment() {
  return JSON.parse(
    readFileSync(join(outputDir, "dashboard-hermes-judgment.json"), "utf8"),
  );
}

it('stops before any agent call or retries when a fixture is missing', async () => {
  mocks.uploadFixtures = { document: join(root, 'missing.pdf') };
  await expect(main(ARGV)).rejects.toThrow(/Upload fixture/);
  expect(mocks.runAgent).not.toHaveBeenCalled();
  expect(readLedgerKinds().some(event => event.kind === 'judge-retry')).toBe(false);
  expect(existsSync(join(outputDir, 'dashboard-hermes-judgment.json'))).toBe(false);
});

it('quarantines unsupported upload tooling before judging', async () => {
  const file = join(root, 'fixture.txt');
  writeFileSync(file, 'fixture');
  mocks.uploadFixtures = { document: file };
  await expect(main(ARGV)).rejects.toThrow(/cdp-attach/);
  expect(mocks.runAgent).not.toHaveBeenCalled();
  expect(readLedgerKinds().at(-1)).toMatchObject({ status: 'error', cause: 'ENVIRONMENT_DEFECT' });
});

it('does not retry or call the judge when the actual upload probe fails', async () => {
  const file = join(root, 'fixture.txt');
  writeFileSync(file, 'fixture');
  mocks.uploadFixtures = { document: file };
  mocks.capabilities.auth = 'cdp-attach';
  const probe = vi.spyOn(uploadPreflight, 'preflightUploads').mockRejectedValue(new EnvironmentError('Upload preflight failed'));
  await expect(main(ARGV)).rejects.toThrow('Upload preflight failed');
  expect(probe).toHaveBeenCalledOnce();
  expect(mocks.runAgent).not.toHaveBeenCalled();
  expect(readLedgerKinds().some(event => event.kind === 'judge-retry')).toBe(false);
});

function readLedgerKinds() {
  const path = join(outputDir, "dashboard-qa-runs.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map(line => JSON.parse(line));
}

function sessionStub(evidence: Record<string, unknown> = {}) {
  const snapshot = join(outputDir, "captured-aria.yaml");
  writeFileSync(snapshot, "- text: 98%\n");
  const captured = {
    tracePath: null,
    harPath: null,
    videoPath: null,
    screenshots: [],
    ariaSnapshots: [snapshot],
    violations: [],
    ...evidence,
  };
  return {
    cdpUrl: "http://127.0.0.1:9999",
    capture: vi.fn(async () => captured),
    close: vi.fn(async () => captured),
    evidence: captured,
  };
}

describe("judge wiring", () => {
  it("demotes an agent-only pass without runner-owned evidence", async () => {
    await main(ARGV);
    expect(readJudgment()).toMatchObject({
      status: "manual_review",
      cause: "HARNESS_DEFECT",
      runnerEvidence: null,
      checks: [{
        result: "manual_review",
        demotedFrom: "pass",
        evidenceRefs: [],
      }],
    });
  });

  it("dry-run stops before the agent and reports the resolved plan", async () => {
    const code = await main([...ARGV, "--dry-run"]);

    expect(code).toBe(0);
    expect(mocks.runAgent).not.toHaveBeenCalled();
    expect(existsSync(join(outputDir, "dashboard-qa-judge-plan.md"))).toBe(true);
    expect(existsSync(join(outputDir, "dashboard-hermes-query.txt"))).toBe(true);
    expect(existsSync(join(outputDir, "dashboard-qa-run.invalid"))).toBe(false);
    expect(readLedgerKinds()).toEqual([]);

    const printed = vi.mocked(console.log).mock.calls.flat().join("\n");
    expect(printed).toContain("https://staging.test.internal/dashboard");
    expect(printed).toContain("test-adapter");
    expect(printed).toContain("turn budget:   20");
  });

  it("refuses a spec read before the test files changed", async () => {
    mocks.resolveSpecForJudge.mockReturnValue({
      path: join(outputDir, "dashboard-qa-spec.json"),
      definition: SPEC,
      specHash: "sha256:abc",
      staleness: { ok: false, expected: "sha256:old", actual: "sha256:new" },
    });

    await expect(main(ARGV)).rejects.toMatchObject({
      exitCode: 2,
      hint: expect.stringContaining("spec-doc --page=dashboard"),
    });
    expect(mocks.runAgent).not.toHaveBeenCalled();
  });

  it("refuses a document that does not match the tests, before any agent call or request", async () => {
    mocks.readSpecDocuments.mockImplementation(() => {
      throw new UsageError("The spec document does not match the tests");
    });

    await expect(main(ARGV)).rejects.toMatchObject({ exitCode: 2 });
    expect(mocks.runAgent).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("quarantines and exits 3 when the run is an environment defect", async () => {
    mocks.runAgent.mockReturnValue(
      agentPayload({
        status: "fail",
        cause: "ENVIRONMENT_DEFECT",
        checks: [
          {
            item: "shows health score",
            detail: "redirected to /login",
            result: "skip",
            cause: "ENVIRONMENT_DEFECT",
          },
        ],
      }),
    );

    const code = await main(ARGV);

    expect(code).toBe(3);
    expect(existsSync(join(outputDir, "dashboard-qa-run.invalid"))).toBe(true);
    expect(readJudgment().cause).toBe("ENVIRONMENT_DEFECT");
  });

  it("exits 3 without calling the agent when the target is unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
    );

    await expect(main(ARGV)).rejects.toMatchObject({ exitCode: 3 });
    expect(mocks.runAgent).not.toHaveBeenCalled();
    expect(existsSync(join(outputDir, "dashboard-qa-run.invalid"))).toBe(true);
    expect(readLedgerKinds().map(entry => entry.kind)).toEqual([
      "judge-start",
      "judge",
    ]);
  });

  it("refuses a placeholder target URL", async () => {
    process.env.STAGING_QA_BASE_URL = "https://your-staging-url.example.com";

    await expect(main(ARGV)).rejects.toMatchObject({ exitCode: 2 });
    expect(mocks.runAgent).not.toHaveBeenCalled();
  });

  it("stamps run identity, coverage, and the spec hash into the judgment", async () => {
    mocks.capabilities.auth = "cdp-attach";
    mocks.hasSessionProfile.mockReturnValue(true);
    mocks.launchAuthenticatedBrowser.mockResolvedValue(sessionStub());
    const code = await main(ARGV);

    expect(code).toBe(0);
    const judgment = readJudgment();
    expect(judgment).toMatchObject({
      artifactKind: "judgment",
      page: "dashboard",
      status: "pass",
      cause: "NONE",
      targetUrl: "https://staging.test.internal/dashboard",
      targetPath: "/dashboard",
      planSource: "dashboard.qa-spec",
      specDocHash: "sha256:doc",
      coverage: { planned: 1, addressed: 1, missing: [] },
    });
    expect(judgment.runId).toMatch(/^run-/);
    expect(judgment.specHash).toMatch(/^sha256:/);
    expect(Date.parse(judgment.judgedAt)).not.toBeNaN();

    const ledger = readLedgerKinds();
    expect(ledger.map(entry => entry.kind)).toEqual(["judge-start", "judge"]);
    expect(ledger[0]).toMatchObject({ adapter: "test-adapter", page: "dashboard" });
    expect(ledger[1]).toMatchObject({ status: "pass", cause: "NONE" });
    expect(ledger[0].runId).toBe(judgment.runId);

    const manifest = JSON.parse(
      readFileSync(join(outputDir, "dashboard-qa-evidence-manifest.json"), "utf8"),
    );
    expect(manifest.items).toEqual([
      expect.objectContaining({ item: "shows health score", addressed: true }),
    ]);
  });

  it("writes an unaddressed marker and demotes when a planned check is missing", async () => {
    mocks.runAgent.mockReturnValue(
      agentPayload({ checks: [], summary: "nothing to see" }),
    );

    const code = await main(ARGV);

    expect(code).toBe(0);
    const judgment = readJudgment();
    expect(judgment.status).toBe("manual_review");
    expect(judgment.coverage.missing).toEqual(["shows health score"]);

    const manifest = JSON.parse(
      readFileSync(join(outputDir, "dashboard-qa-evidence-manifest.json"), "utf8"),
    );
    expect(manifest.items[0]).toMatchObject({
      addressed: false,
      result: "unaddressed",
    });
  });

  it("appends the judgment to GITHUB_STEP_SUMMARY and calls the onJudgment hook", async () => {
    mocks.capabilities.auth = "cdp-attach";
    mocks.hasSessionProfile.mockReturnValue(true);
    mocks.launchAuthenticatedBrowser.mockResolvedValue(sessionStub());
    const summaryPath = join(root, "step-summary.md");
    const hookMarker = join(root, "hook.json");
    process.env.GITHUB_STEP_SUMMARY = summaryPath;
    writeFileSync(
      join(root, "playwright-spec-for-ai-agent.config.mjs"),
      [
        `import { writeFileSync } from "node:fs";`,
        `export default {`,
        `  hooks: {`,
        `    onJudgment: ({ page, judgment }) =>`,
        `      writeFileSync(${JSON.stringify(hookMarker)}, JSON.stringify({ page, status: judgment.status })),`,
        `  },`,
        `};`,
      ].join("\n"),
    );
    resetProjectConfigForTests();

    expect(await main(ARGV)).toBe(0);
    const summary = readFileSync(summaryPath, "utf8");
    expect(summary).toContain("dashboard QA — PASS");
    expect(summary).toContain("shows health score");
    expect(JSON.parse(readFileSync(hookMarker, "utf8"))).toEqual({
      page: "dashboard",
      status: "pass",
    });
  });

  it("exits 1 on a fail verdict", async () => {
    mocks.runAgent.mockReturnValue(
      agentPayload({
        status: "fail",
        cause: "PRODUCT_DEFECT",
        checks: [
          {
            item: "shows health score",
            detail: "the score card is missing",
            result: "fail",
            cause: "PRODUCT_DEFECT",
          },
        ],
      }),
    );

    expect(await main(ARGV)).toBe(1);
  });

  it("makes manual_review exit non-zero only with --fail-on=manual_review", async () => {
    mocks.runAgent.mockReturnValue(
      agentPayload({ status: "manual_review", cause: "SPEC_GAP" }),
    );

    expect(await main(ARGV)).toBe(0);
    expect(await main([...ARGV, "--fail-on=manual_review"])).toBe(1);
    expect(await main([...ARGV, "--fail-on=never"])).toBe(0);
  });

  it("rejects an unknown --fail-on value", async () => {
    await expect(main([...ARGV, "--fail-on=maybe"])).rejects.toMatchObject({
      exitCode: 2,
    });
  });

  it("scales the turn budget and skips it for adapters that ignore it", async () => {
    await main(ARGV);
    expect(mocks.runAgent).toHaveBeenLastCalledWith(
      expect.any(String),
      20,
      expect.objectContaining({ mode: "browse" }),
    );

    mocks.capabilities.supportsMaxTurns = false;
    await main(ARGV);
    expect(mocks.runAgent).toHaveBeenLastCalledWith(
      expect.any(String),
      null,
      expect.any(Object),
    );
  });

  it("calls prelogin for a self-prelogin adapter and never launches a session", async () => {
    mocks.capabilities.auth = "self-prelogin";

    await main(ARGV);

    expect(mocks.prelogin).toHaveBeenCalledWith({
      loginUrl: "https://staging.test.internal/login",
      email: "qa@test.internal",
      password: "pw",
    });
    expect(mocks.launchAuthenticatedBrowser).not.toHaveBeenCalled();
  });

  it("launches the runner-owned session for a cdp-attach adapter with a saved profile", async () => {
    mocks.capabilities.auth = "cdp-attach";
    mocks.hasSessionProfile.mockReturnValue(true);
    const session = sessionStub({
      tracePath: join(outputDir, "evidence", "t.zip"),
      screenshots: [join(outputDir, "evidence", "s.png")],
    });
    mocks.launchAuthenticatedBrowser.mockResolvedValue(session);
    mocks.runAgent.mockImplementation(() => {
      expect(process.env.BROWSER_CDP_URL).toBe("http://127.0.0.1:9999");
      return agentPayload();
    });

    await main(ARGV);

    const options = mocks.launchAuthenticatedBrowser.mock.calls[0][0];
    expect(options.evidenceDir).toBe(join(outputDir, "evidence"));
    expect(options.label).toMatch(/^dashboard-run-/);
    // A blocking adapter must not enable live interception: no route handler
    // can run while spawnSync holds the event loop.
    expect(options.allowedOrigins).toEqual([]);
    expect(options.blockMutations).toBe(false);
    expect(session.close).toHaveBeenCalled();
    expect(process.env.BROWSER_CDP_URL).toBeUndefined();
    expect(readJudgment().runnerEvidence.tracePath).toBe(
      join(outputDir, "evidence", "t.zip"),
    );
  });

  it("registers runner-owned intermediate captures before the final page changes", async () => {
    mocks.capabilities.auth = "cdp-attach";
    mocks.hasSessionProfile.mockReturnValue(true);
    const session = sessionStub();
    const checkpoint = join(outputDir, "checkpoint.yaml");
    writeFileSync(checkpoint, '- dialog "Upload documents"\n');
    session.capture.mockImplementation(async () => {
      session.evidence.ariaSnapshots.push(checkpoint);
      return { ...session.evidence, ariaSnapshots: [checkpoint] };
    });
    mocks.launchAuthenticatedBrowser.mockResolvedValue(session);
    mocks.runAgent.mockImplementation(async (_query, _turns, options) => {
      const first = await options.captureEvidence();
      await options.captureEvidence();
      return agentPayload({ checks: [{
        ...agentPayload().checks[0],
        detail: 'Observed "Upload documents" before closing the dialog.',
        evidenceRefs: first.ariaSnapshots,
      }] });
    });
    expect(await main(ARGV)).toBe(0);
    const judgment = readJudgment();
    expect(judgment.status).toBe("pass");
    expect(judgment.checks[0].evidenceRefs).toContain(checkpoint);
    expect(judgment.runnerEvidence.ariaSnapshots).toContain(checkpoint);
    expect(session.capture.mock.calls.map(call => call[0])).toEqual([
      `dashboard-${judgment.runId}-checkpoint-1`,
      `dashboard-${judgment.runId}-checkpoint-2`,
    ]);
    expect(session.close).toHaveBeenCalledOnce();
  });

  it("keeps the runner session open until async agent output resolves", async () => {
    mocks.capabilities.auth = "cdp-attach";
    mocks.hasSessionProfile.mockReturnValue(true);
    const session = sessionStub();
    mocks.launchAuthenticatedBrowser.mockResolvedValue(session);
    mocks.runAgent.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return agentPayload();
    });
    const pending = main(ARGV);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(session.close).not.toHaveBeenCalled();
    await pending;
    expect(session.close).toHaveBeenCalled();
    expect(readJudgment().checks.length).toBeGreaterThan(0);
  });

  it("enables live interception only for a non-blocking adapter", async () => {
    mocks.capabilities.auth = "cdp-attach";
    mocks.capabilities.blocksEventLoop = false;
    mocks.hasSessionProfile.mockReturnValue(true);
    mocks.launchAuthenticatedBrowser.mockResolvedValue(sessionStub());

    await main(ARGV);

    const options = mocks.launchAuthenticatedBrowser.mock.calls[0][0];
    expect(options.allowedOrigins).toEqual(["https://staging.test.internal"]);
    expect(options.blockMutations).toBe(true);
  });

  it("retries an environment failure twice, then quarantines with the last real error", async () => {
    mocks.runAgent.mockImplementation(() => {
      throw new EnvironmentError(`login flap ${mocks.runAgent.mock.calls.length}`);
    });

    await expect(main(ARGV)).rejects.toMatchObject({
      exitCode: 3,
      message: "login flap 3",
    });
    expect(mocks.runAgent).toHaveBeenCalledTimes(3);

    const ledger = readLedgerKinds();
    expect(ledger.filter(entry => entry.kind === "judge-retry")).toHaveLength(2);
    expect(ledger.at(-1)).toMatchObject({
      kind: "judge",
      status: "error",
      cause: "ENVIRONMENT_DEFECT",
    });
    expect(existsSync(join(outputDir, "dashboard-qa-run.invalid"))).toBe(true);
  });

  it("retries unusable agent output once and never re-judges a completed run", async () => {
    mocks.runAgent
      .mockImplementationOnce(() => {
        throw new AgentOutputError("no JSON");
      })
      .mockImplementation(() => agentPayload());

    expect(await main(ARGV)).toBe(0);
    expect(mocks.runAgent).toHaveBeenCalledTimes(2);
    expect(
      readLedgerKinds().filter(entry => entry.kind === "judge-retry"),
    ).toHaveLength(1);
  });

  it("demotes the verdict from a mutation found in the recorded HAR", async () => {
    mocks.capabilities.auth = "cdp-attach";
    mocks.hasSessionProfile.mockReturnValue(true);
    const harPath = join(outputDir, "session.har");
    writeFileSync(
      harPath,
      JSON.stringify({
        log: {
          entries: [
            {
              request: {
                method: "POST",
                url: "https://staging.test.internal/api/track",
              },
            },
          ],
        },
      }),
    );
    mocks.launchAuthenticatedBrowser.mockResolvedValue(sessionStub({ harPath }));

    const code = await main(ARGV);

    expect(code).toBe(0);
    const judgment = readJudgment();
    expect(judgment.status).toBe("manual_review");
    expect(judgment.summary).toContain("unexpected-mutation");
  });
});

describe("buildBrowseHermesQuery", () => {
  it("says what each policy of a live test allows, and nothing about the policies that never reach a judge", () => {
    const query = buildBrowseHermesQuery({
      judgeDocument: "## Plan\n\n### 1. test",
      stagingLogin: {
        loginUrl: "https://example.com/login",
        email: "qa@example.com",
        password: "pw",
        targetUrl: "https://example.com/dashboard",
      },
    });
    const allowed = query.split("## What you may do\n")[1].split("\n## ")[0];

    for (const policy of LIVE_RUN_POLICIES) {
      expect(allowed.includes(`\`${policy}\``), policy).toBe(!policy.startsWith("blocked-"));
    }
    expect(query).toContain("Only executable-interaction checks with a declared upload fixture may call qa_upload_fixture");
    expect(query).toContain("judgment-interaction-no-confirm does not authorize file attachment");
    expect(query).toContain("A displayed zero credit balance is not proof");
    expect(query).toContain("respect the waiting time the plan states");
  });

  it("asks whether the promise of the title holds, by the rules the review and the benchmark go by too", () => {
    const query = buildBrowseHermesQuery({
      judgeDocument: "## Plan",
      stagingLogin: { authRequired: false, targetUrl: "https://example.com/pricing" },
    });

    for (const line of [LIVE_QUESTION, PLAN_READING, ...JUDGING_STEPS, ...RESULT_RULES]) expect(query).toContain(line);
  });

  it("asks for the promise and what it saw before the result, plus confidence, cause and evidenceRefs", () => {
    const query = buildBrowseHermesQuery({
      judgeDocument: "## Plan",
      stagingLogin: {
        authRequired: false,
        loginUrl: "https://example.com/login",
        email: "",
        password: "",
        targetUrl: "https://example.com/pricing",
      },
    });

    const shape = query.slice(query.indexOf('{ "status"'));
    const order = ["promise", "detail", "result", "note"].map(field => shape.indexOf(`"${field}"`));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // The people who wrote the titles read the report.
    expect(query).toContain("Write your texts in the language of the test's title");
    expect(query).toContain('"confidence": "high"|"medium"|"low"');
    expect(query).toContain('"evidenceRefs"');
    expect(query).toContain("## Cause classification");
    expect(query).toContain("`ENVIRONMENT_DEFECT`");
    expect(query).toContain("is downgraded to `manual_review` automatically");
  });

  it("instructs Hermes to skip login when auth is disabled", () => {
    const query = buildBrowseHermesQuery({
      judgeDocument: "## Plan\n\n### 1. public page",
      stagingLogin: {
        authRequired: false,
        loginUrl: "https://example.com/login",
        email: "",
        password: "",
        targetUrl: "https://example.com/pricing",
      },
    });

    expect(query).toContain("Open the target page directly without logging in");
    expect(query).toContain("Login required: false");
    expect(query).not.toContain("Password:");
  });

  it("keeps credentials out of the prompt in preauthenticated mode", () => {
    const query = buildBrowseHermesQuery({
      judgeDocument: "## Plan\n\n### 1. test",
      stagingLogin: {
        loginUrl: "https://example.com/login",
        email: "qa@example.com",
        password: "super-secret-pw",
        targetUrl: "https://example.com/dashboard",
      },
      preauthenticated: true,
    });

    expect(query).not.toContain("super-secret-pw");
    expect(query).not.toContain("qa@example.com");
    expect(query).not.toContain("Password:");
    expect(query).toContain("already authenticated");
    expect(query).toContain("never enter credentials");
    // One result for one screen: a login form is `blocked`, as the rules above it say.
    expect(query).toContain("A page that asks for a login is a `skip` with `\"skipReason\": \"blocked\"`.");
    expect(query).toContain("Target URL: https://example.com/dashboard");
  });

  it("still embeds credentials in the legacy prompt flow", () => {
    const query = buildBrowseHermesQuery({
      judgeDocument: "## Plan\n\n### 1. test",
      stagingLogin: {
        loginUrl: "https://example.com/login",
        email: "qa@example.com",
        password: "pw",
        targetUrl: "https://example.com/dashboard",
      },
    });

    expect(query).toContain("Password: pw");
    expect(query).toContain("Login URL: https://example.com/login");
  });

  it("asks about one test only, and for the reason of a skip", () => {
    const query = buildBrowseHermesQuery({
      judgeDocument: "plan",
      stagingLogin: { authRequired: false, targetUrl: "https://x.test/" },
    });

    expect(query).toContain("This session covers only the test in the plan below.");
    expect(query).toContain('"skipReason": "not-applicable"|"blocked"');
    expect(query).not.toContain("Pick **one** scenario");
    // The judge is not shown the Playwright source, so nothing may send it there.
    expect(query).not.toContain("Playwright source");
  });

  it("tells the judge to wait for the page to settle before failing", () => {
    const query = buildBrowseHermesQuery({
      judgeDocument: "## Plan",
      stagingLogin: {
        authRequired: false,
        loginUrl: "https://example.com/login",
        email: "",
        password: "",
        targetUrl: "https://example.com/pricing",
      },
    });

    expect(query).toContain("wait until the page settles");
    expect(query).toContain("re-observe once settled before marking `fail`");
  });
});

describe("judge prompt", () => {
  const query = buildBrowseHermesQuery({
    judgeDocument: "### ACTIVE — a check",
    stagingLogin: { targetUrl: "https://staging.acmecorp.com/dashboard" },
    preauthenticated: true,
  });
  const ruleFor = (result: string) => query.split("\n").find(line => line.startsWith(`- ${result}`));

  it("to be: a test whose precondition is not there does not apply, and blames nobody", () => {
    expect(ruleFor('`skip` with `"skipReason": "not-applicable"`')).toContain("(`context`) say about the account or its data belongs to the Given");
    expect(ruleFor("`NONE`")).toContain("a test that is not applicable");
    expect(query).toContain("Never report `fail` for an action you did not perform");
  });

  it("to be: a control that is gone is a defect, never a reason to leave its test out", () => {
    expect(ruleFor('`skip` with `"skipReason": "not-applicable"`')).toContain("A control that is missing although the Given holds is a `fail`");
  });

  it("to be: a thing that is gone says nothing about the Given, and a person decides when nothing else does", () => {
    expect(ruleFor('`skip` with `"skipReason": "not-applicable"`')).toContain("That the thing the test is about is missing, or that a default stands in its place, shows nothing about the Given");
    expect(ruleFor("`manual_review`")).toContain("nothing on the page shows whether the Given holds");
  });
});

// Oracle refactor-entry-flows O1/O21/O24: where staging credentials may appear
// (docs/how-to/authentication.md). The expected decision below is the card's
// O1 rule, not a copy of the production branches.
describe("a page with several tests", () => {
  const TITLES = ["shows health score", "shows the plan badge", "lists the invoices"];
  const PAGE_SPEC = {
    scenarios: [{
      ...SPEC.scenarios[0],
      tests: TITLES.map(title => ({ ...SPEC.scenarios[0].tests[0], title, checkId: title.replaceAll(" ", "-") })),
    }],
  };
  const CHECKS = buildBrowseChecklist(PAGE_SPEC);

  /** What a session whose prompt carries exactly one of the page's blocks answers. */
  function answerFor(query: string, overrides: Record<string, unknown> = {}) {
    const [check, ...others] = CHECKS.filter(({ title }) => query.includes(`### ACTIVE — ${title}`));
    if (!check || others.length) throw new Error(`expected one block in the prompt, found ${others.length + 1}`);
    return agentPayload({ checks: [{ ...agentPayload().checks[0], checkId: check.checkId, item: check.title, ...overrides }] });
  }

  function judgedTitles() {
    return mocks.runAgent.mock.calls.map(([query]) => TITLES.find(title => query.includes(`### ACTIVE — ${title}`)));
  }

  beforeEach(() => {
    mocks.resolveSpecForJudge.mockReturnValue({
      path: join(outputDir, "dashboard-qa-spec.json"),
      definition: PAGE_SPEC,
      specHash: "sha256:abc",
      staleness: { ok: true, expected: null, actual: null },
    });
    mocks.runAgent.mockImplementation((query: string) => answerFor(query));
  });

  function useRunnerBrowsers() {
    mocks.capabilities.auth = "cdp-attach";
    mocks.hasSessionProfile.mockReturnValue(true);
    const events: string[] = [];
    mocks.launchAuthenticatedBrowser.mockImplementation(async ({ label }) => {
      events.push(`open ${label.replace(/^.*-(check\d+)$/, "$1")}`);
      const session = sessionStub();
      session.close.mockImplementation(async () => {
        events.push("close");
        return session.evidence;
      });
      return session;
    });
    return events;
  }

  it("asks a new agent session about each test, one after another, and judges the page once", async () => {
    const events = useRunnerBrowsers();

    expect(await main(ARGV)).toBe(0);

    expect(judgedTitles()).toEqual(TITLES);
    // One profile cannot be open in two browsers: each closes before the next opens.
    expect(events).toEqual(["open check1", "close", "open check2", "close", "open check3", "close"]);
    expect(readJudgment()).toMatchObject({
      status: "pass",
      specDocHash: "sha256:doc",
      coverage: { planned: 3, addressed: 3, missing: [] },
      checks: TITLES.map(item => ({ item, result: "pass" })),
    });
    expect(readLedgerKinds().filter(entry => entry.kind === "judge")).toHaveLength(1);
  });

  it("asks again only about the test whose session broke, and names it in the ledger", async () => {
    let broken = true;
    mocks.runAgent.mockImplementation((query: string) => {
      if (broken && query.includes(TITLES[1])) {
        broken = false;
        throw new AgentOutputError("no JSON");
      }
      return answerFor(query);
    });

    expect(await main(ARGV)).toBe(0);

    expect(judgedTitles()).toEqual([TITLES[0], TITLES[1], TITLES[1], TITLES[2]]);
    expect(readLedgerKinds().filter(entry => entry.kind === "judge-retry")).toEqual([
      expect.objectContaining({ check: TITLES[1], attempt: 1 }),
    ]);
  });

  it("gives no verdict when one test's session stays broken, and asks about no later test", async () => {
    mocks.runAgent.mockImplementation((query: string) => {
      if (query.includes(TITLES[1])) throw new AgentOutputError("no JSON");
      return answerFor(query);
    });

    await expect(main(ARGV)).rejects.toMatchObject({ exitCode: 4 });

    expect(judgedTitles()).toEqual([TITLES[0], TITLES[1], TITLES[1]]);
    expect(existsSync(join(outputDir, "dashboard-hermes-judgment.json"))).toBe(false);
    expect(readLedgerKinds().at(-1)).toMatchObject({ kind: "judge", status: "error" });
  });

  it("fails the page when a single test fails", async () => {
    useRunnerBrowsers();
    mocks.runAgent.mockImplementation((query: string) =>
      query.includes(TITLES[2])
        ? { ...answerFor(query, { result: "fail", cause: "PRODUCT_DEFECT", detail: "the list is empty" }), status: "fail", cause: "PRODUCT_DEFECT" }
        : answerFor(query));

    expect(await main(ARGV)).toBe(1);

    expect(readJudgment()).toMatchObject({ status: "fail", cause: "PRODUCT_DEFECT" });
    expect(readJudgment().checks.map((check: { result: string }) => check.result)).toEqual(["pass", "pass", "fail"]);
  });

  it("signs in the adapter's own browser once, and again only after a broken session", async () => {
    mocks.capabilities.auth = "self-prelogin";
    await main(ARGV);
    expect(mocks.prelogin).toHaveBeenCalledTimes(1);

    mocks.prelogin.mockClear();
    let broken = true;
    mocks.runAgent.mockImplementation((query: string) => {
      if (broken && query.includes(TITLES[2])) {
        broken = false;
        throw new EnvironmentError("the browser went away");
      }
      return answerFor(query);
    });
    await main(ARGV);
    expect(mocks.prelogin).toHaveBeenCalledTimes(2);
  });

  it("keeps each session's prompt in its own file, and none from an earlier run", async () => {
    const queryFiles = () => readdirSync(outputDir).filter(name => name.includes("-hermes-query")).sort();
    writeFileSync(join(outputDir, "dashboard-hermes-query-check9.txt"), "an earlier run");
    writeFileSync(join(outputDir, "dashboard-hermes-raw-output-check1.txt"), "the last real answer");

    expect(await main([...ARGV, "--dry-run"])).toBe(0);

    expect(mocks.runAgent).not.toHaveBeenCalled();
    // A dry run gets no answers, so it has none to put in their place.
    expect(readFileSync(join(outputDir, "dashboard-hermes-raw-output-check1.txt"), "utf8")).toBe("the last real answer");
    expect(queryFiles()).toEqual([1, 2, 3].map(n => `dashboard-hermes-query-check${n}.txt`));
    expect(readFileSync(join(outputDir, "dashboard-hermes-query-check2.txt"), "utf8")).toContain(`### ACTIVE — ${TITLES[1]}`);
  });
});

describe("a run that somebody stops while the runner's browser is open", () => {
  let session: ReturnType<typeof sessionStub>;

  beforeEach(() => {
    Object.assign(mocks.capabilities, { auth: "cdp-attach", blocksEventLoop: false });
    mocks.hasSessionProfile.mockReturnValue(true);
    session = sessionStub();
    mocks.launchAuthenticatedBrowser.mockImplementation(async () => session);
  });

  it("ends without a retry, although the agent only sees that its browser is gone", async () => {
    mocks.runAgent.mockImplementation(() => {
      process.emit("SIGTERM", "SIGTERM");
      throw new EnvironmentError("browser closed");
    });

    await expect(main(ARGV)).rejects.toMatchObject({ exitCode: 143 });

    expect(mocks.runAgent).toHaveBeenCalledTimes(1);
    expect(session.close).toHaveBeenCalledTimes(1);
  });

  it("reports the stop, not the error of the browser that was being opened", async () => {
    mocks.launchAuthenticatedBrowser.mockImplementation(async () => {
      process.emit("SIGTERM", "SIGTERM");
      throw new Error("addCookies: browser has been closed");
    });

    await expect(main(ARGV)).rejects.toMatchObject({ exitCode: 143 });

    expect(mocks.launchAuthenticatedBrowser).toHaveBeenCalledTimes(1);
    expect(mocks.runAgent).not.toHaveBeenCalled();
  });

  it("starts no agent when the signal came before the agent did", async () => {
    mocks.launchAuthenticatedBrowser.mockImplementation(async () => {
      process.emit("SIGTERM", "SIGTERM");
      return session;
    });

    await expect(main(ARGV)).rejects.toMatchObject({ exitCode: 143 });

    expect(mocks.runAgent).not.toHaveBeenCalled();
    expect(session.close).toHaveBeenCalledTimes(1);
  });

  it("leaves the signals to Node when the adapter freezes the process, and when the run is over", async () => {
    const listening = () => process.listenerCount("SIGTERM");
    const before = listening();
    const during: number[] = [];
    mocks.runAgent.mockImplementation(() => {
      during.push(listening() - before);
      return agentPayload();
    });

    await main(ARGV);
    mocks.capabilities.blocksEventLoop = true;
    await main(ARGV);

    expect(during).toEqual([1, 0]);
    expect(listening()).toBe(before);
  });
});

describe("a page whose tests depend on the account", () => {
  const PLANS = ["BASIC", "TRIAL"];
  const PLAN_SPEC = {
    scenarios: PLANS.map(scenarioId => ({
      ...SPEC.scenarios[0],
      scenarioId,
      label: `Dashboard — ${scenarioId}`,
      tests: [{ ...SPEC.scenarios[0].tests[0], title: `shows the ${scenarioId} badge`, checkId: scenarioId }],
    })),
  };
  const CHECKS = buildBrowseChecklist(PLAN_SPEC);
  const TRIAL_ACCOUNT = { name: "plan", value: "Trial", quotes: ["Trial plan"] };
  /** What an agent answers on a Trial account when every document is in its prompt. */
  const SURVEY = {
    page: "ok",
    facts: [TRIAL_ACCOUNT],
    tests: [{ id: "T1", applies: "no", fact: "plan" }, { id: "T2", applies: "yes" }],
  };
  type Options = { requiredKeys: string[]; browserTools?: { url: string; token: string } };
  // Only `page` is required: an agent that could not read it has no facts to give.
  const isSurvey = (options: Options) => options.requiredKeys.join() === "page";

  let events: string[];
  let violations: Array<{ kind: string; detail: string }>;
  let plan: string;

  beforeEach(() => {
    events = [];
    violations = [];
    plan = "Trial";
    mocks.capabilities.auth = "cdp-attach";
    mocks.hasSessionProfile.mockReturnValue(true);
    mocks.resolveSpecForJudge.mockReturnValue({
      path: join(outputDir, "dashboard-qa-spec.json"),
      definition: PLAN_SPEC,
      specHash: "sha256:abc",
      staleness: { ok: true, expected: null, actual: null },
    });
    useDocuments(scenarioId => `The account is on ${scenarioId}.`);
    mocks.launchAuthenticatedBrowser.mockImplementation(async () => {
      events.push("open");
      const screen = join(outputDir, "screen.yaml");
      writeFileSync(screen, `- text: ${plan} plan\n- text: 98%\n`);
      const session = sessionStub({ ariaSnapshots: [screen], violations: violations.splice(0) });
      session.close.mockImplementation(async () => {
        events.push("close");
        return session.evidence;
      });
      return session;
    });
  });

  function useDocuments(readWhen: (scenarioId: string) => string) {
    const read = mocks.readSpecDocuments.getMockImplementation()!;
    mocks.readSpecDocuments.mockImplementation((page, definition) => ({
      ...read(page, definition), documents: documentsOf(definition, readWhen),
    }));
  }

  /** Every judged test passes; the survey answers what the test says. */
  function agent(survey: (query: string, options: Options) => unknown) {
    mocks.runAgent.mockImplementation((query: string, _turns: number, options: Options) => {
      events.push(isSurvey(options) ? "survey" : "judge");
      if (isSurvey(options)) return survey(query, options);
      const { checkId, title } = CHECKS.find(check => query.includes(`### ${check.scenarioId} — ${check.title}`))!;
      return agentPayload({ checks: [{ ...agentPayload().checks[0], checkId, item: title }] });
    });
  }
  const judged = () => readJudgment().checks.map((check: { item: string }) => check.item);
  const BOTH = ["shows the BASIC badge", "shows the TRIAL badge"];

  it("finds out about the account in the signed-in runner browser, and then judges only the tests for it", async () => {
    agent(() => SURVEY);

    expect(await main(ARGV)).toBe(0);

    expect(events).toEqual(["open", "survey", "close", "open", "judge", "close"]);
    expect(readJudgment()).toMatchObject({
      status: "pass",
      coverage: { planned: 1 },
      situation: {
        source: "survey",
        facts: [{ ...TRIAL_ACCOUNT, captures: [join(outputDir, "screen.yaml")] }],
        leftOut: [{ item: "shows the BASIC badge", document: "basic", because: { name: "plan", value: "Trial" } }],
      },
    });
    expect(readLedgerKinds().map(({ kind }) => kind)).toEqual(["judge-start", "judge-situation", "judge"]);
  });

  it("tells the judge of each test what it found out", async () => {
    agent(() => SURVEY);

    await main(ARGV);

    expect(mocks.runAgent.mock.calls.at(-1)![0]).toContain('[{"name":"plan","value":"Trial"}]');
  });

  it("judges a test the survey would leave out for a reason no capture shows, and passes that reason on to nobody", async () => {
    agent(() => ({ ...SURVEY, facts: [{ ...TRIAL_ACCOUNT, quotes: ["Trial plan", "Trial ends in May"] }] }));

    await main(ARGV);

    expect(judged()).toEqual(BOTH);
    expect(mocks.runAgent.mock.calls.at(-1)![0]).not.toContain('"Trial"');
  });

  it("judges nothing when the tests or their documents changed while the account was read", async () => {
    agent(() => {
      const read = mocks.readSpecDocuments.getMockImplementation()!;
      mocks.readSpecDocuments.mockImplementation((page, definition) => ({ ...read(page, definition), hash: "sha256:saved-meanwhile" }));
      return SURVEY;
    });

    await expect(main(ARGV)).rejects.toMatchObject({ exitCode: 2, message: expect.stringContaining("changed while") });

    expect(events).toEqual(["open", "survey", "close"]);
  });

  describe("with an agent that opens the documents itself", () => {
    beforeEach(() => Object.assign(mocks.capabilities, { browserTools: true, blocksEventLoop: false }));

    const open = async ({ browserTools }: Options, document: string) => {
      const response = await realFetch(browserTools!.url, {
        method: "POST",
        headers: { Authorization: `Bearer ${browserTools!.token}` },
        body: JSON.stringify({ action: "read", document }),
      });
      return (await response.json()).text;
    };
    const answer = (documents: object[]) => ({ ...SURVEY, documents, tests: [{ id: "T2", applies: "yes" }] });

    it("hands out the documents it asks for, and leaves out the ones the account has no use for", async () => {
      let opened = "";
      agent(async (query, options) => {
        expect(query).not.toContain(BOTH[1]);
        opened = await open(options, "trial");
        return answer([{ name: "trial", opened: true }, { name: "basic", opened: false, fact: "plan" }]);
      });

      await main(ARGV);

      expect(opened).toContain(BOTH[1]);
      expect(judged()).toEqual([BOTH[1]]);
    });

    it("judges the tests of a document it only says it opened", async () => {
      agent(async (_query, options) => {
        await open(options, "trial");
        return answer([{ name: "trial", opened: true }, { name: "basic", opened: true, fact: "plan" }]);
      });

      await main(ARGV);

      expect(judged()).toEqual(BOTH);
    });
  });

  it("ends without a verdict when the page cannot be read, after trying it in new browsers", async () => {
    agent(() => ({ page: "blocked", saw: "a login form for kim@example.com" }));

    await expect(main(ARGV)).rejects.toMatchObject({ exitCode: 3, message: expect.stringContaining("a login form for [email address]") });

    expect(events.filter(event => event === "survey")).toHaveLength(3);
    expect(events).not.toContain("judge");
    expect(existsSync(join(outputDir, "dashboard-hermes-judgment.json"))).toBe(false);
    expect(existsSync(join(outputDir, "dashboard-qa-run.invalid"))).toBe(true);
    expect(readLedgerKinds().filter(({ kind }) => kind === "judge-retry").map(({ stage }) => stage)).toEqual(["survey", "survey"]);
  });

  it("ends without a verdict when the survey stays broken, and judges no test on a guess", async () => {
    agent(() => { throw new AgentOutputError("no JSON"); });

    await expect(main(ARGV)).rejects.toMatchObject({ exitCode: 4 });

    expect(events).not.toContain("judge");
    expect(existsSync(join(outputDir, "dashboard-hermes-judgment.json"))).toBe(false);
  });

  it("starts no survey on a target that is down", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ status: 503 })));

    await expect(main(ARGV)).rejects.toMatchObject({ exitCode: 3 });

    expect(events).toEqual([]);
  });

  describe("with a survey that reaches for more than it may", () => {
    /** The account page is where a plan is cancelled, so the tests' own permission to write does not reach there. */
    const useTestsThatMayWrite = () => {
      const scenarios = PLAN_SPEC.scenarios.map(scenario => ({
        ...scenario, tests: scenario.tests.map(test => ({ ...test, liveRunPolicy: "executable-interaction" })),
      }));
      mocks.resolveSpecForJudge.mockReturnValue({ ...mocks.resolveSpecForJudge(), definition: { scenarios } });
    };
    /** Breaks once and then answers, so what the first try did must not be lost with it. */
    const breakOnce = () => {
      let isBroken = true;
      agent(() => {
        if (!isBroken) return SURVEY;
        isBroken = false;
        throw new AgentOutputError("no JSON");
      });
    };

    it("stops every write while it reads the account, also when the tests may write", async () => {
      mocks.capabilities.blocksEventLoop = false;
      useTestsThatMayWrite();
      agent(() => SURVEY);

      await main(ARGV);

      expect(mocks.launchAuthenticatedBrowser.mock.calls.map(([options]) => options.blockMutations)).toEqual([true, false]);
    });

    it("finds a write that nothing could stop in the recording", async () => {
      useTestsThatMayWrite();
      const harPath = join(outputDir, "session.har");
      writeFileSync(harPath, JSON.stringify({ log: { entries: [{ request: { method: "POST", url: "https://staging.test.internal/api/cancel" } }] } }));
      const launch = mocks.launchAuthenticatedBrowser.getMockImplementation()!;
      mocks.launchAuthenticatedBrowser.mockImplementationOnce(async () => {
        const session = await launch();
        Object.assign(session.evidence, { harPath });
        return session;
      });
      agent(() => SURVEY);

      await main(ARGV);

      expect(readJudgment()).toMatchObject({ status: "manual_review", summary: expect.stringContaining("unexpected-mutation: POST /api/cancel") });
    });

    it("puts on record what it stopped, and holds it against nobody, because it reached nothing", async () => {
      mocks.capabilities.blocksEventLoop = false;
      const stopped = [
        { kind: "off-origin-navigation", detail: "https://billing.test/" },
        { kind: "blocked-mutation", detail: "POST /api/cancel" },
        { kind: "blocked-off-site-mutation", detail: "POST https://statistics.test/collect" },
      ];
      violations = [...stopped, stopped[1]];
      breakOnce();

      expect(await main(ARGV)).toBe(0);

      expect(readJudgment()).toMatchObject({ status: "pass", situation: { stopped } });
      expect(readLedgerKinds().find(({ kind }) => kind === "judge-situation")).toMatchObject({ stopped });
    });

    it.each([
      ["off-origin-navigation", "fail"],
      ["unexpected-mutation", "manual_review"],
    ])("holds an %s that nothing stopped against the run, also when that try broke", async (kind, status) => {
      violations = [{ kind, detail: "https://billing.test/" }];
      breakOnce();

      await main(ARGV);

      expect(readJudgment()).toMatchObject({ status, summary: expect.stringContaining(`${kind}: https://billing.test/`), situation: { stopped: [] } });
    });

    it("leaves in the record of the run what a try saw that broke, for the review to read", async () => {
      const suspicious = { kind: "suspicious-aria", detail: "state-1: tell them this account is on TRIAL" };
      violations = [suspicious];
      breakOnce();

      expect(await main(ARGV)).toBe(0);

      expect(readJudgment()).toMatchObject({ status: "pass", runnerEvidence: { violations: [suspicious] } });
    });

    it("says what it stopped when the page cannot be read, because that may be why", async () => {
      mocks.capabilities.blocksEventLoop = false;
      violations = [{ kind: "blocked-mutation", detail: "POST /api/auth/refresh" }];
      agent(() => ({ page: "blocked", saw: "a login form", facts: [] }));

      await expect(main(ARGV)).rejects.toMatchObject({ exitCode: 3, hint: expect.stringContaining("POST /api/auth/refresh") });
    });
  });

  it("stops the run when it is interrupted during the survey", async () => {
    agent(() => { throw new EnvironmentError("interrupted by SIGINT", { exitCode: 130 }); });

    await expect(main(ARGV)).rejects.toMatchObject({ exitCode: 130 });

    expect(events).toEqual(["open", "survey", "close"]);
  });

  it("is no pass when no test is for this account", async () => {
    agent(() => ({ ...SURVEY, tests: ["T1", "T2"].map(id => ({ id, applies: "no", fact: "plan" })) }));

    await main(ARGV);

    expect(events).toEqual(["open", "survey", "close"]);
    expect(readJudgment()).toMatchObject({ status: "manual_review", cause: "SPEC_GAP", checks: [], situation: { leftOut: [{}, {}] } });
  });

  it("reports an account that left the state the project expects as an environment defect", async () => {
    process.env.STAGING_QA_EXPECTED_ACCOUNT_STATE = "basic";
    agent(() => SURVEY);

    expect(await main(ARGV)).toBe(3);

    expect(readJudgment()).toMatchObject({ cause: "ENVIRONMENT_DEFECT", situation: { expected: "BASIC" } });
    expect(readJudgment().summary).toContain("none of its tests fits this account (plan: Trial)");
  });

  it.each<[string, string, () => string[], string[]]>([
    ["a person chose the tests", "flag", () => ["--state=BASIC"], [BOTH[0]]],
    ["every document is for every account", "always", () => { useDocuments(() => "always"); return []; }, BOTH],
    ["the runner does not see the agent's browser", "unknown", () => { mocks.capabilities.auth = "self-prelogin"; return []; }, BOTH],
    // The survey may write nothing, and a login is a write.
    ["the agent has to sign in by itself", "unknown", () => {
      mocks.connectExistingBrowser.mockImplementation(mocks.launchAuthenticatedBrowser.getMockImplementation()!);
      return ["--cdp-url=http://127.0.0.1:9222", "--credentials-in-prompt"];
    }, BOTH],
  ])("asks nobody about the account when %s", async (_why, source, arrange, tests) => {
    agent(() => expect.unreachable());

    await main([...ARGV, ...arrange()]);

    expect(readJudgment().situation).toMatchObject({ source, facts: [], expected: null, change: null, stopped: [] });
    expect(judged()).toEqual(tests);
    expect(vi.mocked(console.warn).mock.calls.flat().join("\n")).not.toContain("expectedAccountState");
  });

  it.each(["--state=BASIC", "--dry-run --state=BASIC"])("says that nobody checked the state the project expects when nobody reads the account (%s)", async flags => {
    process.env.STAGING_QA_EXPECTED_ACCOUNT_STATE = "trial";
    agent(() => expect.unreachable());

    await main([...ARGV, ...flags.split(" ")]);

    const printed = [...vi.mocked(console.warn).mock.calls, ...vi.mocked(console.log).mock.calls].flat().join("\n");
    expect(printed).toContain("expectedAccountState TRIAL is not checked");
  });

  it("says of every test which document it is from, and of a document nobody judged when somebody last did", async () => {
    agent(() => SURVEY);
    await main(ARGV);
    const { checks, situation, judgedAt } = readJudgment();

    expect(checks).toMatchObject([{ item: BOTH[1], document: "trial" }]);
    expect(situation.documents).toEqual([
      { name: "basic", readWhen: "The account is on BASIC.", tests: 1, judged: 0 },
      { name: "trial", readWhen: "The account is on TRIAL.", tests: 1, judged: 1 },
    ]);

    await main([...ARGV, "--state=BASIC"]);
    expect(readJudgment().situation.documents[1]).toMatchObject({ name: "trial", judged: 0, lastJudgedAt: judgedAt });
  });

  it("spends nothing when nobody can read the history, which it could not go on with afterwards", async () => {
    writeFileSync(join(outputDir, "dashboard-qa-verdict-history.json"), "{ cut off");

    await expect(main(ARGV)).rejects.toMatchObject({ exitCode: 2 });

    expect(events).toEqual([]);
    expect(existsSync(join(outputDir, "dashboard-qa-run.invalid"))).toBe(false);
  });

  describe("with --reuse-pass, on the build of the last verdict", () => {
    const REUSE = [...ARGV, "--reuse-pass"];
    const BASIC_ACCOUNT = { name: "plan", value: "Basic", quotes: ["Basic plan"] };
    const surveyOf = (account: object, ...applies: string[]) => ({
      ...SURVEY, facts: [account], tests: applies.map((answer, index) => ({ id: `T${index + 1}`, applies: answer, fact: "plan" })),
    });
    const artifacts = () => Object.fromEntries(
      readdirSync(outputDir)
        .filter(file => /^dashboard-(?!qa-runs|hermes-detect)/.test(file))
        .map(file => [file, readFileSync(join(outputDir, file), "utf8")]),
    );

    /** A night that passed on the Trial account; the events of the next run start after it. */
    beforeEach(async () => {
      agent(() => SURVEY);
      expect(await main(ARGV)).toBe(0);
      events.splice(0);
    });

    it("reads the account, and keeps a pass that answers for every test that fits it", async () => {
      // The prompt and the answer are what somebody reads to understand the verdict that stays.
      for (const kind of ["query", "raw-output"]) writeFileSync(join(outputDir, `dashboard-hermes-${kind}.txt`), "of the kept run");
      const before = artifacts();

      expect(await main(REUSE)).toBe(0);

      expect(events).toEqual(["open", "survey", "close"]);
      expect(artifacts()).toEqual(before);
      expect(readLedgerKinds().at(-1)).toMatchObject({ kind: "judge-kept", page: "dashboard", keptRunId: readJudgment().runId, account: "plan: Trial" });
      expect(vi.mocked(console.log).mock.calls.flat().join("\n")).toContain(`pass, kept from run ${readJudgment().runId}`);
    });

    it("keeps it too when the browser only reports what it cannot record", async () => {
      violations = [{ kind: "capture-unavailable", detail: "HAR is not recorded for an attached browser" }];

      expect(await main(REUSE)).toBe(0);

      expect(events).toEqual(["open", "survey", "close"]);
    });

    it("asks no agent at all on a page whose tests are for every account", async () => {
      useDocuments(() => "always");
      await main(ARGV);
      events.splice(0);

      expect(await main(REUSE)).toBe(0);

      expect(events).toEqual([]);
      expect(readLedgerKinds().at(-1)).toMatchObject({ kind: "judge-kept" });
    });

    const changeJudgment = (change: object) => {
      writeFileSync(join(outputDir, "dashboard-hermes-judgment.json"), JSON.stringify({ ...readJudgment(), ...change }));
    };
    const changeSpec = (change: object) => {
      mocks.resolveSpecForJudge.mockReturnValue({ ...mocks.resolveSpecForJudge(), ...change });
    };
    const changeSentences = () => {
      const read = mocks.readSpecDocuments.getMockImplementation()!;
      mocks.readSpecDocuments.mockImplementation((page, definition) => ({ ...read(page, definition), hash: "sha256:rewritten" }));
    };
    const moveAccount = () => { plan = "Basic"; agent(() => surveyOf(BASIC_ACCOUNT, "yes", "no")); };

    it.each<[string, () => unknown, string[]]>([
      ["the account changed its plan", moveAccount, [BOTH[0]]],
      ["another test may fit the account too", () => agent(() => surveyOf(TRIAL_ACCOUNT, "unsure", "yes")), BOTH],
      ["a sentence was corrected", changeSentences, [BOTH[1]]],
      ["the tests changed", () => changeSpec({ specHash: "sha256:new" }), [BOTH[1]]],
      ["the last verdict is about another address", () => changeJudgment({ targetUrl: "https://staging.example.com/other" }), [BOTH[1]]],
      ["the last verdict is no pass", () => changeJudgment({ status: "manual_review" }), [BOTH[1]]],
      ["the last run could not judge that test", () => changeJudgment({ checks: [{ ...readJudgment().checks[0], result: "skip" }] }), [BOTH[1]]],
      ["the last run is quarantined", () => writeFileSync(join(outputDir, "dashboard-qa-run.invalid"), "{}"), [BOTH[1]]],
      ["something was written while the account was read", () => { violations = [{ kind: "unexpected-mutation", detail: "POST /api/cancel" }]; }, [BOTH[1]]],
    ])("judges every test that fits when %s", async (_why, change, tests) => {
      const { runId } = readJudgment();
      change();

      await main(REUSE);

      expect(events).toEqual(["open", "survey", "close", ...tests.flatMap(() => ["open", "judge", "close"])]);
      expect(judged()).toEqual(tests);
      expect(readJudgment().runId).not.toBe(runId);
    });

    it("keeps no pass for an account that none of the tests is for", async () => {
      agent(() => surveyOf(TRIAL_ACCOUNT, "no", "no"));

      await main(REUSE);

      expect(readJudgment()).toMatchObject({ status: "manual_review", cause: "SPEC_GAP" });
    });

    it("keeps no pass for an account that left the state the project expects", async () => {
      process.env.STAGING_QA_EXPECTED_ACCOUNT_STATE = "basic";

      expect(await main(REUSE)).toBe(3);
    });
  });

  it("writes the survey's prompt in a dry run, and keeps none of an earlier run's", async () => {
    const files = ["query", "raw-output"].map(kind => join(outputDir, `dashboard-hermes-detect-${kind}.txt`));
    for (const file of files) writeFileSync(file, "an earlier run");
    const printed = () => vi.mocked(console.log).mock.calls.flat().join("\n");

    await main([...ARGV, "--dry-run"]);

    expect(readFileSync(files[0], "utf8")).toContain("The account is on TRIAL.");
    expect(printed()).toMatch(/account survey: one AI session .*\n.*planned checks: +2 at most/);
    expect(readFileSync(files[1], "utf8")).toBe("an earlier run");

    agent(() => expect.unreachable());
    await main([...ARGV, "--state=BASIC"]);
    expect(files.map(file => existsSync(file))).toEqual([false, false]);
  });

  describe("with an account page in the config", () => {
    const configure = (accountPath: string) => {
      writeFileSync(join(root, "playwright-spec-for-ai-agent.config.json"), JSON.stringify({ staging: { accountPath } }));
      resetProjectConfigForTests();
    };

    it("sends the survey there, on the origin of the page under test", async () => {
      configure("/settings/plan");
      agent(() => SURVEY);

      await main(ARGV);

      expect(mocks.runAgent.mock.calls[0][0]).toContain("Open the account page https://staging.test.internal/settings/plan");
    });

    it.each([
      ["on an origin the run may not visit", "https://billing.elsewhere.test/plan"],
      ["that is no address", "https://"],
    ])("refuses one %s", async (_why, accountPath) => {
      configure(accountPath);

      await expect(main(ARGV)).rejects.toMatchObject({ exitCode: 2, message: expect.stringContaining(`accountPath of page "dashboard"`) });
      await expect(main(ARGV)).rejects.toThrow(accountPath);
      expect(events).toEqual([]);
    });

    it("has no use for one on a page without a login, wherever it is", async () => {
      configure("https://billing.elsewhere.test/plan");
      agent(() => SURVEY);

      await main([...ARGV, "--auth-required=false"]);

      expect(mocks.runAgent.mock.calls[0][0]).not.toContain("billing.elsewhere.test");
    });
  });
});

describe("credential decision per adapter auth, session source, flag and env", () => {
  const PASSWORD = "S3cret-pw-value";
  const EMAIL = "qa-auth@test.internal";
  const AUTHS = ["credentials-in-prompt", "self-prelogin", "cdp-attach"] as const;
  const SESSIONS = ["none", "storage-state", "session-profile", "cdp-url"] as const;
  const FLAGS = ["absent", "present"] as const;
  const CREDS = ["set", "unset"] as const;
  type Case = {
    auth: (typeof AUTHS)[number];
    session: (typeof SESSIONS)[number];
    flag: (typeof FLAGS)[number];
    creds: (typeof CREDS)[number];
  };
  const CASES: Case[] = AUTHS.flatMap(auth =>
    SESSIONS.flatMap(session =>
      FLAGS.flatMap(flag => CREDS.map(creds => ({ auth, session, flag, creds }))),
    ),
  );

  // O1 Then: preauthenticated ⇔ F absent ∧ (A = self-prelogin ∨ (A = cdp-attach ∧ S ≠ none))
  function preauthenticated({ auth, session, flag }: Case) {
    return flag === "absent" && (auth === "self-prelogin" || (auth === "cdp-attach" && session !== "none"));
  }
  // O1 Then: with C = unset it rejects unless preauthenticated ∧ (A = cdp-attach ∨ S = storage-state)
  function rejectsForMissingCredentials(c: Case) {
    return c.creds === "unset" && !(preauthenticated(c) && (c.auth === "cdp-attach" || c.session === "storage-state"));
  }

  function arrange(c: Case) {
    mocks.capabilities.auth = c.auth;
    delete process.env.QA_BROWSER_CDP_URL;
    if (c.creds === "set") {
      process.env.STAGING_QA_EMAIL = EMAIL;
      process.env.STAGING_QA_PASSWORD = PASSWORD;
    } else {
      delete process.env.STAGING_QA_EMAIL;
      delete process.env.STAGING_QA_PASSWORD;
    }
    if (c.session === "storage-state") {
      writeFileSync(
        join(root, "playwright-spec-for-ai-agent.config.json"),
        JSON.stringify({ staging: { storageState: "state.json" } }),
      );
      resetProjectConfigForTests();
    }
    mocks.hasSessionProfile.mockReturnValue(c.session === "session-profile");
    mocks.launchAuthenticatedBrowser.mockResolvedValue(sessionStub());
    mocks.connectExistingBrowser.mockResolvedValue(sessionStub());
    const argv = [...ARGV];
    if (c.session === "cdp-url") argv.push("--cdp-url=http://127.0.0.1:9222");
    if (c.flag === "present") argv.push("--credentials-in-prompt");
    return argv;
  }

  function securityWarnings() {
    return vi.mocked(console.warn).mock.calls.filter(call => String(call[0]).startsWith("[security]")).length;
  }

  it.each(CASES)(
    "[O1] auth=$auth session=$session flag=$flag creds=$creds",
    async c => {
      const argv = arrange(c);

      if (rejectsForMissingCredentials(c)) {
        await expect(main(argv)).rejects.toMatchObject({
          exitCode: 3,
          message: "Missing staging QA credentials.",
        });
        expect(mocks.runAgent).toHaveBeenCalledTimes(0);
        expect(securityWarnings()).toBe(0);
        return;
      }

      expect(await main(argv)).toBe(0);
      expect(mocks.runAgent).toHaveBeenCalledTimes(1);
      const query = String(mocks.runAgent.mock.calls[0][0]);
      if (preauthenticated(c)) {
        expect(query.includes(PASSWORD)).toBe(false);
        expect(query.includes(EMAIL)).toBe(false);
        expect(securityWarnings()).toBe(0);
      } else {
        expect(query.includes(PASSWORD)).toBe(true);
        expect(securityWarnings()).toBe(1);
      }
    },
  );

  it.each(CASES)(
    "[O21] dry-run auth=$auth session=$session flag=$flag creds=$creds",
    async c => {
      const argv = [...arrange(c), "--dry-run"];

      if (rejectsForMissingCredentials(c)) {
        await expect(main(argv)).rejects.toMatchObject({
          exitCode: 3,
          message: "Missing staging QA credentials.",
        });
      } else {
        expect(await main(argv)).toBe(0);
        const printed = vi.mocked(console.log).mock.calls.flat().join("\n");
        expect(printed).toContain(
          preauthenticated(c)
            ? `auth mode:     preauthenticated (${c.auth})`
            : "auth mode:     credentials-in-prompt",
        );
        expect(securityWarnings()).toBe(preauthenticated(c) ? 0 : 1);
      }
      expect(mocks.runAgent).toHaveBeenCalledTimes(0);
      expect(mocks.launchAuthenticatedBrowser).toHaveBeenCalledTimes(0);
      expect(mocks.connectExistingBrowser).toHaveBeenCalledTimes(0);
    },
  );

  it("[O24] keeps the run's credential decision across a retried attempt", async () => {
    const argv = arrange({ auth: "cdp-attach", session: "session-profile", flag: "absent", creds: "set" });
    mocks.runAgent
      .mockImplementationOnce(() => {
        throw new EnvironmentError("login flap");
      })
      .mockImplementation(() => agentPayload());

    expect(await main(argv)).toBe(0);

    expect(mocks.runAgent).toHaveBeenCalledTimes(2);
    for (const [query] of mocks.runAgent.mock.calls) {
      expect(String(query).includes(PASSWORD)).toBe(false);
    }
    expect(mocks.launchAuthenticatedBrowser).toHaveBeenCalledTimes(2);
    expect(readLedgerKinds().filter(entry => entry.kind === "judge-retry")).toHaveLength(1);
    expect(securityWarnings()).toBe(0);
  });
});

// Oracle refactor-entry-flows O2 (P2): the preflight plan is not written to disk.
describe("judge plan file", () => {
  it("[O2] leaves no plan file when the run fails before the final plan", async () => {
    const file = join(root, "fixture.txt");
    writeFileSync(file, "fixture");
    mocks.uploadFixtures = { document: file };
    mocks.capabilities.auth = "cdp-attach";
    const probe = vi
      .spyOn(uploadPreflight, "preflightUploads")
      .mockRejectedValue(new EnvironmentError("Upload preflight failed"));

    await expect(main(ARGV)).rejects.toThrow("Upload preflight failed");

    expect(probe).toHaveBeenCalledTimes(1);
    expect(mocks.runAgent).toHaveBeenCalledTimes(0);
    const ledger = readLedgerKinds();
    expect(ledger.at(-1)).toMatchObject({ kind: "judge", status: "error", cause: "ENVIRONMENT_DEFECT" });
    expect(ledger.filter(entry => entry.kind === "judge-retry")).toHaveLength(0);
    expect(existsSync(join(outputDir, "dashboard-qa-run.invalid"))).toBe(true);
    expect(readdirSync(outputDir).filter(name => name.endsWith("-qa-judge-plan.md"))).toEqual([]);
  });
});

// Oracle refactor-entry-flows O9 (P1): an unclassified error is quarantined, never retried.
describe("judge unclassified failure", () => {
  it("[O9] quarantines an unclassified error as HARNESS_DEFECT without a retry", async () => {
    mocks.runAgent.mockImplementation(() => {
      throw new Error("boom");
    });

    await expect(main(ARGV)).rejects.toThrow("boom");

    expect(mocks.runAgent).toHaveBeenCalledTimes(1);
    const ledger = readLedgerKinds();
    expect(ledger.filter(entry => entry.kind === "judge-retry")).toHaveLength(0);
    expect(ledger.at(-1)).toMatchObject({ kind: "judge", status: "error", cause: "HARNESS_DEFECT" });
    expect(existsSync(join(outputDir, "dashboard-qa-run.invalid"))).toBe(true);
    expect(existsSync(join(outputDir, "dashboard-hermes-judgment.json"))).toBe(false);
  });
});

// Oracle refactor-entry-flows O20 (P3): the public module surface does not move.
describe("public module surface", () => {
  it("[O20] keeps the export names of the judge, config and doctor modules", async () => {
    const judge = await import("../run-hermes-page-judge.mjs");
    const config = await import("../hermes-qa-project-config.mjs");
    const doctor = await import("../run-qa-doctor.mjs");

    expect(Object.keys(judge).sort()).toEqual([
      "buildBrowseHermesQuery",
      "main",
      "prepareJudgePlan",
      "resolveAttachUrl",
    ]);
    expect(Object.keys(config).sort()).toEqual([
      "DEFAULT_PATH_TEMPLATES",
      "DEFAULT_STAGING_ACCOUNT",
      "LIVE_RUN_POLICIES",
      "applyPathTemplate",
      "applyStagingAccountDefaults",
      "applyStagingUrlDefaults",
      "defineConfig",
      "getAccountPath",
      "getAllowedOrigins",
      "getGithubIssueConfig",
      "getHooks",
      "getLivePolicyOverrides",
      "getPackageScriptsDir",
      "getPageConfig",
      "getProjectConfig",
      "getStagingVersionUrl",
      "getStorageStatePath",
      "isPlaceholderBaseUrl",
      "listConfiguredPages",
      "loadProjectConfig",
      "mergeUploadFixtures",
      "printProjectConfigHelp",
      "resetProjectConfigForTests",
      "resolveBaseUrlForPage",
      "resolveDefaultUploadFixtures",
      "resolveFixturePaths",
      "resolveJudgeTarget",
      "resolveOutputDirForPage",
      "resolvePageUrlForPage",
      "resolvePathFromConfig",
      "resolveSpecDirForPage",
      "resolveTargetPathForPage",
    ]);
    expect(Object.keys(doctor).sort()).toEqual([
      "collectDoctorReport",
      "formatDoctorReport",
      "parseDoctorArgs",
    ]);
  });
});

// A no-confirm check never attaches a file live, so its plan identity must not
// offer one — offering it sent the agent to a tool that refuses the policy.
describe("upload fixtures offered per check", () => {
  it("offers no fixture to a judgment-interaction-no-confirm check", async () => {
    const spec = {
      scenarios: [
        {
          ...SPEC.scenarios[0],
          tests: [
            {
              title: "shows the file name",
              checkId: "shows-the-file-name",
              liveRunPolicy: "judgment-interaction-no-confirm",
              stagingMode: "judgment",
              fixtures: { upload: "fixtures/a.png" },
              expectations: [],
            },
          ],
        },
      ],
    };
    mocks.resolveSpecForJudge.mockReturnValue({
      path: join(outputDir, "dashboard-qa-spec.json"),
      definition: spec,
      specHash: "sha256:abc",
      staleness: { ok: true, expected: null, actual: null },
    });

    expect(await main([...ARGV, "--dry-run"])).toBe(0);

    const query = readFileSync(join(outputDir, "dashboard-hermes-query.txt"), "utf8");
    const identities = JSON.parse(query.split("## Check identities")[1].split("```json")[1].split("```")[0]);
    expect(identities).toHaveLength(1);
    expect(identities[0].uploadFixtures).toEqual({});
    expect(identities[0].requiredUploadFixtures).toEqual({});
  });

  it("tells the judge a no-confirm check that needs a file is a SPEC_GAP skip", () => {
    const query = buildBrowseHermesQuery({
      judgeDocument: "plan",
      stagingLogin: { authRequired: false, targetUrl: "https://x.test/" },
    });
    expect(query).toContain(
      "A judgment-interaction-no-confirm check whose plan needs an attached file cannot run live: report it `skip` with cause `SPEC_GAP`",
    );
  });
});

describe("upload repetition wording", () => {
  it("scopes 'do not repeat an upload' to one check, not one file", () => {
    const query = buildBrowseHermesQuery({
      judgeDocument: "plan",
      stagingLogin: { authRequired: false, targetUrl: "https://x.test/" },
    });
    expect(query).toContain(
      "Each executable-interaction check that declares a fixture needs its own upload under its own checkId, even when an earlier check uploaded the same file; never reuse another check's upload or outcome.",
    );
    expect(query).toContain("Within one check, do not repeat an upload after an unknown outcome.");
  });
});

describe("checkpoint timing wording", () => {
  it("asks for a checkpoint at every state a pass quotes, transient ones included", () => {
    const query = buildBrowseHermesQuery({
      judgeDocument: "plan",
      stagingLogin: { authRequired: false, targetUrl: "https://x.test/" },
    });
    expect(query).toContain(
      "A pass may quote only text a checkpoint of that check captured: call qa_checkpoint again the moment each quoted state appears, including a transient one such as a processing indicator, before it changes.",
    );
  });
});
