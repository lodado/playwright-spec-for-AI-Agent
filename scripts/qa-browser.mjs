#!/usr/bin/env node
/**
 * The one browser command an AI CLI gets in a judge run: `agent-browser`, cut
 * down to using the page the runner already opened.
 *
 *   node qa-browser.mjs snapshot -i
 *   node qa-browser.mjs click @e3
 *
 * The runner's action policy decides what the browser may do. This script
 * closes the way around that policy: agent-browser's global flags would let a
 * caller start a second session with a policy, a browser or a profile of its
 * own, so any flag that is not listed here is refused.
 */
import { spawnSync } from "node:child_process";
import { delimiter, dirname } from "node:path";
import { pathToFileURL } from "node:url";

const COMMANDS = new Set([
  "open", "back", "forward", "reload",
  "snapshot", "get", "is", "find", "wait",
  "click", "dblclick", "fill", "type", "press", "keyboard",
  "select", "check", "uncheck", "hover", "focus",
  "scroll", "scrollintoview", "drag",
  "tab", "frame", "dialog", "set", "console", "errors",
]);

const FLAGS = new Set([
  "-i", "--interactive", "-c", "--compact", "-d", "--depth", "-s", "--selector", "-u", "--urls",
  "--text", "--url", "--load", "--state", "--timeout", "--name", "--exact", "--new-tab",
]);

const LOOKS_LIKE_FLAG = /^--?[a-z]/i;
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const WEB_ADDRESS = /^https?:\/\//i;

/**
 * All agent-browser gets to see of the environment. A proxy variable, which
 * Codex's sandbox and many shell profiles set, makes it start a browser of its
 * own instead of using the open one.
 */
const PASSED_ON = [
  "HOME", "TMPDIR", "LANG", "LC_ALL",
  "AGENT_BROWSER_SOCKET_DIR", "AGENT_BROWSER_SESSION", "AGENT_BROWSER_ACTION_POLICY",
  "AGENT_BROWSER_CONFIG", "AGENT_BROWSER_IDLE_TIMEOUT_MS",
];

/** Why this command line is refused, or null when it may run. */
export function refusalOf([command, ...args]) {
  // The runner's own check that this command starts where the agent works.
  if (command === "--version" && args.length === 0) return null;
  if (!COMMANDS.has(command)) {
    // Not repeated: a command line can hold what a shell made of `$SOME_KEY`.
    return `unknown command. Use one of: ${[...COMMANDS].join(", ")}.`;
  }
  const flag = args.find(arg => LOOKS_LIKE_FLAG.test(arg) && !FLAGS.has(arg.split("=")[0]));
  if (flag) return `the option ${flag} is not available here.`;
  const opensPage = command === "open" || command === "tab";
  const address = opensPage && args.find(arg => HAS_SCHEME.test(arg) && !WEB_ADDRESS.test(arg));
  if (address) return `only http and https addresses can be opened, not ${address}.`;
  return null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const refusal = refusalOf(args);
  if (refusal) {
    console.error(`qa-browser: ${refusal}`);
    process.exit(2);
  }
  // Not looked up on PATH: a login shell can put a folder first that a sandbox
  // refuses, and Node ends its search there with EPERM.
  const program = process.env.QA_AGENT_BROWSER || "agent-browser";
  const { status, error } = spawnSync(program, args, {
    stdio: "inherit",
    env: {
      ...Object.fromEntries(PASSED_ON.filter(name => process.env[name]).map(name => [name, process.env[name]])),
      PATH: [dirname(process.execPath), dirname(program), "/usr/bin", "/bin"].join(delimiter),
    },
  });
  if (error) console.error(`qa-browser: ${error.message}`);
  process.exit(status ?? 1);
}
