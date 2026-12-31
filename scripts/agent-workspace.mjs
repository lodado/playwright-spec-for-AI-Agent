/**
 * The scratch space of one AI CLI run, and the only place that cleans up after
 * it. The CLI's working directory, agent-browser's sockets and its action
 * policy live here, and every process the run starts carries the path in its
 * environment, which is how `close` finds them.
 *
 * agent-browser keeps a daemon outside the CLI's process group, and may delete
 * its own pid file while the daemon still runs, so neither killing the group
 * nor reading pid files is enough to leave nothing behind.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EnvironmentError } from "./errors.mjs";

/**
 * What an agent may do with the page. Reading a page and using its controls is
 * the job; the rest is left out on purpose. Uploads go through the runner's
 * declared-fixture bridge, cookies and storage would hand the session's tokens
 * to the model, `evaluate` runs arbitrary code in the page, and screenshots,
 * PDFs and saved state write files wherever the caller asks.
 *
 * agent-browser treats an empty list as "allow everything".
 */
const PAGE_ACTIONS = [
  "navigate", "back", "forward", "reload",
  "snapshot", "title", "url", "count", "boundingbox", "styles", "gettext", "innerhtml", "inputvalue", "getattribute",
  "isvisible", "isenabled", "ischecked",
  "getbyrole", "getbytext", "getbylabel", "getbyplaceholder", "getbyalttext", "getbytitle", "getbytestid", "nth",
  "wait", "waitforloadstate", "waitforurl",
  "click", "dblclick", "fill", "type", "press", "keyboard", "select", "check", "uncheck", "hover", "focus",
  "scroll", "scrollintoview", "drag",
  "tab_list", "tab_new", "tab_switch", "frame", "mainframe", "dialog", "viewport", "console", "errors",
];

export const AGENT_BROWSER_HINT =
  "Install it with `npm install -g agent-browser`. The claude and codex adapters use it to work in the runner's browser.";

const ATTACH_TIMEOUT_MS = 30_000;
const STOP_GRACE_MS = 1_000;

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function signalAll(pids, signal) {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch { /* It ended by itself. */ }
  }
}

/** Blocks, because this also runs while the process is exiting. */
function waitUntilGone(pids, limitMs) {
  const deadline = Date.now() + limitMs;
  const idle = new Int32Array(new SharedArrayBuffer(4));
  while (pids.some(isAlive) && Date.now() < deadline) Atomics.wait(idle, 0, 0, 20);
}

/** Processes started with `marker` in their environment, wherever they moved to since. */
function processesCarrying(marker) {
  const { stdout } = spawnSync("ps", ["eww", "-axo", "pid=,command="], { encoding: "utf8", maxBuffer: 1 << 28 });
  return (stdout ?? "")
    .split("\n")
    .filter(line => line.includes(marker))
    .map(line => Number.parseInt(line, 10))
    .filter(pid => pid > 0 && pid !== process.pid);
}

/**
 * @param {{ idleTimeoutMs: number }} options `idleTimeoutMs` ends the browser
 *   daemon by itself, for the one case nobody can clean up: this process killed
 *   without a chance to react
 */
export function openAgentWorkspace({ idleTimeoutMs }) {
  // Sandboxes compare real paths, and the temp folder is a symlink on macOS.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "qa-agent-")));
  const cwd = join(root, "work");
  const socketDir = join(root, "ab");
  // Outside `cwd`, which a sandboxed CLI may write to.
  const policyPath = join(root, "policy.json");
  const configPath = join(root, "agent-browser.json");
  const allowActions = allow => writeFileSync(policyPath, JSON.stringify({ default: "deny", allow }));
  let closed = false;

  mkdirSync(cwd);
  mkdirSync(socketDir);
  allowActions(PAGE_ACTIONS);
  writeFileSync(configPath, "{}");

  const env = {
    AGENT_BROWSER_SOCKET_DIR: socketDir,
    AGENT_BROWSER_SESSION: "qa",
    AGENT_BROWSER_ACTION_POLICY: policyPath,
    // The operator's own agent-browser settings must not steer a judge run.
    AGENT_BROWSER_CONFIG: configPath,
    AGENT_BROWSER_IDLE_TIMEOUT_MS: String(Math.ceil(idleTimeoutMs)),
  };

  return {
    cwd,
    socketDir,
    configPath,
    env,

    /**
     * Connects agent-browser to the runner's browser before the agent starts,
     * and then takes the right to connect away, so the agent can use this
     * browser and no other. `run` starts a process and resolves to its result.
     */
    async attachBrowser(cdpUrl, run) {
      allowActions(["launch", ...PAGE_ACTIONS]);
      const { status, error, stderr, stdout } = await run("agent-browser", ["get", "url"], {
        // By environment, not argv: a remote browser's address holds a key.
        env: { AGENT_BROWSER_CDP: cdpUrl },
        timeoutMs: ATTACH_TIMEOUT_MS,
      });
      allowActions(PAGE_ACTIONS);
      if (error?.code === "ENOENT") {
        throw new EnvironmentError("agent-browser command not found.", { hint: AGENT_BROWSER_HINT });
      }
      if (error || status !== 0) {
        throw new EnvironmentError(
          `agent-browser could not attach to the runner's browser: ${error?.message ?? (stderr || stdout).trim()}`
        );
      }
    },

    /** Stops every process of the run and deletes its files. Safe to call twice, and synchronous for exit handlers. */
    close() {
      if (closed) return;
      closed = true;
      const pids = processesCarrying(`AGENT_BROWSER_SOCKET_DIR=${socketDir}`);
      signalAll(pids, "SIGTERM");
      waitUntilGone(pids, STOP_GRACE_MS);
      signalAll(pids.filter(isAlive), "SIGKILL");
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    },
  };
}
