/** Codex as the QA agent: `QA_AI_ADAPTER=codex`. */
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { openAgentWorkspace } from "./agent-workspace.mjs";
import { CLI_AGENT_CAPABILITIES, runCliAgent } from "./cli-agent-runner.mjs";

/** Codex keeps its shell in every stage; only its sandbox gets narrower. */
export const CODEX_CAPABILITIES = { ...CLI_AGENT_CAPABILITIES, supportsToolsetDisable: false };

const SCRIPTS_DIR = fileURLToPath(new URL(".", import.meta.url));
const PROBE_TIMEOUT_MS = 20_000;
const PACKAGE_PREFIXES =["/opt/homebrew", "/usr/local", "/home/linuxbrew/.linuxbrew"];

export function resolveCodexModel() {
  return process.env.QA_CODEX_MODEL?.trim() || null;
}

function onPath(command) {
  const dirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  return dirs.map(dir => join(dir, command)).find(existsSync) ?? null;
}

/**
 * The folder an installed program needs to read: the package around its `bin`.
 * Never a folder right under the home folder, such as `~/.local` or
 * `~/Library`, because those hold other programs' secrets.
 */
export function installRoot(program, home = homedir()) {
  const prefix = PACKAGE_PREFIXES.find(dir => program.startsWith(dir + sep));
  if (prefix) return prefix;
  const folder = dirname(program);
  const around = dirname(folder);
  const tooWide = around === dirname(around) || (home + sep).startsWith(around + sep) || dirname(around) === home;
  return basename(folder) === "bin" && !tooWide ? around : folder;
}

/** Where `node` and `agent-browser` live: the folder on PATH, and the package it links to. */
function toolFolders() {
  const programs = [process.execPath, onPath("node"), onPath("agent-browser")].filter(Boolean);
  return programs.flatMap(program => [dirname(program), installRoot(realpathSync(program))]);
}

/**
 * Codex's shell cannot be limited to certain commands, so its sandbox is what
 * holds: it reads the system files, the tools and this package's scripts, and
 * writes to its scratch folder. The home folder and the project stay closed.
 * A Codex too old to know permission profiles ignores this and falls back to
 * its read-only sandbox, where agent-browser cannot start and the run ends in
 * an error.
 */
export function codexSandboxConfig({ browse, workspace }) {
  const readable = browse
    ? [...new Set(["/System/Library/OpenSSL", SCRIPTS_DIR, workspace.configPath, ...toolFolders()])].filter(existsSync)
    : [];
  const rules = [
    `":minimal"="read"`,
    ...(browse ? [`":workspace_roots"={"."="write"}`, `${JSON.stringify(workspace.socketDir)}="write"`] : []),
    ...readable.map(path => `${JSON.stringify(path)}="read"`),
  ];
  return [
    "-c", `permissions.qa.filesystem={${rules.join(",")}}`,
    // The page's socket and the runner's checkpoint server are both local.
    "-c", `permissions.qa.network.enabled=${browse}`,
    "-c", `default_permissions="qa"`,
  ];
}

/**
 * Runs the browser stage's sandbox once without a model: the tools must start
 * in it, and the home folder must stay closed.
 *
 * @returns {"ok" | "tools blocked" | "home readable" | "unknown"}
 */
export function probeCodexSandbox() {
  const workspace = openAgentWorkspace({ idleTimeoutMs: PROBE_TIMEOUT_MS });
  try {
    // qa-browser.mjs without a command exits 2, after node has read and run it.
    const script = [
      `"$1" "$2" >/dev/null 2>&1; [ $? -eq 2 ] || exit 11`,
      "agent-browser --version >/dev/null 2>&1 || exit 11",
      `ls "$3" >/dev/null 2>&1 && exit 12`,
      "exit 10",
    ].join("\n");
    const { status } = spawnSync(codexCli.command, [
      "sandbox", ...codexSandboxConfig({ browse: true, workspace }), "-P", "qa", "-C", workspace.cwd,
      "--", "/bin/sh", "-c", script, "sh", process.execPath, join(SCRIPTS_DIR, "qa-browser.mjs"), homedir(),
    ], { stdio: "ignore", timeout: PROBE_TIMEOUT_MS });
    return { 10: "ok", 11: "tools blocked", 12: "home readable" }[status] ?? "unknown";
  } finally {
    workspace.close();
  }
}

export const codexCli = {
  command: "codex",
  installHint: "Install Codex with `npm install -g @openai/codex` and sign in with `codex login`.",
  loginStatusArgs: ["login", "status"],
  env: ["CODEX_HOME"],
  // Codex would hand a key in its environment to the agent's shell. Use its login.
  secretEnv: [],
  args: ({ browse, workspace }) => [
    "exec",
    "--ignore-user-config",
    "--ephemeral",
    "--skip-git-repo-check",
    "-C", workspace.cwd,
    ...codexSandboxConfig({ browse, workspace }),
    "-c", `approval_policy="never"`,
    "-c", `web_search="disabled"`,
    // The environment is already an allow-list, and Codex would drop
    // QA_BROWSER_TOOLS_TOKEN because its name contains TOKEN.
    "-c", "shell_environment_policy.ignore_default_excludes=true",
    ...(resolveCodexModel() ? ["-m", resolveCodexModel()] : []),
    "-",
  ],
};

export function runCodex(query, _maxTurns, options) {
  return runCliAgent(codexCli, query, options);
}
