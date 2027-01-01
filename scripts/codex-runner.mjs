/** Codex as the QA agent: `QA_AI_ADAPTER=codex`. */
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { onPath } from "./agent-workspace.mjs";
import { agentEnv, CLI_AGENT_CAPABILITIES, inWorkspace, runCliAgent, runProcess } from "./cli-agent-runner.mjs";
import { EnvironmentError } from "./errors.mjs";

/** Codex keeps its shell in every stage; only its sandbox gets narrower. */
export const CODEX_CAPABILITIES = { ...CLI_AGENT_CAPABILITIES, supportsToolsetDisable: false };

const SCRIPTS_DIR = fileURLToPath(new URL(".", import.meta.url));
const PROBE_TIMEOUT_MS = 20_000;
const PACKAGE_PREFIXES = ["/opt/homebrew", "/usr/local", "/home/linuxbrew/.linuxbrew"];

export function resolveCodexModel() {
  return process.env.QA_CODEX_MODEL?.trim() || null;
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
 * What stays closed inside a readable install folder. A shared one, such as
 * Homebrew's, holds other programs' settings, keys and data next to the tools.
 * Codex lets the more specific path win, and node does not start without its
 * TLS settings.
 */
export function closedInside(root) {
  const etc = join(root, "etc");
  const tlsSettings = existsSync(etc) ? readdirSync(etc).filter(name => name.startsWith("openssl")) : [];
  return [
    ...[etc, join(root, "var")].filter(existsSync).map(path => [path, "none"]),
    ...tlsSettings.map(name => [join(etc, name), "read"]),
  ];
}

/**
 * Codex's shell cannot be limited to certain commands, so its sandbox is what
 * holds: it reads the system files, the tools and this package's scripts, and
 * writes to its scratch folder. The home folder and the project stay closed.
 * The only way out is the folder with the runner's sockets: with a network, the
 * shell could reach the browser's own port and get around the request guards.
 * A Codex that does not know one of these settings ignores it, so
 * `probeCodexSandbox` tries them before an agent gets a browser.
 */
export function codexSandboxConfig({ browse, workspace }) {
  const readable = browse
    ? [...new Set(["/System/Library/OpenSSL", SCRIPTS_DIR, workspace.configPath, ...toolFolders()])].filter(existsSync)
    : [];
  const rules = [
    `":minimal"="read"`,
    ...(browse ? [`":workspace_roots"={"."="write"}`, `${JSON.stringify(workspace.socketDir)}="write"`] : []),
    ...readable.map(path => `${JSON.stringify(path)}="read"`),
    ...readable.flatMap(closedInside).map(([path, access]) => `${JSON.stringify(path)}="${access}"`),
  ];
  return [
    "-c", `permissions.qa.filesystem={${rules.join(",")}}`,
    "-c", `permissions.qa.network.enabled=${browse}`,
    ...(browse ? [
      // Without its proxy, Codex opens every address and ignores the socket list.
      "-c", "features.network_proxy=true",
      "-c", `permissions.qa.network.unix_sockets={${JSON.stringify(workspace.socketDir)}="allow"}`,
    ] : []),
    "-c", `default_permissions="qa"`,
  ];
}

const USE_CLAUDE = "Or use QA_AI_ADAPTER=claude.";

/** What `probeCodexSandbox` can find wrong, and what to do about it. */
export const CODEX_SANDBOX_PROBLEMS = {
  "tools blocked": {
    message: "node or agent-browser cannot start in Codex's sandbox, so codex cannot use the browser",
    hint: `Install both in a folder of their own (nvm, Homebrew, npm -g). ${USE_CLAUDE}`,
  },
  "home readable": {
    message: "commands codex runs can read your home folder",
    hint: `Update Codex: this limit needs permission profiles. ${USE_CLAUDE}`,
  },
  "network open": {
    message: "commands codex runs can reach the network, and with it the signed-in browser past the runner's guards",
    hint: `Update Codex: this limit needs its network proxy. ${USE_CLAUDE}`,
  },
  // Codex's Linux sandbox closes all Unix sockets, or with a setting it calls
  // dangerous none of them. None would open a way past the runner's guards.
  "sockets closed": {
    message: "commands codex runs cannot reach the runner's browser",
    hint: `Codex allows single sockets on macOS only. On Linux, judge with another adapter. ${USE_CLAUDE}`,
  },
  unknown: {
    message: "Codex's sandbox could not be checked",
    hint: `Update Codex: the check needs \`codex sandbox\`. ${USE_CLAUDE}`,
  },
};

const REACHES = `require("node:net").connect(JSON.parse(process.argv[1])).on("connect", () => process.exit(0)).on("error", () => process.exit(1))`;

/**
 * Runs the browser stage's sandbox once without a model: the browser command
 * must start in it and reach the runner's sockets, and the home folder and the
 * network must stay closed.
 *
 * @returns {Promise<"ok" | "not installed" | keyof typeof CODEX_SANDBOX_PROBLEMS>}
 */
export async function probeCodexSandbox() {
  return inWorkspace({ label: codexCli.command, idleTimeoutMs: PROBE_TIMEOUT_MS }, async (workspace, signal) => {
    const agentBrowser = workspace.env.QA_AGENT_BROWSER;
    if (!agentBrowser) return "not installed";
    const network = createServer(client => client.destroy());
    try {
      await new Promise(listening => network.listen(0, "127.0.0.1", listening));
      const { port } = network.address();
      const socket = await workspace.serveThroughFile(`http://127.0.0.1:${port}/`);
      // A login shell, because that is how Codex runs commands. Unlike `codex
      // exec`, `codex sandbox` does not hand its environment on.
      const script = [
        `QA_AGENT_BROWSER="$7" "$1" "$2" --version >/dev/null 2>&1 || exit 11`,
        `ls "$3" >/dev/null 2>&1 && exit 12`,
        `"$1" -e "$4" "$6" >/dev/null 2>&1 && exit 13`,
        `"$1" -e "$4" "$5" >/dev/null 2>&1 || exit 14`,
        "exit 10",
      ].join("\n");
      const { status, error } = await runProcess(codexCli.command, [
        "sandbox", ...codexSandboxConfig({ browse: true, workspace }), "-P", "qa", "-C", workspace.cwd,
        "--", "/bin/sh", "-lc", script, "sh", process.execPath, join(SCRIPTS_DIR, "qa-browser.mjs"), homedir(),
        REACHES, JSON.stringify({ path: socket }), JSON.stringify({ host: "127.0.0.1", port }), agentBrowser,
      ], { cwd: workspace.cwd, env: agentEnv(codexCli, workspace), timeoutMs: PROBE_TIMEOUT_MS, signal });
      if (error?.code === "ENOENT") return "not installed";
      return { 10: "ok", 11: "tools blocked", 12: "home readable", 13: "network open", 14: "sockets closed" }[status] ?? "unknown";
    } finally {
      network.close();
    }
  });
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

export async function runCodex(query, _maxTurns, options) {
  if (options?.mode === "browse") {
    // What is not installed is reported by the run itself.
    const found = await probeCodexSandbox();
    const problem = CODEX_SANDBOX_PROBLEMS[found];
    // A check that only took too long is "unknown" as well, and worth another attempt.
    if (problem) throw new EnvironmentError(`${problem.message}.`, { hint: problem.hint, lasting: found !== "unknown" });
  }
  return runCliAgent(codexCli, query, options);
}
