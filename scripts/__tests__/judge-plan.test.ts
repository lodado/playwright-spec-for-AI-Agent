// Regression coverage for scripts/judge-plan.mjs (decideAuthMode, prepareJudgePlan, buildJudgePlan).
// Risk: Low (existing, approved behavior; expectations from docs/explanation/pipeline.md "The provenance
// chain" and the decideAuthMode contract); no Oracle card. Ports are in-memory stubs, no fs, no network.
import { describe, expect, it } from "vitest";
import { buildJudgePlan, decideAuthMode, prepareJudgePlan } from "../judge-plan.mjs";
import { UsageError } from "../errors.mjs";

const spec = {
  scenarios: [
    {
      scenarioId: "SCN_ACTIVE",
      sourceFile: "a.spec.ts",
      alwaysRun: false,
      tests: [
        { title: "Open the page", liveRunPolicy: "executable-readonly", stagingMode: "live" },
        { title: "Save a draft", liveRunPolicy: "executable-interaction", stagingMode: "live" },
      ],
    },
    {
      scenarioId: "SCN_TRIAL",
      sourceFile: "b.spec.ts",
      alwaysRun: false,
      tests: [{ title: "Upgrade banner", liveRunPolicy: "executable-readonly", stagingMode: "live" }],
    },
  ],
};

const readOnlySpec = {
  scenarios: [
    {
      scenarioId: "SCN_ACTIVE",
      sourceFile: "a.spec.ts",
      alwaysRun: false,
      tests: [{ title: "Open the page", liveRunPolicy: "executable-readonly", stagingMode: "live" }],
    },
  ],
};

function makePorts(resolved: unknown, calls: Record<string, unknown[]> = {}) {
  return {
    resolveSpecForJudge: () => resolved,
    readSpecDocument: () => ({
      source: "dashboard.qa-spec.md",
      hash: "sha256:doc",
      planFor: (checkIds: string[]) => checkIds.map(id => `BLOCK ${id}`).join("\n"),
    }),
    buildStagingLogin: () => ({ loginUrl: "https://stage.example.com/login", email: "qa@example.com", password: "pw" }),
    buildUploadFixturesPayload: () => ({ defaults: {} }),
    inspectUploadFixtures: () => undefined,
    resolveFixturePaths: () => ({}),
    buildJudgeDocument: (args: any) => {
      (calls.document ??= []).push(args);
      return `DOCUMENT\n${args.planMarkdown}`;
    },
    buildQuery: (args: any) => {
      (calls.query ??= []).push(args);
      return `QUERY\n${args.judgeDocument}`;
    },
  };
}

const RAW_HASH = "sha256:raw";
/** The `spec` artifact as the resolver returns it, up to date with the spec files unless told otherwise. */
function resolvedSpec(definition: unknown, staleness: Record<string, unknown> = {}) {
  return {
    path: "/p/spec.json",
    definition,
    specHash: RAW_HASH,
    staleness: { ok: true, expected: "sha256:files", actual: "sha256:files", ...staleness },
  };
}

function baseInputs(overrides: Record<string, unknown> = {}) {
  return {
    page: "dashboard",
    targetUrl: "https://stage.example.com/dashboard",
    paths: { specJson: "unused" },
    config: { email: "qa@example.com", password: "pw" },
    adapter: { capabilities: { supportsMaxTurns: true } },
    preauthenticated: false,
    accountState: null,
    turnBudgetOverride: 40,
    ...overrides,
  };
}

describe("prepareJudgePlan as a spec artifact that matches the spec files", () => {
  it("to be a plan that names the spec and document revisions it was built from", () => {
    const result = prepareJudgePlan(baseInputs(), makePorts(resolvedSpec(spec)));

    expect("mismatch" in result).toBe(false);
    expect(result.plan).toMatchObject({
      specHash: RAW_HASH,
      specPath: "/p/spec.json",
      specDocHash: "sha256:doc",
      planSource: "dashboard.qa-spec.md",
    });
    expect(result.planMarkdown.split("\n")[0]).toBe(`<!-- specHash: ${RAW_HASH} -->`);
  });

  it("to be a written plan that carries every planned check's block, for `review` to read", () => {
    const result = prepareJudgePlan(baseInputs(), makePorts(resolvedSpec(spec)));

    const blocks = result.planMarkdown.split("\n").filter((line: string) => line.startsWith("BLOCK "));
    expect(blocks).toEqual(result.plan.plannedChecks.map((check: any) => `BLOCK ${check.checkId}`));
    expect(blocks).toHaveLength(3);
  });
});

describe("prepareJudgePlan as spec files that changed after they were read", () => {
  it("to be { mismatch } with expected and actual, returned not thrown", () => {
    const resolved = resolvedSpec(spec, { ok: false, expected: "sha256:old", actual: "sha256:new" });

    const result = prepareJudgePlan(baseInputs(), makePorts(resolved));

    expect(result).toEqual({ mismatch: { expected: "sha256:old", actual: "sha256:new" } });
  });
});

describe("prepareJudgePlan as a spec document that does not match the tests", () => {
  it("to be the document's own refusal, with no query built for an agent", () => {
    const calls: Record<string, unknown[]> = {};
    const refusal = new UsageError("The spec document does not match the tests");
    const ports = { ...makePorts(resolvedSpec(spec), calls), readSpecDocument: () => { throw refusal; } };

    expect(() => prepareJudgePlan(baseInputs(), ports)).toThrow(refusal);
    expect(calls.query).toBeUndefined();
  });
});

describe("prepareJudgePlan as a page with no spec JSON", () => {
  it("to be a UsageError (exit 2) naming the page and the spec command", () => {
    expect(() => prepareJudgePlan(baseInputs(), makePorts(null))).toThrow(
      expect.objectContaining({ name: expect.any(String), exitCode: 2, message: 'Missing qa spec JSON for page "dashboard".' }),
    );
  });
});

describe("buildJudgePlan as a small live spec with a read-write check", () => {
  const resolved = resolvedSpec(spec);

  it("to be one planned check per test with the scenario, source file and policy", () => {
    const { plan } = buildJudgePlan({ ...baseInputs(), resolved } as never, makePorts(resolved));

    expect(plan.plannedChecks.map((check: any) => [check.item, check.scenarioId, check.sourceFile, check.liveRunPolicy])).toEqual([
      ["Open the page", "SCN_ACTIVE", "a.spec.ts", "executable-readonly"],
      ["Save a draft", "SCN_ACTIVE", "a.spec.ts", "executable-interaction"],
      ["Upgrade banner", "SCN_TRIAL", "b.spec.ts", "executable-readonly"],
    ]);
    expect(new Set(plan.plannedChecks.map((check: any) => check.checkId)).size).toBe(3);
    expect(plan.notApplicable).toEqual([]);
  });

  it("to be one AI session per check, each shown its own block and no other", () => {
    const { plan } = buildJudgePlan({ ...baseInputs(), resolved } as never, makePorts(resolved));

    expect(plan.sessions.map((session: any) => session.plannedChecks)).toEqual(
      plan.plannedChecks.map((check: any) => [check]),
    );
    expect(plan.sessions.map((session: any) => session.query)).toEqual(
      plan.plannedChecks.map((check: any) => `QUERY\nDOCUMENT\nBLOCK ${check.checkId}`),
    );
  });

  it("to be not read-only, with the override as every session's turn budget", () => {
    const { plan } = buildJudgePlan({ ...baseInputs(), resolved } as never, makePorts(resolved));

    expect(plan.readOnly).toBe(false);
    expect(plan.sessions.map((session: any) => session.maxTurns)).toEqual([40, 40, 40]);
    expect(plan.secrets).toEqual(["qa@example.com", "pw"]);
    expect(plan.stagingLogin.targetUrl).toBe("https://stage.example.com/dashboard");
  });

  it("to be a null turn budget when the adapter cannot cap its turns", () => {
    const adapter = { capabilities: { supportsMaxTurns: false } };
    const { plan } = buildJudgePlan({ ...baseInputs({ adapter }), resolved } as never, makePorts(resolved));

    expect(plan.sessions.map((session: any) => session.maxTurns)).toEqual([null, null, null]);
  });
});

describe("buildJudgePlan as an account whose state is settled", () => {
  const [active, trial] = spec.scenarios;
  const secondFile = { ...active, sourceFile: "c.spec.ts", tests: [{ title: "Export", liveRunPolicy: "executable-readonly", stagingMode: "live" }] };
  const resolved = resolvedSpec({ scenarios: [active, trial, secondFile] });
  const planFor = (accountState: string) => buildJudgePlan({ ...baseInputs({ accountState }), resolved } as never, makePorts(resolved)).plan;

  it("to be the tests of every spec file that covers the state, and the other states by name", () => {
    const plan = planFor("SCN_ACTIVE");

    expect(plan.plannedChecks.map((check: { item: string }) => check.item)).toEqual(["Open the page", "Save a draft", "Export"]);
    expect(plan.notApplicable).toEqual(["SCN_TRIAL"]);
  });

  it("to be a usage error for a state no test is for, instead of a run without its tests", () => {
    expect(() => planFor("SCN_ACTVE")).toThrow(
      expect.objectContaining({ exitCode: 2, message: expect.stringContaining('"SCN_ACTVE"'), hint: "Use one of: SCN_ACTIVE, SCN_TRIAL." }),
    );
  });
});

describe("buildJudgePlan as a spec document with a test nobody wrote sentences for", () => {
  it("to be a planned check that says so, and no other", () => {
    const resolved = resolvedSpec(readOnlySpec);
    const ports = makePorts(resolved);
    const firstCheck = (unwritten: string[]) => buildJudgePlan(
      { ...baseInputs(), resolved } as never,
      { ...ports, readSpecDocument: () => ({ ...ports.readSpecDocument(), unwritten }) },
    ).plan.plannedChecks[0];

    const written = firstCheck([]);

    expect(written).not.toHaveProperty("unwritten");
    expect(firstCheck([written.checkId])).toEqual({ ...written, unwritten: true });
  });
});

describe("buildJudgePlan as a page with nothing to check", () => {
  it("to be one session with no planned check, so the run still reports the empty plan", () => {
    const resolved = resolvedSpec({ scenarios: [] });

    const { plan } = buildJudgePlan({ ...baseInputs(), resolved } as never, makePorts(resolved));

    expect(plan.plannedChecks).toEqual([]);
    expect(plan.sessions.map((session: any) => session.plannedChecks)).toEqual([[]]);
  });
});

describe("buildJudgePlan as a spec with only read-only checks", () => {
  it("to be read-only", () => {
    const resolved = resolvedSpec(readOnlySpec);

    const { plan } = buildJudgePlan({ ...baseInputs(), resolved } as never, makePorts(resolved));

    expect(plan.readOnly).toBe(true);
  });
});

describe("buildJudgePlan as a run on a pre-authenticated browser", () => {
  it("to be a plan whose staging login carries no email or password to the prompt", () => {
    const resolved = resolvedSpec(readOnlySpec);
    const calls: Record<string, unknown[]> = {};

    const { plan } = buildJudgePlan({ ...baseInputs({ preauthenticated: true }), resolved } as never, makePorts(resolved, calls));

    expect(plan.stagingLogin.email).toBe("");
    expect(plan.stagingLogin.password).toBe("");
    expect((calls.document[0] as any).stagingLogin.email).toBe("");
  });
});

describe("buildJudgePlan as a run settled in one account state", () => {
  it("to be only that state's checks, with the other scenarios listed as not applicable", () => {
    const resolved = resolvedSpec(spec);

    const { plan } = buildJudgePlan({ ...baseInputs({ accountState: "SCN_TRIAL" }), resolved } as never, makePorts(resolved));

    expect(plan.plannedChecks.map((check: any) => check.item)).toEqual(["Upgrade banner"]);
    expect(plan.sessions).toHaveLength(1);
    expect(plan.notApplicable).toEqual(["SCN_ACTIVE"]);
  });
});

describe("decideAuthMode as the three adapter auth capabilities", () => {
  const base = { credentialsInPrompt: false, cloud: false, attachUrl: undefined, sessionProfile: false, seedable: false };

  it.each([
    ["cdp-attach with nothing to attach to", { auth: "cdp-attach" }, { requireCredentials: true, sessionCoversLogin: false }],
    ["cdp-attach with an attach URL", { auth: "cdp-attach", attachUrl: "http://127.0.0.1:9222" }, { requireCredentials: false, sessionCoversLogin: true }],
    ["cdp-attach on a cloud browser", { auth: "cdp-attach", cloud: true }, { requireCredentials: false, sessionCoversLogin: true }],
    ["cdp-attach with a session profile", { auth: "cdp-attach", sessionProfile: true }, { requireCredentials: false, sessionCoversLogin: true }],
    ["cdp-attach with a seedable page", { auth: "cdp-attach", seedable: true }, { requireCredentials: false, sessionCoversLogin: true }],
    ["self-prelogin on a page that needs a login", { auth: "self-prelogin" }, { requireCredentials: true, sessionCoversLogin: true }],
    ["self-prelogin on a seedable page", { auth: "self-prelogin", seedable: true }, { requireCredentials: false, sessionCoversLogin: true }],
    ["credentials-in-prompt", { auth: "credentials-in-prompt" }, { requireCredentials: true, sessionCoversLogin: false }],
    ["credentials-in-prompt on a seedable page", { auth: "credentials-in-prompt", seedable: true }, { requireCredentials: false, sessionCoversLogin: false }],
    ["--credentials-in-prompt forcing the legacy flow over an attachable cdp-attach", { auth: "cdp-attach", attachUrl: "http://127.0.0.1:9222", credentialsInPrompt: true }, { requireCredentials: true, sessionCoversLogin: false }],
    ["--credentials-in-prompt over self-prelogin on a seedable page", { auth: "self-prelogin", seedable: true, credentialsInPrompt: true }, { requireCredentials: true, sessionCoversLogin: false }],
  ])("to be the documented decision for %s", (_label, input, expected) => {
    expect(decideAuthMode({ ...base, ...input } as never)).toEqual(expected);
  });
});
