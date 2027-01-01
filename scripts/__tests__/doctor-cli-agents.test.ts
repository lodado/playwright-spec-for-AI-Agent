import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetProjectConfigForTests } from "../hermes-qa-project-config.mjs";
import { collectDoctorReport } from "../run-qa-doctor.mjs";

let root: string;

/** Puts a program on PATH that prints `says` and ends with `status`, whatever it is asked. */
function install(name: string, status: number, says = "") {
  writeFileSync(join(root, "bin", name), `#!/bin/sh\necho "${says}"\nexit ${status}\n`, { mode: 0o755 });
}

const installAgentBrowser = (version = "0.44.0") => install("agent-browser", 0, `agent-browser ${version}`);

/** The adapter's rows of the doctor table, as `name: status`. */
async function rows(adapter: string) {
  vi.stubEnv("QA_AI_ADAPTER", adapter);
  writeFileSync(join(root, "config.mjs"), `export default { root: ${JSON.stringify(root)} };\n`);
  const { checks } = await collectDoctorReport([`--config=${join(root, "config.mjs")}`, `--project-root=${root}`]);
  const own = ["adapter binary", "agent-browser", "adapter login", "codex sandbox", "adapter model"];
  return {
    statuses: Object.fromEntries(checks.filter(({ name }) => own.includes(name)).map(({ name, status }) => [name, status])),
    find: (name: string) => checks.find(check => check.name === name)!,
  };
}

beforeEach(() => {
  resetProjectConfigForTests();
  // A short name: a socket's whole path has to fit into about 100 bytes.
  root = mkdtempSync(join(tmpdir(), "doc-"));
  mkdirSync(join(root, "bin"));
  vi.stubEnv("PATH", [join(root, "bin"), "/usr/bin", "/bin"].join(":"));
  vi.stubEnv("TMPDIR", root);
  for (const name of ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "QA_CLAUDE_MODEL", "QA_CODEX_MODEL"]) vi.stubEnv(name, "");
});

afterEach(() => {
  resetProjectConfigForTests();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("doctor as a check of the claude adapter", () => {
  it("to be all green when both programs are installed and claude is signed in", async () => {
    install("claude", 0);
    installAgentBrowser();

    const { statuses, find } = await rows("claude");

    expect(statuses).toEqual({ "adapter binary": "pass", "agent-browser": "pass", "adapter login": "pass", "adapter model": "pass" });
    expect(find("adapter model").detail).toBe("sonnet");
  });

  it("to be a failed login with the way to sign in, unless a key is set", async () => {
    install("claude", 1);
    installAgentBrowser();

    expect((await rows("claude")).find("adapter login")).toMatchObject({ status: "fail", hint: expect.stringContaining("claude auth login") });

    vi.stubEnv("ANTHROPIC_API_KEY", "key-value");
    const withKey = (await rows("claude")).find("adapter login");
    expect(withKey).toMatchObject({ status: "pass", detail: "ANTHROPIC_API_KEY is set" });
  });

  it("to be two failures with install hints on a machine that has neither program", async () => {
    const { statuses, find } = await rows("claude");

    expect(statuses).toMatchObject({ "adapter binary": "fail", "agent-browser": "fail" });
    expect(statuses).not.toHaveProperty("adapter login");
    expect(find("agent-browser").hint).toContain("npm install -g agent-browser");
  });

  it("to be a failure with the way to update when agent-browser is one that a judge run refuses", async () => {
    install("claude", 0);
    installAgentBrowser("0.43.0");

    expect((await rows("claude")).find("agent-browser")).toMatchObject({
      status: "fail", detail: expect.stringContaining("0.43.0 is too old"), hint: expect.stringContaining("npm install -g agent-browser@latest"),
    });
  });
});

describe("doctor as a check of codex's sandbox", () => {
  it.each([
    ["holds", 10, "pass", "neither the home folder nor the network"],
    ["keeps the tools from starting", 11, "fail", "cannot start"],
    // A judge run refuses these too, so they are failures and not warnings.
    ["leaves the home folder open", 12, "fail", "home folder"],
    ["leaves the network open", 13, "fail", "network"],
    ["is unknown to this version of codex", 2, "fail", "could not be checked"],
  ])("to be told when it %s", async (_case, status, expected, detail) => {
    install("codex", status);
    installAgentBrowser();

    expect((await rows("codex")).find("codex sandbox")).toMatchObject({ status: expected, detail: expect.stringContaining(detail) });
  });
});
