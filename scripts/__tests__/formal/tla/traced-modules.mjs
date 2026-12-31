/**
 * Loaded with `node --import` in front of the judge stage: wraps the three
 * functions that open something, so record-runs.mjs learns when a browser, the
 * checkpoint server and the workspace open and close. The code under test is
 * the real one; the wrappers only write a line.
 */
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

const RECORD = `
import { appendFileSync } from "node:fs";
let stopAt = process.env.QA_RECORD_STOP_AT;
const record = line => {
  appendFileSync(process.env.QA_RECORD_TO, line + "\\n");
  if (line !== stopAt) return;
  // A real signal at an exact moment: one sent from outside always comes too late for a short window.
  stopAt = null;
  process.kill(process.pid, "SIGTERM");
};
const once = action => { let done = false; return () => { if (!done) { done = true; action(); } }; };`;

const WRAPPERS = {
  "qa-browser-session.mjs": original => `
import { launchAuthenticatedBrowser as launch } from ${original};
export * from ${original};
${RECORD}
// The browser is open before the session is: cookies, guards and the trace are set up in between.
export const launchAuthenticatedBrowser = options => launch({
  ...options,
  async chromiumFactory() {
    const { chromium } = await import("@playwright/test");
    return {
      async launchPersistentContext(...args) {
        const context = await chromium.launchPersistentContext(...args);
        // Also when Playwright closes it because of a signal.
        context.on("close", once(() => record("browser closed")));
        record("browser " + (options.temporaryProfile ? "temporary" : "login"));
        return context;
      },
    };
  },
});`,
  "qa-browser-tools.mjs": original => `
import { startQaBrowserTools as start } from ${original};
export * from ${original};
${RECORD}
export async function startQaBrowserTools(options) {
  const tools = await start(options);
  record("server");
  return { ...tools, close: async () => { await tools.close(); record("server closed"); } };
}`,
  "agent-workspace.mjs": original => `
import { openAgentWorkspace as open } from ${original};
export * from ${original};
${RECORD}
export function openAgentWorkspace(options) {
  const workspace = open(options);
  record("workspace");
  const closed = once(() => record("workspace closed"));
  return { ...workspace, close: () => { workspace.close(); closed(); } };
}`,
};

registerHooks({
  load(url, context, nextLoad) {
    const name = url.startsWith("file:") && !url.includes("?") ? fileURLToPath(url).split("/scripts/").at(-1) : "";
    const wrapper = WRAPPERS[name];
    if (!wrapper) return nextLoad(url, context);
    return { format: "module", source: wrapper(JSON.stringify(`${url}?original`)), shortCircuit: true };
  },
});
