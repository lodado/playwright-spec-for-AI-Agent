import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { refusalOf } from "../qa-browser.mjs";

let folder: string | undefined;
afterEach(() => {
  if (folder) rmSync(folder, { recursive: true, force: true });
  folder = undefined;
});

describe("qa-browser as an agent's way to use the open page", () => {
  it("to be the program the runner named, with node on its PATH, whatever PATH the agent's shell has", () => {
    folder = mkdtempSync(join(tmpdir(), "qa-browser-"));
    const program = join(folder, "agent-browser");
    writeFileSync(program, `#!/usr/bin/env node\nconsole.log("ran", process.argv.slice(2).join(" "));\n`, { mode: 0o755 });

    const { stdout, status } = spawnSync(process.execPath, [resolve("scripts/qa-browser.mjs"), "snapshot", "-i"], {
      encoding: "utf8", env: { PATH: "/nowhere", QA_AGENT_BROWSER: program },
    });

    expect({ stdout, status }).toEqual({ stdout: "ran snapshot -i\n", status: 0 });
  });

  it("to be the runner's settings only, because a proxy or a setting from the agent's shell asks for a new browser", () => {
    folder = mkdtempSync(join(tmpdir(), "qa-browser-"));
    const program = join(folder, "agent-browser");
    writeFileSync(program, `#!/usr/bin/env node\nconsole.log(JSON.stringify(process.env));\n`, { mode: 0o755 });
    const runners = { HOME: "/home/qa", AGENT_BROWSER_SOCKET_DIR: "/s", AGENT_BROWSER_SESSION: "qa", AGENT_BROWSER_ACTION_POLICY: "/p", AGENT_BROWSER_CONFIG: "/c", AGENT_BROWSER_IDLE_TIMEOUT_MS: "5" };

    const { stdout } = spawnSync(process.execPath, [resolve("scripts/qa-browser.mjs"), "snapshot"], {
      encoding: "utf8",
      env: { ...runners, QA_AGENT_BROWSER: program, HTTPS_PROXY: "http://p", all_proxy: "http://p", AGENT_BROWSER_PROXY: "http://p", AGENT_BROWSER_HEADED: "1" },
    });

    const seen = JSON.parse(stdout);
    expect(seen).toMatchObject(runners);
    expect(Object.keys(seen).filter(name => /proxy|HEADED/i.test(name))).toEqual([]);
  });

  it.each([
    "open https://staging.test/dashboard",
    "snapshot -i",
    "snapshot -i -c --depth=3",
    "click @e3",
    "fill @e4 -5",
    "wait --text Saved --timeout 2000",
    "find role button click --name Save --exact",
    "tab new https://staging.test/help",
    "tab 2",
    "set viewport 390 844",
  ])("to be allowed: %s", (line) => {
    expect(refusalOf(line.split(" "))).toBeNull();
  });

  it("to be allowed when the text to type only looks like an address", () => {
    expect(refusalOf(["fill", "@e1", "mailto:someone"])).toBeNull();
  });
});

describe("qa-browser as a way around the runner's action policy", () => {
  it.each([
    "snapshot --action-policy /tmp/mine.json",
    "snapshot --action-policy=/tmp/mine.json",
    "--session other snapshot",
    "open https://staging.test --session other",
    "open https://staging.test --profile Default",
    "open https://staging.test --executable-path /tmp/browser",
    "open https://staging.test --auto-connect",
    "snapshot --cdp 9222",
    "snapshot --config /tmp/mine.json",
    "open https://staging.test -p browserbase",
  ])("to be refused for its option: %s", (line) => {
    expect(refusalOf(line.split(" "))).toMatch(/is not available here|unknown command/);
  });

  it.each(["connect 9222", "close --all", "upload @e1 /etc/hosts", "screenshot a.png", "eval 1", "cookies get", "batch x", ""])(
    "to be refused as a command: %s",
    (line) => {
      expect(refusalOf(line.split(" "))).toContain("unknown command");
    }
  );

  it.each(["open file:///etc/hosts", "open chrome://settings", "open javascript:alert(1)", "tab new file:///etc/hosts"])(
    "to be refused for its address: %s",
    (line) => {
      expect(refusalOf(line.split(" "))).toContain("only http and https");
    }
  );
});

describe("qa-browser as a command line in which a shell has put a variable's value", () => {
  it.each([["an unknown command"], ["an option", "open"], ["an address", "open"]])("to be refused without a word of it, as %s", (what, ...before) => {
    const value = { "an unknown command": "sk-value", "an option": "-sk-value", "an address": "x:sk-value" }[what] ?? "";

    const refusal = refusalOf([...before, value]);

    expect(refusal).toEqual(expect.any(String));
    expect(refusal).not.toContain("sk-value");
  });

  it("to be refused when it would show a page where the home folder is", () => {
    expect(refusalOf(["fill", "@e1", join(homedir(), "notes")])).toContain("home folder");
  });
});

describe("qa-browser as a command started outside a run", () => {
  it("to be an error, not a program that a writable folder offers under the same name", () => {
    const { QA_AGENT_BROWSER: _unset, ...env } = process.env;

    const { status, stderr } = spawnSync(process.execPath, [resolve("scripts/qa-browser.mjs"), "snapshot"], { env, encoding: "utf8" });

    expect({ status, stderr }).toEqual({ status: 2, stderr: expect.stringContaining("QA_AGENT_BROWSER") });
  });
});
