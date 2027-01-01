import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentBrowserProblem } from "../agent-workspace.mjs";
import { describeAdapter, runAgentAsync } from "../ai-agent-adapter.mjs";
import { closedInside, installRoot, probeCodexSandbox } from "../codex-runner.mjs";
import { servesQaBrowserTools } from "../qa-browser-tools.mjs";
import { refusalOf } from "../qa-browser.mjs";
import { installFakeClis } from "./fake-ai-cli.mjs";

const scripts = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CDP = "http://127.0.0.1:9222";
const BROWSE = { mode: "browse", cdpUrl: CDP, browserTools: { url: "http://127.0.0.1:1/", token: "tool-token" } };
const CLIS = ["claude", "codex"] as const;

type Endings = Parameters<typeof installFakeClis>[0];
let fake: ReturnType<typeof installFakeClis>;
const installed: Array<typeof fake> = [];

/** Puts the fake programs on PATH and selects the adapter. */
function use(adapter: string, endings: Endings = {}, sandbox?: Parameters<typeof installFakeClis>[1]) {
  fake = installFakeClis(endings, sandbox);
  installed.push(fake);
  for (const [name, value] of Object.entries(fake.env)) vi.stubEnv(name, value);
  vi.stubEnv("QA_AI_ADAPTER", adapter);
}

/** The value after a flag. */
const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];
/** Codex's `-c key=value` settings. */
const settings = (args: string[]) =>
  Object.fromEntries(args.flatMap((arg, i) => (args[i - 1] === "-c" ? [[arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)]] : [])));

beforeEach(() => {
  vi.stubEnv("BROWSER_CDP_URL", "http://operators-own-browser:9222");
  vi.stubEnv("ANTHROPIC_API_KEY", "anthropic-key-value");
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "aws-secret-value");
  vi.stubEnv("QA_CLAUDE_MODEL", "");
  vi.stubEnv("QA_CODEX_MODEL", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const clis of installed.splice(0)) clis.remove();
});

describe.each(CLIS)("the %s adapter as the agent of any stage", (cli) => {
  it("to be the runner's browser, with checkpoint tools and live request guards", () => {
    const { capabilities } = describeAdapter(cli);
    expect(capabilities).toMatchObject({ auth: "cdp-attach", blocksEventLoop: false, supportsMaxTurns: false });
    expect(servesQaBrowserTools({ capabilities })).toBe(true);
  });

  it("to be the parsed answer, with the prompt on stdin and never in the arguments", async () => {
    use(cli);

    expect(await runAgentAsync("SECRET PROMPT", null, {})).toMatchObject({ status: "pass", source: cli });

    const { args, stdin } = fake.call(cli);
    expect(stdin).toBe("SECRET PROMPT");
    expect(args.join(" ")).not.toContain("SECRET PROMPT");
  });

  it("to be a clean environment: no secret of the operator, no address of the browser", async () => {
    use(cli);

    await runAgentAsync("q", null, BROWSE);

    const { env, cwd } = fake.call(cli);
    expect(env).not.toHaveProperty("AWS_SECRET_ACCESS_KEY");
    expect(env).not.toHaveProperty("BROWSER_CDP_URL");
    expect(env.QA_BROWSER_TOOLS_TOKEN).toBe("tool-token");
    expect(env.ANTHROPIC_API_KEY).toBe(cli === "claude" ? "anthropic-key-value" : undefined);
    expect(cwd.startsWith(fake.env.TMPDIR)).toBe(true);
  });

  it("to be told where agent-browser is, because a sandboxed login shell may not find it", async () => {
    use(cli);

    await runAgentAsync("q", null, BROWSE);

    expect(fake.call(cli).env.QA_AGENT_BROWSER).toBe(join(fake.env.PATH.split(":")[0], "agent-browser"));
  });

  it("to be served by the runner's checkpoint server through a file", async () => {
    use(cli, { [cli]: "take a checkpoint" });
    const asked: string[] = [];
    const server = createServer((request, response) => {
      asked.push(`${request.headers.host} ${request.headers.authorization}`);
      response.end(JSON.stringify({ evidenceRefs: ["shot.png"] }));
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;

    const { summary } = await runAgentAsync("q", null, { ...BROWSE, browserTools: { url: `http://127.0.0.1:${port}/`, token: "tool-token" } });
    server.close();

    expect(summary).toBe("shot.png");
    expect(asked).toEqual([`127.0.0.1:${port} Bearer tool-token`]);
    expect(fake.leftovers().folders).toEqual([]);
  });

  it("to be no browser at all in a text stage, even when one is open", async () => {
    use(cli);

    await runAgentAsync("q", null, { mode: "text-only" });

    expect(fake.wasCalled("agent-browser")).toBe(false);
    expect(fake.call(cli).stdin).toBe("q");
  });

  it("to be attached to the runner's browser and no other", async () => {
    use(cli);

    await runAgentAsync("q", null, BROWSE);

    const attached = fake.call("agent-browser");
    expect(attached.cdp).toBe(CDP);
    // The address of a rented browser holds a key, and arguments show in `ps`.
    expect(attached.args.join(" ")).not.toContain(CDP);
    expect(attached.policy.allow).toContain("launch");
    const { policy, stdin } = fake.call(cli);
    expect(policy.default).toBe("deny");
    expect(policy.allow).toContain("click");
    for (const action of ["launch", "upload", "download", "evaluate", "screenshot", "pdf", "cookies_get", "state_save", "storage_get", "route", "device", "offline", "headers"]) {
      expect(policy.allow).not.toContain(action);
    }
    expect(stdin).toContain(`"${join(scripts, "qa-browser.mjs")}"`);
    expect(stdin).toContain(`"${join(scripts, "qa-checkpoint.mjs")}"`);
  });

  it("to be told only commands that the browser script accepts, and how to see where a link leads", async () => {
    use(cli);

    await runAgentAsync("q", null, BROWSE);

    const named = fake.call(cli).stdin.match(/^Commands: (.*)$/m)![1].split(" | ").map(command => command.replace(/ \(.*\)$/, ""));
    expect(named.filter(command => refusalOf(command.split(" ")))).toEqual([]);
    expect(named).toContain("get attr @eN href");
    // agent-browser refuses to press what a fixed bar covers, and suggests to use the bar instead.
    expect(named).toContain("scrollintoview @eN");
  });

  it("to be able to look at the page as a narrow, a wide and a dark one, and to measure what is on it", async () => {
    use(cli);

    await runAgentAsync("q", null, BROWSE);

    const { policy, stdin } = fake.call(cli);
    // What agent-browser calls the action of each command, as its own refusal names it.
    for (const [command, action] of [["set viewport 320 720", "viewport"], ["set media dark", "emulatemedia"], ['get box "header img"', "boundingbox"]]) {
      expect(stdin.match(/^Commands: .*$/m)![0]).toContain(` | ${command} `);
      expect(policy.allow).toContain(action);
    }
  });

  it.each([
    ["is not installed", { [cli]: null }, { exitCode: 3, lasting: true }, "command not found", /sign in with/],
    ["gives an answer that is not JSON", { [cli]: "not json" }, { exitCode: 4, lasting: false }, "did not return valid JSON", /./],
    ["fails", { [cli]: "crash" }, { exitCode: 3, lasting: false }, "failed (exit 7): boom", /^$/],
  ])("to be the right exit code, and worth another attempt or not, when the CLI %s", async (_case, endings, outcome, message, hint) => {
    use(cli, endings);
    const paths = { hermesRawOutput: join(fake.env.TMPDIR, "..", "raw.txt") };

    const error = await runAgentAsync("q", null, { paths }).then(() => null, (cause: unknown) => cause);

    expect(error).toMatchObject({ ...outcome, message: expect.stringContaining(message), hint: expect.stringMatching(hint) });
  });
});

describe("the example that has Codex drive agent-browser under the exec adapter", () => {
  const EXAMPLE = resolve(scripts, "../examples/exec-codex-agent-browser.sh");
  const ATTACHED = { BROWSER_CDP_URL: CDP };

  function run(endings: Endings, env: Record<string, string>) {
    fake = installFakeClis(endings);
    installed.push(fake);
    // Examples are copied, so this one runs without the files of its package.
    const wrapper = join(fake.env.TMPDIR, "..", "my-agent.sh");
    copyFileSync(EXAMPLE, wrapper);
    return spawnSync("bash", [wrapper], { input: "q", encoding: "utf8", env: { ...fake.env, HOME: fake.env.TMPDIR, ...env } });
  }

  it("to be an update hint, no model call, and nothing left, with an agent-browser that can miss a control", () => {
    const { status, stderr } = run({ agentBrowserVersion: "agent-browser 0.43.0" }, ATTACHED);

    expect(status).toBe(127);
    expect(stderr).toContain('"agent-browser 0.43.0"');
    expect(stderr).toContain("npm install -g agent-browser@latest");
    expect(fake.wasCalled("codex")).toBe(false);
    expect(fake.leftovers().folders).toEqual([]);
  });

  it.each([
    "agent-browser 0.9.0", "agent-browser 0.43.9", "agent-browser 0.44.0-beta.1", "agent-browser 0.44.0", "agent-browser 0.45.0-beta.1",
    "agent-browser 0.100.0", "agent-browser 1.0.0", "hello",
  ])("to be refused as the built-in adapters refuse it, or not: %s", agentBrowserVersion => {
    const isRefused = run({ agentBrowserVersion }, ATTACHED).status === 127;

    expect(isRefused).toBe(agentBrowserProblem(agentBrowserVersion) !== null);
  });

  it.each([
    ["without agent-browser, for a person to mend", { agentBrowser: null }, 127],
    ["with one that was killed, for another attempt", { agentBrowserVersion: null }, 137],
  ])("to be no model call %s", (_case, endings, exitCode) => {
    expect(run(endings, ATTACHED).status).toBe(exitCode);
    expect(fake.wasCalled("codex")).toBe(false);
  });

  it.each([
    ["with the first good one", "agent-browser 0.44.0", ATTACHED, true],
    ["with any, in a stage without a browser", "agent-browser 0.43.0", {}, false],
  ])("to be the model's answer %s", (_case, agentBrowserVersion, env, browses) => {
    const { status, stdout } = run({ agentBrowserVersion }, env);

    expect({ status, stdout }).toEqual({ status: 0, stdout: '{"status":"pass","summary":"looked at the page"}' });
    expect(fake.call("codex").stdin.includes("BROWSER ACCESS")).toBe(browses);
    expect(fake.leftovers().folders).toEqual([]);
  });
});

describe("the claude adapter as a CLI that must not leave its limits", () => {
  it("to be only the runner's four scripts in a browser stage, whatever the operator's settings allow", async () => {
    use("claude");

    await runAgentAsync("q", null, BROWSE);

    const { args } = fake.call("claude");
    expect(after(args, "--setting-sources")).toBe("");
    expect(after(args, "--permission-prompts")).toBe("none");
    expect(args).toContain("--safe-mode");
    expect(args).toContain("--strict-mcp-config");
    expect(after(args, "--tools")).toBe("Bash");
    const allowed: string[] = args.slice(args.indexOf("--allowedTools") + 1);
    expect(allowed).toHaveLength(8);
    for (const rule of allowed) expect(rule).toMatch(/^Bash\(.*\/(qa-browser|qa-checkpoint|qa-upload-fixture|qa-read-document)\.mjs"? \*\)$/);
  });

  it("to be no tool at all in a text stage", async () => {
    use("claude");

    await runAgentAsync("q", null, {});

    const { args } = fake.call("claude");
    expect(after(args, "--tools")).toBe("");
    expect(args).not.toContain("--allowedTools");
  });

  it.each([["", "sonnet"], ["opus", "opus"]])("to be model %j -> %s", async (configured, used) => {
    use("claude");
    vi.stubEnv("QA_CLAUDE_MODEL", configured);

    const { agentMeta } = await runAgentAsync("q", null, {});

    expect(after(fake.call("claude").args, "--model")).toBe(used);
    expect(agentMeta).toMatchObject({ adapter: "claude", model: used });
  });

  it("to be no key in the files a run leaves", async () => {
    use("claude", { claude: "answer" });
    const raw = join(fake.env.TMPDIR, "..", "raw.txt");
    const query = join(fake.env.TMPDIR, "..", "query.txt");

    await runAgentAsync("key anthropic-key-value token tool-token at http://127.0.0.1:9222", null, {
      ...BROWSE, paths: { hermesQuery: query, hermesRawOutput: raw },
    });

    expect(readFileSync(query, "utf8")).toContain("key [redacted] token [redacted] at [redacted]");
    expect(existsSync(raw)).toBe(true);
  });
});

describe("the codex adapter as a CLI held by its sandbox", () => {
  it("to be a sandbox that reads its tools and writes its scratch folder, not the home folder", async () => {
    use("codex");

    await runAgentAsync("q", null, BROWSE);

    const { args, cwd, env } = fake.call("codex");
    const set = settings(args);
    expect(args.slice(0, 4)).toEqual(["exec", "--ignore-user-config", "--ephemeral", "--skip-git-repo-check"]);
    expect(after(args, "-C")).toBe(cwd);
    expect(args.at(-1)).toBe("-");
    expect(set.default_permissions).toBe('"qa"');
    expect(set.approval_policy).toBe('"never"');
    expect(set.web_search).toBe('"disabled"');
    const files = set["permissions.qa.filesystem"];
    expect(files).toContain('":workspace_roots"={"."="write"}');
    expect(files).toContain(`${JSON.stringify(env.AGENT_BROWSER_SOCKET_DIR)}="write"`);
    // agent-browser refuses to start when it cannot read the settings file it is given.
    expect(files).toContain(`${JSON.stringify(env.AGENT_BROWSER_CONFIG)}="read"`);
    expect(files).toContain(`${JSON.stringify(`${scripts}/`)}="read"`);
    expect(files).not.toContain(`${JSON.stringify(homedir())}=`);
    // The policy decides what the browser may do, so the agent must not rewrite it.
    expect(env.AGENT_BROWSER_ACTION_POLICY.startsWith(cwd)).toBe(false);
    expect(files).not.toContain("policy.json");
  });

  it("to be a sandbox whose only way out is the folder with the runner's sockets", async () => {
    use("codex");

    await runAgentAsync("q", null, BROWSE);

    const { args, env } = fake.call("codex");
    const set = settings(args);
    // Without the proxy feature, "enabled" opens every address, the browser's own port included.
    expect(set["features.network_proxy"]).toBe("true");
    expect(set["permissions.qa.network.unix_sockets"]).toBe(`{${JSON.stringify(env.AGENT_BROWSER_SOCKET_DIR)}="allow"}`);
    expect(set).not.toHaveProperty("permissions.qa.network.domains");
    expect(dirname(env.QA_BROWSER_TOOLS_SOCKET)).toBe(env.AGENT_BROWSER_SOCKET_DIR);
  });

  it.each([
    ["starts no tools", 11, "cannot start", true],
    ["shows the home folder", 12, "home folder", true],
    ["leaves the network open", 13, "network", true],
    ["closes the runner's sockets", 14, "cannot reach the runner's browser", true],
    // A check that took too long looks the same, and may end in time the next time.
    ["is unknown to this version of codex", 2, "could not be checked", false],
  ])("to be refused a browser, before any model call, when its sandbox %s", async (_case, status, message, lasting) => {
    use("codex", {}, status);

    await expect(runAgentAsync("q", null, BROWSE)).rejects.toMatchObject({
      exitCode: 3, message: expect.stringContaining(message), hint: expect.stringContaining("QA_AI_ADAPTER=claude"), lasting,
    });

    expect(fake.wasCalled("codex")).toBe(false);
    expect(fake.leftovers()).toEqual({ started: 0, folders: [], processes: [] });
  });

  it.each<[string, Array<"home" | "network" | "sockets">, string]>([
    ["nothing", [], "home readable"],
    ["the home folder only", ["home"], "network open"],
    ["the home folder and the network", ["home", "network"], "ok"],
    ["the runner's sockets as well, as Codex does on Linux", ["home", "network", "sockets"], "sockets closed"],
  ])("to be checked by really running commands in it: one that closes %s", async (_case, closes, found) => {
    use("codex", {}, closes);

    expect(await probeCodexSandbox()).toBe(found);
  });

  it("to be a sandbox without network and without writes in a text stage", async () => {
    use("codex");

    await runAgentAsync("q", null, {});

    const set = settings(fake.call("codex").args);
    expect(set["permissions.qa.filesystem"]).toBe('{":minimal"="read"}');
    expect(set["permissions.qa.network.enabled"]).toBe("false");
  });

  it.each([["", null], ["gpt-x", "gpt-x"]])("to be model %j -> %s", async (configured, used) => {
    use("codex");
    vi.stubEnv("QA_CODEX_MODEL", configured);

    const { agentMeta } = await runAgentAsync("q", null, {});

    const { args } = fake.call("codex");
    expect(args.includes("-m") ? after(args, "-m") : null).toBe(used);
    expect(agentMeta.model).toBe(used);
  });

  it.each([
    ["a version manager's node", "/home/me/.nvm/versions/node/v22/bin/node", "/home/me/.nvm/versions/node/v22"],
    ["Homebrew, whose programs share libraries", "/opt/homebrew/Cellar/node/22/bin/node", "/opt/homebrew"],
    ["a package without a bin folder", "/home/me/Library/pnpm/agent-browser", "/home/me/Library/pnpm"],
    ["a program in ~/.local/bin", "/home/me/.local/bin/agent-browser", "/home/me/.local/bin"],
    ["a program in ~/bin", "/home/me/bin/agent-browser", "/home/me/bin"],
    ["a program in /bin", "/bin/node", "/bin"],
  ])("to be a readable folder no wider than needed for %s", (_case, program, folder) => {
    expect(installRoot(program, "/home/me")).toBe(folder);
  });

  it("to be closed settings and data of a shared package folder, apart from the TLS settings node reads", () => {
    const prefix = mkdtempSync(join(tmpdir(), "prefix-"));
    for (const dir of ["bin", "etc/openssl@3", "etc/gnupg", "var"]) mkdirSync(join(prefix, dir), { recursive: true });
    try {
      expect(closedInside(prefix)).toEqual([
        [join(prefix, "etc"), "none"],
        [join(prefix, "var"), "none"],
        [join(prefix, "etc", "openssl@3"), "read"],
      ]);
      expect(closedInside(join(prefix, "bin"))).toEqual([]);
    } finally {
      rmSync(prefix, { recursive: true, force: true });
    }
  });
});

describe("a CLI run as something that leaves nothing behind", () => {
  it.each([
    ["an answer", "answer", undefined],
    ["an answer that is not JSON", "not json", 4],
    ["a crash", "crash", 3],
    ["a timeout", "hang", 3],
    ["a timeout the CLI does not react to", "hang and ignore SIGTERM", 3],
  ])("to be no process and no folder after %s", async (_case, ending, exitCode) => {
    use("claude", { claude: ending });
    if (ending.startsWith("hang")) vi.stubEnv("QA_AGENT_TIMEOUT_MS", "700");

    const error = await runAgentAsync("q", null, BROWSE).then(() => undefined, (cause: { exitCode: number }) => cause);

    expect(error?.exitCode).toBe(exitCode);
    if (ending.startsWith("hang")) expect(error).toMatchObject({ message: expect.stringContaining("timed out after 700ms") });
    expect(fake.leftovers()).toEqual({ started: 2, folders: [], processes: [] });
  });

  it("to be no process and no folder when the browser cannot be attached", async () => {
    use("claude", { agentBrowser: "refuses" });

    // The address of a rented browser holds a key, so the error must not repeat it.
    await expect(runAgentAsync("q", null, BROWSE)).rejects.toMatchObject({
      exitCode: 3, message: expect.stringContaining("cannot reach [redacted]"),
    });

    expect(fake.wasCalled("claude")).toBe(false);
    expect(fake.leftovers().folders).toEqual([]);
  });

  it("to be an install hint, and no model call, without agent-browser", async () => {
    use("claude", { agentBrowser: null });

    await expect(runAgentAsync("q", null, BROWSE)).rejects.toMatchObject({
      exitCode: 3, message: "agent-browser command not found.", hint: expect.stringContaining("npm install -g agent-browser"), lasting: true,
    });

    expect(fake.wasCalled("claude")).toBe(false);
  });

  it.each([
    ["the last one that misses a control on the window's edge", "agent-browser 0.43.0", "agent-browser 0.43.0 is too old"],
    ["one from before the first good release", "agent-browser 0.44.0-beta.1", "agent-browser 0.44.0-beta.1 is too old"],
    ["one that does not say its version", "hello", "does not say its version"],
  ])("to be an update hint, and no model call, with %s", async (_case, agentBrowserVersion, message) => {
    use("claude", { agentBrowserVersion });

    await expect(runAgentAsync("q", null, BROWSE)).rejects.toMatchObject({
      exitCode: 3, message: expect.stringContaining(message), hint: expect.stringContaining("npm install -g agent-browser@latest"), lasting: true,
    });

    expect(fake.wasCalled("claude")).toBe(false);
    expect(fake.leftovers()).toEqual({ started: 0, folders: [], processes: [] });
  });

  it("to be worth another attempt, when agent-browser was killed before it told its version", async () => {
    use("claude", { agentBrowserVersion: null });

    await expect(runAgentAsync("q", null, BROWSE)).rejects.toMatchObject({ exitCode: 3, message: expect.stringContaining("does not say its version"), lasting: false });

    expect(fake.wasCalled("claude")).toBe(false);
  });

  // Compared as text, 0.100.0 comes before 0.44.0.
  it.each(["agent-browser 0.44.0", "agent-browser 0.45.0-beta.1", "agent-browser 0.100.0", "agent-browser 1.0.0"])("to be a run with %s", async (agentBrowserVersion) => {
    use("claude", { agentBrowserVersion });

    expect(await runAgentAsync("q", null, BROWSE)).toMatchObject({ status: "pass" });
  });

  it("to be a clear error, and nothing left, when the temp folder's path is too long for a socket", async () => {
    use("claude");
    const long = join(fake.env.TMPDIR, "x".repeat(60));
    mkdirSync(long);
    vi.stubEnv("TMPDIR", long);

    await expect(runAgentAsync("q", null, BROWSE)).rejects.toMatchObject({ exitCode: 3, hint: expect.stringContaining("TMPDIR"), lasting: true });

    expect(readdirSync(long)).toEqual([]);
  });

  it("to be a refusal, and no model call, when the runner opened no browser", async () => {
    // An address in the operator's shell is a browser nobody guards.
    use("claude");

    await expect(runAgentAsync("q", null, { ...BROWSE, cdpUrl: undefined })).rejects.toMatchObject({ exitCode: 3, hint: expect.stringContaining("`login`"), lasting: true });

    expect(fake.wasCalled("claude")).toBe(false);
  });

  it.each([["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const)(
    "to be no process and no folder after %s, and exit %i",
    async (signal, exitCode) => {
      use("claude", { claude: "hang" });
      const source = `
        import { runMain } from ${JSON.stringify(join(scripts, "errors.mjs"))};
        import { runAgentAsync } from ${JSON.stringify(join(scripts, "ai-agent-adapter.mjs"))};
        await runMain(() => runAgentAsync("q", null, ${JSON.stringify(BROWSE)}));`;
      const run = spawn(process.execPath, ["--input-type=module", "-e", source], { stdio: "ignore", env: process.env });
      await vi.waitUntil(() => fake.leftovers().started === 2, { timeout: 10_000, interval: 20 });

      run.kill(signal);
      const code = await new Promise(done => run.on("close", done));

      expect(code).toBe(exitCode);
      expect(fake.leftovers()).toEqual({ started: 2, folders: [], processes: [] });
    }
  );
});
