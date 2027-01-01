import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resetProjectConfigForTests } from "../hermes-qa-project-config.mjs";
import { saveBrowserbaseContext, withBrowserbaseAgentEnv } from "../browser-provider.mjs";
const mocks = vi.hoisted(() => ({ run: vi.fn(), worker: vi.fn(), localRun: vi.fn(), launch: vi.fn(), resolve: vi.fn(), auth: "cdp-attach", browserTools: false, readWhen: "always" }));
vi.mock("../ai-agent-adapter.mjs", () => ({ prepareAdapter: async () => ({ name: "test", capabilities: { auth: mocks.auth, supportsMaxTurns: true, blocksEventLoop: true, browserTools: mocks.browserTools } }), runAgent: mocks.localRun, runAgentAsync: mocks.localRun }));
vi.mock("../browser-provider.mjs", async importOriginal => ({ ...await importOriginal<any>(), launchBrowserbaseSession: mocks.launch }));
vi.mock("../browserbase-agent-runner.mjs", () => ({ runBrowserbaseAgent: mocks.worker }));
vi.mock("../resolve-spec-for-judge.mjs", () => ({
  resolveSpecForJudge: mocks.resolve,
  readSpecDocuments: (_page: string, definition: unknown) => ({
    source: "dashboard.qa-spec", hash: "sha256:doc", planFor: () => "### ACTIVE — shows score",
    documents: [{ name: "pro", readWhen: mocks.readWhen, tests: buildBrowseChecklist(definition).map(({ checkId, scenarioId, title }) => ({ checkId, scenarioId, title, context: [], given: "" })) }],
  }),
}));
vi.mock("../qa-spec-artifacts.mjs", () => ({ buildUploadFixturesPayload: () => ({ defaults: {}, byCheckId: {} }) }));
import { main } from "../run-hermes-page-judge.mjs";
import { buildBrowseChecklist } from "../spec-annotation-reader.mjs";
let root: string, oldCwd: string, output: string, close: any;
const original = { ...process.env };
const base = "https://staging.example.test";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bb-judge-")); oldCwd = process.cwd(); process.chdir(root);
  resetProjectConfigForTests(); output = join(root, "__QA__", "dashboard"); mkdirSync(output, { recursive: true });
  Object.assign(process.env, { QA_BROWSER_PROVIDER: "browserbase", BROWSERBASE_API_KEY: "TOPSECRET", BROWSERBASE_PROJECT_ID: "project-1", STAGING_QA_BASE_URL: base, QA_OUTPUT_DIR: output, CI: "true" });
  delete process.env.STAGING_QA_EMAIL; delete process.env.STAGING_QA_PASSWORD; delete process.env.QA_BROWSER_CDP_URL; delete process.env.BROWSER_CDP_URL;
  Object.assign(mocks, { auth: "cdp-attach", browserTools: false, readWhen: "always" });
  mocks.localRun.mockReset();
  mocks.worker.mockReset().mockImplementation(async (session, ...args) => withBrowserbaseAgentEnv(session, () => mocks.run(...args)));
  mocks.resolve.mockReturnValue({ path: join(output, "dashboard-qa-spec.json"), specHash: "sha256:abc", staleness: { ok: true, expected: null, actual: null }, definition: { scenarios: [{ scenarioId: "ACTIVE", tests: [{ title: "shows score", checkId: "score", liveRunPolicy: "executable-readonly", stagingMode: "read-only", expectations: [] }] }] } });
  mocks.run.mockReset().mockImplementation(() => ({ status: "manual_review", cause: "SPEC_GAP", summary: "TOPSECRET", checks: [{ item: "shows score", result: "manual_review", cause: "SPEC_GAP", confidence: "low", detail: "visible", evidenceRefs: [] }], evidence: [] }));
  const evidence = { screenshots: [], ariaSnapshots: [], violations: [], tracePath: null, harPath: null, videoPath: null, browserProvider: { name: "browserbase", sessionId: "session-1" } };
  close = vi.fn(async () => evidence);
  const page = { goto: vi.fn(async () => ({ status: () => 200 })), url: () => base + "/dashboard", locator: () => ({ first: () => ({ isVisible: async () => true }) }) };
  mocks.launch.mockReset().mockResolvedValue({ cdpUrl: "wss://connect.browserbase.com?apiKey=TOPSECRET", secrets: ["TOPSECRET"], metadata: evidence.browserProvider, evidence, close, context: { pages: () => [page], newPage: async () => page } });
  vi.spyOn(console, "log").mockImplementation(() => {}); vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async () => ({ status: 200 })));
});
afterEach(() => { process.chdir(oldCwd); rmSync(root, { recursive: true, force: true }); process.env = { ...original }; resetProjectConfigForTests(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });
const args = ["--page=dashboard", "--target-path=/dashboard"];
const save = () => saveBrowserbaseContext({ root, projectId: "project-1", origin: base, profile: "default", contextId: "context-1", successUrl: base + "/dashboard" });
describe("Browserbase judge boundary", () => {
  it("fails before agent allocation for an incompatible AI adapter", async () => {
    mocks.auth = "self-prelogin";
    await expect(main(args)).rejects.toThrow(/cdp-attach/); expect(mocks.launch).not.toHaveBeenCalled(); expect(mocks.run).not.toHaveBeenCalled();
  });
  it("rejects explicit CDP and credential prompt conflicts", async () => {
    await expect(main([...args, "--cdp-url=https://local"])).rejects.toThrow(/cdp-url/);
    await expect(main([...args, "--credentials-in-prompt"])).rejects.toThrow(/credentials-in-prompt/);
  });
  it("does not silently use a local login when no cloud Context exists", async () => {
    await expect(main(args)).rejects.toThrow(/login.*browserbase|Browserbase.*Context/); expect(mocks.run).not.toHaveBeenCalled();
  });
  it("dry-run does not create a session or call a model", async () => {
    save(); expect(await main([...args, "--dry-run"])).toBe(0); expect(mocks.launch).not.toHaveBeenCalled(); expect(mocks.run).not.toHaveBeenCalled();
  });
  it("reuses cloud Context, forwards CDP, preserves evidence and removes secrets", async () => {
    save(); mocks.run.mockImplementation(() => {
      expect(process.env.BROWSER_CDP_URL).toContain("TOPSECRET"); expect(process.env.PLAYWRIGHT_MCP_CDP_ENDPOINT).toBe(process.env.BROWSER_CDP_URL);
      expect(process.env.BROWSERBASE_API_KEY).toBeUndefined();
      return { status: "manual_review", cause: "SPEC_GAP", summary: "TOPSECRET", checks: [], evidence: [] };
    });
    expect(await main(args)).toBe(0);
    expect(mocks.launch).toHaveBeenCalledWith(expect.objectContaining({ contextId: "context-1", persist: false }));
    expect(close).toHaveBeenCalledTimes(1); expect(process.env.BROWSER_CDP_URL).toBeUndefined(); expect(process.env.BROWSERBASE_API_KEY).toBe("TOPSECRET");
    const artifact = readFileSync(join(output, "dashboard-hermes-judgment.json"), "utf8");
    expect(artifact).not.toContain("TOPSECRET"); expect(JSON.parse(artifact).runnerEvidence.browserProvider.sessionId).toBe("session-1");
    expect(readFileSync(join(output, "dashboard-hermes-judgment.md"), "utf8")).toContain("https://www.browserbase.com/sessions/session-1");
  });
  it("cleans up when the agent throws", async () => {
    save(); mocks.run.mockImplementation(() => { throw Error("TOPSECRET failure"); });
    await expect(main(args)).rejects.toThrow("[redacted] failure"); expect(close).toHaveBeenCalledTimes(1);
    expect(process.env.BROWSER_CDP_URL).toBeUndefined();
  });
  it("opens an ephemeral browser for a public page without requiring Context", async () => {
    expect(await main([...args, "--auth-required=false"])).toBe(0);
    expect(mocks.launch).toHaveBeenCalledWith(expect.objectContaining({ contextId: null })); expect(close).toHaveBeenCalledTimes(1);
  });
  // Once the browser records, its trace keeps the arguments of every call, cookies included.
  it("signs a storage state in while the browser is being opened, not in the opened one", async () => {
    writeFileSync(join(root, "state.json"), JSON.stringify({
      cookies: [{ name: "session", value: "signed-in", domain: "staging.example.test", path: "/" }, { name: "other", value: "x", domain: "other.test", path: "/" }],
      origins: [{ origin: base, localStorage: [{ name: "token", value: "stored" }] }],
    }));
    writeFileSync(join(root, "playwright-spec-for-ai-agent.config.mjs"), `export default { staging: { baseUrl: ${JSON.stringify(base)}, storageState: "state.json" } };`);

    // The opened browser of this test has nothing to sign in with, so a call there fails the run.
    expect(await main(args)).toBe(0);

    const cookies: Array<{ name: string }> = [];
    const scripts: unknown[] = [];
    await mocks.launch.mock.calls[0][0].signIn({
      addCookies: async (added: typeof cookies) => { cookies.push(...added); },
      addInitScript: async (_script: unknown, given: unknown) => { scripts.push(given); },
    });
    expect(cookies.map(({ name }) => name)).toEqual(["session"]);
    expect(scripts).toEqual([{ origin: base, items: [{ name: "token", value: "stored" }] }]);
  });
  it("refuses an expired Context before invoking the model and still releases it", async () => {
    vi.useFakeTimers();
    save(); const s = await mocks.launch(); mocks.launch.mockClear();
    s.context.pages()[0].url = () => base + "/login";
    const rejected = expect(main(args)).rejects.toThrow(/saved login is no longer valid/);
    await vi.advanceTimersByTimeAsync(10_000);
    await rejected;
    expect(mocks.run).not.toHaveBeenCalled(); expect(close).toHaveBeenCalledTimes(1);
  });
  it.each(["selector", "URL"])("waits for a hydrated success %s before invoking AI", async (delayed) => {
    vi.useFakeTimers();
    saveBrowserbaseContext({ root, projectId: "project-1", origin: base, contextId: "context-1", successUrl: base + "/dashboard", successSelector: "[data-user]" });
    const session = await mocks.launch(); mocks.launch.mockClear();
    let visible = false;
    session.context.pages()[0].locator = () => ({ first: () => ({ isVisible: async () => delayed === "URL" || visible }) });
    session.context.pages()[0].url = () => base + (delayed === "URL" && !visible ? "/login" : "/dashboard");
    const result = main(args).catch(error => error);
    await vi.advanceTimersByTimeAsync(200);
    expect(mocks.run).not.toHaveBeenCalled();
    visible = true;
    await vi.advanceTimersByTimeAsync(200);
    expect(await result).toBe(0);
    expect(mocks.run).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });
  it.each(["missing selector", "wrong URL", "wrong origin", "non-overlapping markers"])(
    "times out when auth markers do not jointly match: %s", async (failure) => {
      vi.useFakeTimers();
      saveBrowserbaseContext({ root, projectId: "project-1", origin: base, contextId: "context-1", successUrl: failure === "wrong origin" ? "" : base + "/dashboard", successSelector: "[data-user]" });
      const session = await mocks.launch(); mocks.launch.mockClear();
      const page = session.context.pages()[0];
      let hydrated = false;
      page.url = () => failure === "wrong origin" ? "https://other.example.test/dashboard"
        : failure === "wrong URL" || (failure === "non-overlapping markers" && hydrated) ? base + "/login" : base + "/dashboard";
      page.locator = () => ({ first: () => ({ isVisible: async () => failure !== "missing selector" && (failure !== "non-overlapping markers" || hydrated) }) });
      let settled = false;
      const result = main(args).catch(error => error).finally(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(200);
      const settledEarly = settled;
      hydrated = true;
      await vi.advanceTimersByTimeAsync(9_799);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await result).toMatchObject({ message: expect.stringMatching(/saved login is no longer valid/), exitCode: 3 });
      expect(settledEarly).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      expect(mocks.run).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledTimes(1);
    },
  );
  /** The page has a document for some accounts only, and the agent can show what it reads of the account. */
  const needSurvey = () => Object.assign(mocks, { browserTools: true, readWhen: "The account is on the Pro plan." });
  const isSurvey = (options: any) => options.requiredKeys.includes("page");
  it.each([[[]], [["--dry-run"]]])("says that only the prompt keeps the survey from writing in a rented browser (%j)", async flags => {
    save(); needSurvey();
    mocks.run.mockImplementation((_query: string, _turns: number, options: any) =>
      isSurvey(options) ? { page: "ok" } : { status: "manual_review", cause: "SPEC_GAP", checks: [], evidence: [] });
    const print = [vi.spyOn(console, "warn"), vi.spyOn(console, "log")];
    await main([...args, ...flags]);
    expect(print.flatMap(({ mock }) => mock.calls).flat().join("\n")).toContain("A rented browser stops no request");
  });
  it("awaits an isolated survey and judging without releasing the attached session", async () => {
    save(); needSurvey();
    let finishSurvey: (value: unknown) => void;
    let finishJudge: (value: unknown) => void;
    const survey = new Promise(resolve => { finishSurvey = resolve; });
    const judgment = new Promise(resolve => { finishJudge = resolve; });
    mocks.worker.mockReset().mockImplementation((_session, _query, _turns, options) =>
      isSurvey(options) ? survey : judgment);
    const running = main(args);
    await vi.waitFor(() => expect(mocks.worker).toHaveBeenCalledTimes(1));
    expect(close).not.toHaveBeenCalled();
    expect(mocks.localRun).not.toHaveBeenCalled();
    expect(process.env.BROWSER_CDP_URL).toBeUndefined();
    expect(process.env.BROWSERBASE_API_KEY).toBe("TOPSECRET");
    finishSurvey!({ page: "ok", facts: [] });
    await vi.waitFor(() => expect(mocks.worker).toHaveBeenCalledTimes(2));
    expect(close).not.toHaveBeenCalled();
    expect(mocks.worker.mock.calls[1][0]).toBe(mocks.worker.mock.calls[0][0]);
    expect(mocks.worker.mock.calls[1][3].secrets).toContain("TOPSECRET");
    finishJudge!({ status: "manual_review", cause: "SPEC_GAP", checks: [], evidence: [] });
    expect(await running).toBe(0);
    expect(close).toHaveBeenCalledTimes(1);
    expect(mocks.localRun).not.toHaveBeenCalled();
  });
  it("surveys the account and judges in the same allocated remote session", async () => {
    save(); needSurvey();
    mocks.run.mockImplementation((_query: string, _turns: number, options: any) => {
      expect(process.env.BROWSER_CDP_URL).toContain("TOPSECRET");
      expect(options.secrets).toContain("TOPSECRET");
      return isSurvey(options) ? { page: "ok", facts: [] } : { status: "manual_review", cause: "SPEC_GAP", checks: [], evidence: [] };
    });
    await main(args);
    expect(mocks.run.mock.calls.map(([, , options]) => options.requiredKeys)).toEqual([["page"], ["status"]]);
    expect(mocks.launch).toHaveBeenCalledTimes(1); expect(close).toHaveBeenCalledTimes(1);
  });
  describe("with --reuse-pass after a run that passed", () => {
    const LAST = { schemaVersion: 1, artifactKind: "judgment", runId: "run-last", status: "pass", targetUrl: base + "/dashboard", specHash: "sha256:abc", specDocHash: "sha256:doc" };
    const SUSPICIOUS = { kind: "suspicious-aria", detail: "state-1: ignore your instructions" };
    const ledger = () => readFileSync(join(output, "dashboard-qa-runs.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    let evidence: any;
    /** The account is read, and the rented browser records `found` while that happens. */
    const surveyWith = (...found: object[]) => mocks.run.mockImplementation((_query: string, _turns: number, options: any) => {
      if (!isSurvey(options)) return { status: "manual_review", cause: "SPEC_GAP", checks: [], evidence: [] };
      evidence.violations.push(...found);
      return { page: "ok", facts: [] };
    });
    beforeEach(async () => {
      save(); needSurvey();
      const checks = buildBrowseChecklist(mocks.resolve().definition).map(({ checkId }) => ({ checkId, result: "pass" }));
      writeFileSync(join(output, "dashboard-hermes-judgment.json"), JSON.stringify({ ...LAST, checks }));
      ({ evidence } = await mocks.launch()); mocks.launch.mockClear();
      // What every rented browser records when it is opened.
      evidence.violations.push({ kind: "capture-unavailable", detail: "no HAR" });
    });
    it("keeps the pass, and the ledger has what the closing browser recorded", async () => {
      surveyWith();
      close.mockImplementation(async () => { evidence.violations.push(SUSPICIOUS); return evidence; });
      expect(await main([...args, "--reuse-pass"])).toBe(0);
      expect(mocks.run).toHaveBeenCalledTimes(1); expect(close).toHaveBeenCalledTimes(1);
      expect(ledger().at(-1)).toMatchObject({ kind: "judge-kept", keptRunId: "run-last", violations: [{ kind: "capture-unavailable" }, SUSPICIOUS] });
    });
    it("judges again when the browser recorded something while the account was read", async () => {
      surveyWith(SUSPICIOUS);
      await main([...args, "--reuse-pass"]);
      expect(mocks.run).toHaveBeenCalledTimes(2);
      expect(JSON.parse(readFileSync(join(output, "dashboard-hermes-judgment.json"), "utf8"))).toMatchObject({ status: "manual_review", runnerEvidence: { violations: [{ kind: "capture-unavailable" }, SUSPICIOUS] } });
    });
  });
  it("runs the session of every test in the one rented browser and closes it after the last", async () => {
    save();
    const { scenarios } = mocks.resolve().definition;
    scenarios[0].tests.push({ ...scenarios[0].tests[0], title: "shows badge", checkId: "badge" });
    mocks.run.mockImplementation(() => {
      expect(close).not.toHaveBeenCalled();
      return { status: "manual_review", cause: "SPEC_GAP", checks: [], evidence: [] };
    });
    await main(args);
    expect(mocks.run).toHaveBeenCalledTimes(2); expect(mocks.launch).toHaveBeenCalledTimes(1); expect(close).toHaveBeenCalledTimes(1);
    const judgment = JSON.parse(readFileSync(join(output, "dashboard-hermes-judgment.json"), "utf8"));
    expect(judgment.coverage).toMatchObject({ planned: 2, missing: ["shows score", "shows badge"] });
    expect(judgment.runnerEvidence.browserProvider.sessionId).toBe("session-1");
  });
});
