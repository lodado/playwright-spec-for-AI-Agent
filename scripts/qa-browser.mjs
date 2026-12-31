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

/** Why this command line is refused, or null when it may run. */
export function refusalOf([command, ...args]) {
  if (!COMMANDS.has(command)) {
    return `unknown command ${JSON.stringify(command ?? "")}. Use one of: ${[...COMMANDS].join(", ")}.`;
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
  const { status, error } = spawnSync("agent-browser", args, { stdio: "inherit" });
  if (error) console.error(`qa-browser: ${error.message}`);
  process.exit(status ?? 1);
}
