import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  runInProcess: vi.fn(),
  runInChild: vi.fn(),
  launch: vi.fn(),
  connect: vi.fn(),
  startTools: vi.fn(),
  closeTools: vi.fn(),
  seedProfile: vi.fn(),
  storageStatePath: null as string | null,
}));

vi.mock("../ai-agent-adapter.mjs", () => ({ runAgentAsync: mocks.runInProcess }));
vi.mock("../browserbase-agent-runner.mjs", () => ({ runBrowserbaseAgent: mocks.runInChild }));
vi.mock("../qa-browser-session.mjs", () => ({
  launchAuthenticatedBrowser: mocks.launch,
  connectExistingBrowser: mocks.connect,
}));
vi.mock("../qa-browser-tools.mjs", async importOriginal => ({
  ...(await importOriginal<typeof import("../qa-browser-tools.mjs")>()),
  startQaBrowserTools: mocks.startTools,
}));
vi.mock("../hermes-qa-project-config.mjs", async importOriginal => ({
  ...(await importOriginal<typeof import("../hermes-qa-project-config.mjs")>()),
  getStorageStatePath: () => mocks.storageStatePath,
}));
vi.mock("../qa-session-seed.mjs", () => ({
  cookiesForOrigin: (cookies: unknown[]) => cookies,
  readStorageState: () => ({ cookies: [{ name: "session" }], origins: [] }),
  seedProfileSession: mocks.seedProfile,
  seedAsideSession: vi.fn(),
}));

import { capturesPages, createAdapterLogin, runAgentInBrowser, untilStopped, usesBrowserTools } from "../judge-agent-session.mjs";

const ORIGIN = "https://staging.test";
/** A CLI that reaches the runner's checkpoint tools, such as Hermes or Claude. */
const TOOL_CLI = { auth: "cdp-attach", blocksEventLoop: true, browserTools: true };
/** A CLI that uses the runner's browser but freezes the runner while it works. */
const PLAIN_CLI = { auth: "cdp-attach", blocksEventLoop: true, browserTools: false };

let dir: string;
let events: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "judge-session-"));
  events = [];
  mocks.storageStatePath = null;
  mocks.seedProfile.mockReset().mockResolvedValue({ cookies: 1 });
  mocks.connect.mockReset().mockResolvedValue(browser());
  mocks.launch.mockReset().mockImplementation(async () => browser());
  mocks.closeTools.mockReset().mockImplementation(async () => { events.push("tools closed"); });
  mocks.startTools.mockReset().mockResolvedValue({ url: "http://127.0.0.1:1/", token: "tool-token", close: mocks.closeTools });
  mocks.runInProcess.mockReset().mockResolvedValue({ status: "pass" });
  mocks.runInChild.mockReset().mockResolvedValue({ status: "pass" });
  vi.stubEnv("BROWSER_CDP_URL", "http://operator");
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function browser(evidence: Record<string, unknown> = {}) {
  const record = { harPath: null, violations: [], ...evidence };
  return {
    cdpUrl: "http://127.0.0.1:9222",
    capture: vi.fn(),
    evidence: record,
    close: vi.fn(async () => { events.push("browser closed"); return record; }),
  };
}

function runFor(capabilities: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  return {
    page: "dashboard",
    targetUrl: `${ORIGIN}/dashboard`,
    paths: { evidenceDir: dir, videosDir: dir },
    adapter: { name: "any", capabilities },
    config: { authRequired: true },
    preauthenticated: true,
    allowedOrigins: [ORIGIN],
    attachUrl: "",
    ...overrides,
  };
}

function request(overrides: Record<string, unknown> = {}) {
  return {
    query: "the prompt",
    maxTurns: 20,
    label: "dashboard-run-1",
    readOnly: true,
    violations: [],
    plannedChecks: [{ checkId: "chk_a" }],
    options: { paths: {}, secrets: ["pw"], requiredKeys: ["status"], mode: "browse" },
    ...overrides,
  };
}

const publicPage = { config: { authRequired: false }, preauthenticated: false };

describe("runAgentInBrowser as the browser a session gets", () => {
  it("to be a browser with a temporary profile and no login for a public page", async () => {
    mocks.storageStatePath = "/state.json";

    const { runnerEvidence } = await runAgentInBrowser(runFor(TOOL_CLI, publicPage), request());

    expect(mocks.launch).toHaveBeenCalledTimes(1);
    expect(mocks.launch.mock.calls[0][0]).toMatchObject({ temporaryProfile: true, sessionCookies: [] });
    expect(mocks.seedProfile).not.toHaveBeenCalled();
    expect(runnerEvidence).not.toBeNull();
  });

  it("to be the signed-in profile, with the project's cookies, for a page behind a login", async () => {
    mocks.storageStatePath = "/state.json";

    await runAgentInBrowser(runFor(TOOL_CLI), request());

    expect(mocks.launch.mock.calls[0][0]).toMatchObject({ temporaryProfile: false, sessionCookies: [{ name: "session" }] });
  });

  it("to be the operator's own browser when the run attaches to one", async () => {
    await runAgentInBrowser(runFor(TOOL_CLI, { attachUrl: "http://127.0.0.1:9333" }), request());

    // It records no HAR, so a write that is not stopped here is never seen.
    expect(mocks.connect).toHaveBeenCalledWith(expect.objectContaining({
      cdpUrl: "http://127.0.0.1:9333", allowedOrigins: [ORIGIN], blockMutations: true,
    }));
    expect(mocks.launch).not.toHaveBeenCalled();
  });

  it("to be named to the agent, so that an address from the operator's shell is never taken for it", async () => {
    const inProcess = { ...TOOL_CLI, blocksEventLoop: false };

    await runAgentInBrowser(runFor(inProcess), request());
    await runAgentInBrowser(runFor(inProcess, { preauthenticated: false }), request());

    expect(mocks.runInProcess.mock.calls.map(([, , options]) => options.cdpUrl)).toEqual(["http://127.0.0.1:9222", undefined]);
  });

  it.each([
    ["an adapter that brings its own browser", { auth: "self-prelogin", blocksEventLoop: true }, {}],
    ["a login the agent types itself", TOOL_CLI, { preauthenticated: false }],
  ])("to be no runner browser for %s", async (_case, capabilities, overrides) => {
    const { runnerEvidence } = await runAgentInBrowser(runFor(capabilities, overrides), request());

    expect(mocks.launch).not.toHaveBeenCalled();
    expect(mocks.runInProcess).toHaveBeenCalledTimes(1);
    expect(runnerEvidence).toBeNull();
  });
});

describe("runAgentInBrowser as a CLI that reaches the runner's checkpoint tools", () => {
  it.each([true, false])("to be a child process behind live request guards (read-only plan: %s)", async (readOnly) => {
    await runAgentInBrowser(runFor(TOOL_CLI), request({ readOnly }));

    expect(mocks.launch.mock.calls[0][0]).toMatchObject({ allowedOrigins: [ORIGIN], blockMutations: readOnly });
    expect(mocks.runInChild).toHaveBeenCalledTimes(1);
    expect(mocks.runInProcess).not.toHaveBeenCalled();
    const [, query, maxTurns, options] = mocks.runInChild.mock.calls[0];
    expect([query, maxTurns]).toEqual(["the prompt", 20]);
    expect(options.browserTools).toEqual({ url: "http://127.0.0.1:1/", token: "tool-token" });
    // Options travel over IPC, which refuses functions.
    expect(Object.values(options).some(value => typeof value === "function")).toBe(false);
    expect(events).toEqual(["tools closed", "browser closed"]);
  });

  it("to be the spec documents it may open, and a tool to open them", async () => {
    const documents = [{ name: "basic", text: "Given: the plan is Basic" }];

    await runAgentInBrowser(runFor(TOOL_CLI), request({ documents }));

    expect(mocks.startTools.mock.calls[0][0]).toMatchObject({ documents, plannedChecks: [{ checkId: "chk_a" }] });
    expect(mocks.runInChild.mock.calls[0][3].browserTools).toEqual({ url: "http://127.0.0.1:1/", token: "tool-token", servesDocuments: true });
  });
});

describe("the access an adapter gives the survey", () => {
  const anyBrowser = {};
  const rented = { cloud: true };
  const noLogin = { preauthenticated: false };

  it.each<[string, Record<string, unknown>, Record<string, unknown>, boolean, boolean]>([
    ["a CLI with the runner's tools", TOOL_CLI, anyBrowser, true, true],
    ["a CLI with the runner's tools in a rented browser", TOOL_CLI, rented, true, true],
    ["an adapter without those tools in the runner's browser", PLAIN_CLI, anyBrowser, false, true],
    ["an adapter without those tools in a rented browser", PLAIN_CLI, rented, false, false],
    ["a login the agent types itself", TOOL_CLI, noLogin, false, false],
    ["an adapter with a browser of its own", { auth: "self-prelogin" }, anyBrowser, false, false],
  ])("to be the right one for %s", (_case, capabilities, overrides, opens, captures) => {
    const run = runFor(capabilities, overrides);

    expect(usesBrowserTools(run)).toBe(opens);
    expect(capturesPages(run)).toBe(captures);
  });
});

describe("runAgentInBrowser as a CLI that freezes the runner while it works", () => {
  it("to be no live guard, and a write found in the recorded requests afterwards", async () => {
    const harPath = join(dir, "session.har");
    writeFileSync(harPath, JSON.stringify({ log: { entries: [{ request: { method: "POST", url: `${ORIGIN}/api/save` } }] } }));
    mocks.launch.mockResolvedValue(browser({ harPath }));

    const violations: Array<{ kind: string }> = [];

    await runAgentInBrowser(runFor(PLAIN_CLI), request({ violations }));

    expect(mocks.launch.mock.calls[0][0]).toMatchObject({ allowedOrigins: [], blockMutations: false });
    expect(violations.map(violation => violation.kind)).toEqual(["unexpected-mutation"]);
  });

  it("to be a browser that still knows which tabs belong to the site", async () => {
    await runAgentInBrowser(runFor(PLAIN_CLI), request());
    await runAgentInBrowser(runFor(PLAIN_CLI, { attachUrl: "http://127.0.0.1:9333" }), request());

    expect(mocks.launch.mock.calls[0][0]).toMatchObject({ allowedOrigins: [], siteOrigins: [ORIGIN] });
    expect(mocks.connect.mock.calls[0][0]).toMatchObject({ allowedOrigins: [], siteOrigins: [ORIGIN] });
  });

  it("to be the browser's address in the environment only while the agent runs", async () => {
    let seen: string | undefined;
    mocks.runInProcess.mockImplementation(async () => {
      seen = process.env.BROWSER_CDP_URL;
      throw new Error("agent died");
    });

    await expect(runAgentInBrowser(runFor(PLAIN_CLI), request())).rejects.toThrow("agent died");

    expect(seen).toBe("http://127.0.0.1:9222");
    expect(process.env.BROWSER_CDP_URL).toBe("http://operator");
    expect(events).toEqual(["browser closed"]);
  });
});

describe("runAgentInBrowser as a session in a browser the run rents", () => {
  it("to be that browser, left open for the next session", async () => {
    const remoteSession = { ...browser(), secrets: ["cloud-key"] };

    const outcome = await runAgentInBrowser(runFor(PLAIN_CLI), request({ remoteSession }));

    expect(mocks.launch).not.toHaveBeenCalled();
    expect(mocks.runInChild.mock.calls[0][3].secrets).toEqual(["pw", "cloud-key"]);
    expect(remoteSession.close).not.toHaveBeenCalled();
    expect(outcome.runnerEvidence).toBeNull();
  });

  it("to be the captures and uploads of this attempt, apart from those of an earlier one", async () => {
    const own = { checkpoints: [{ checkId: "chk_a", evidenceRefs: ["/e/2.yaml"] }], uploads: [] };
    mocks.startTools.mockResolvedValue({ url: "http://127.0.0.1:1/", token: "t", close: mocks.closeTools, ownEvidence: own });

    const outcome = await runAgentInBrowser(runFor(TOOL_CLI), request({ remoteSession: { ...browser(), secrets: [] } }));

    expect(outcome.ownEvidence).toBe(own);
  });
});

describe("untilStopped as a run that somebody stops", () => {
  it.each([["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]])("to be stopped by a %s that arrives while the last browser closes", async (name, exitCode) => {
    const run = untilStopped(runFor({ ...TOOL_CLI, blocksEventLoop: false }), async () => {
      process.emit(name as NodeJS.Signals, name as NodeJS.Signals);
      return "a verdict";
    });

    await expect(run).rejects.toMatchObject({ exitCode });
  });
});

describe("createAdapterLogin as a run whose adapter signs in its own browser", () => {
  const prelogin = vi.fn();
  const ownBrowser = () => runFor({ auth: "self-prelogin" }, {
    adapter: { name: "aside", capabilities: { auth: "self-prelogin" }, prelogin },
    config: { authRequired: true, baseUrl: ORIGIN, email: "qa@test", password: "pw" },
  });

  beforeEach(() => prelogin.mockReset());

  it("to be one sign-in for all sessions, and another after a session that failed", async () => {
    const login = createAdapterLogin(ownBrowser());

    await login.signedInFor(async () => "first");
    await login.signedInFor(async () => "second");
    expect(prelogin).toHaveBeenCalledTimes(1);

    await expect(login.signedInFor(async () => { throw new Error("lost"); })).rejects.toThrow("lost");
    await login.signedInFor(async () => "third");
    expect(prelogin).toHaveBeenCalledTimes(2);
  });

  it("to be no sign-in when the runner owns the browser", async () => {
    const run = { ...ownBrowser(), adapter: { name: "hermes", capabilities: TOOL_CLI, prelogin } };

    expect(await createAdapterLogin(run).signedInFor(async () => "ran")).toBe("ran");
    expect(prelogin).not.toHaveBeenCalled();
  });
});
