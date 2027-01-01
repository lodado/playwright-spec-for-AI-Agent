/** Claude Code as the QA agent: `QA_AI_ADAPTER=claude`. */
import { BROWSE_SCRIPTS, runCliAgent } from "./cli-agent-runner.mjs";

export function resolveClaudeModel() {
  return process.env.QA_CLAUDE_MODEL?.trim() || "sonnet";
}

/** Both spellings of a script call: with the quotes the prompt shows, and without. */
function allowScript(script) {
  return [`Bash("${process.execPath}" "${script}" *)`, `Bash(${process.execPath} ${script} *)`];
}

export const claudeCli = {
  command: "claude",
  installHint: "Install Claude Code (https://code.claude.com) and sign in with `claude auth login`.",
  loginStatusArgs: ["auth", "status"],
  env: ["CLAUDE_CONFIG_DIR"],
  secretEnv: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
  args: ({ browse }) => [
    "-p",
    "--output-format", "json",
    "--model", resolveClaudeModel(),
    "--no-session-persistence",
    "--safe-mode",
    "--strict-mcp-config",
    // Without this, a personal setting that allows Bash lifts the limits below.
    "--setting-sources", "",
    // Anything not allowed below is refused instead of waiting for a person.
    "--permission-prompts", "none",
    ...(browse
      ? ["--tools", "Bash", "--allowedTools", ...BROWSE_SCRIPTS.flatMap(allowScript)]
      : ["--tools", ""]),
  ],
};

export function runClaude(query, _maxTurns, options) {
  return runCliAgent(claudeCli, query, options);
}
