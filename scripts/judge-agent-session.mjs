/**
 * One agent session of a judge run: the browser it works in, the agent call,
 * and what the runner recorded meanwhile. State detection and every judged test
 * go through here, so both see the same signed-in browser behind the same
 * request guards.
 */
import { readFileSync } from "node:fs";
import { runAgentAsync } from "./ai-agent-adapter.mjs";
import { runBrowserbaseAgent } from "./browserbase-agent-runner.mjs";
import { getStorageStatePath } from "./hermes-qa-project-config.mjs";
import { analyzeHarViolations } from "./judge-verdict.mjs";
import {
  connectExistingBrowser,
  launchAuthenticatedBrowser,
} from "./qa-browser-session.mjs";
import { servesQaBrowserTools, startQaBrowserTools } from "./qa-browser-tools.mjs";
import {
  cookiesForOrigin,
  readStorageState,
  seedAsideSession,
  seedProfileSession,
} from "./qa-session-seed.mjs";
import { buildHermesStagingLogin, isAuthRequired } from "./staging-qa-config.mjs";

function inspectRecordedHar(harPath, { allowedOrigins, readOnly }) {
  try {
    return analyzeHarViolations(JSON.parse(readFileSync(harPath, "utf8")), {
      allowedOrigins,
      readOnly,
    });
  } catch (error) {
    return [
      { kind: "capture-failed", detail: `har inspect: ${error.message}` },
    ];
  }
}

/**
 * Cookies of the configured storage state, seeded into the runner's profile.
 *
 * Without the seed a `storageState` on a cdp-attach adapter only suppressed the
 * credential requirement: the run then launched an empty profile and browsed
 * signed out while reporting itself pre-authenticated. Cookies go in over CDP
 * here, so httpOnly session cookies work on this path.
 */
async function seedRunnerProfile({ page, targetUrl }) {
  const storageStatePath = getStorageStatePath(page);
  if (!storageStatePath) return [];
  const { origin } = new URL(targetUrl);
  const sessionCookies = cookiesForOrigin(readStorageState(storageStatePath).cookies, origin);
  const seeded = await seedProfileSession({ storageStatePath, origin });
  console.log(
    `Session seeded from ${storageStatePath} (${seeded.cookies} cookie(s)).`
  );
  return sessionCookies;
}

/** The runner-owned browser of one session, or null for an adapter that brings its own. */
async function openRunnerBrowser(run, { label, allowedOrigins, blockMutations }) {
  const { paths, adapter, config, preauthenticated, attachUrl } = run;
  if (adapter.capabilities.auth !== "cdp-attach") return null;
  if (attachUrl) {
    // The operator's own browser, already signed in — the only path an
    // identity provider that blocks automated browsers leaves open.
    return connectExistingBrowser({ cdpUrl: attachUrl, evidenceDir: paths.evidenceDir, label });
  }
  const isPublic = !isAuthRequired(config);
  if (!preauthenticated && !isPublic) return null;
  return launchAuthenticatedBrowser({
    recordVideoDir: process.env.QA_RECORD_VIDEO ? paths.videosDir : null,
    evidenceDir: paths.evidenceDir,
    label,
    allowedOrigins,
    blockMutations,
    sessionCookies: isPublic ? [] : await seedRunnerProfile(run),
    temporaryProfile: isPublic,
  });
}

/** Sign in the browser an adapter owns. */
function signInAdapterBrowser({ page, targetUrl, adapter, config }) {
  const storageStatePath = getStorageStatePath(page);
  if (storageStatePath) {
    // No login form to drive: the project already mints its session (an e2e
    // auth setup, a signed cookie). Replay that state into the adapter's own
    // browser instead of typing credentials it would have no field for.
    const seeded = seedAsideSession({ storageStatePath, origin: new URL(targetUrl).origin });
    console.log(
      `Session seeded from ${storageStatePath} (${seeded.cookies} cookie(s)).`
    );
    return;
  }
  // The adapter drives its own persistent browser profile: log it in over
  // its own channel so credentials stay out of argv and out of the prompt.
  adapter.prelogin?.({
    loginUrl: buildHermesStagingLogin(config).loginUrl,
    email: config.email,
    password: config.password,
  });
}

/**
 * Keeps the browser of a self-prelogin adapter signed in across the sessions of
 * a run. It signs in once, and again only after a session that failed, because
 * that one may have lost the login. Every other adapter needs nothing here.
 */
export function createAdapterLogin(run) {
  const ownsLogin = run.preauthenticated && run.adapter.capabilities.auth === "self-prelogin";
  let signedIn = false;
  return {
    async signedInFor(session) {
      if (ownsLogin && !signedIn) signInAdapterBrowser(run);
      signedIn = false;
      const result = await session();
      signedIn = true;
      return result;
    },
  };
}

/**
 * Runs the agent once, in a browser of its own unless the run rents a remote
 * one, and closes that browser before returning.
 *
 * @param {any} run the resolved judge run
 * @param {{ query: string, maxTurns: number | null, label: string, readOnly: boolean,
 *   options: { paths: any, secrets: string[], requiredKeys: string[], mode: string },
 *   violations: any[], plannedChecks?: any[] | null, remoteSession?: any }} request
 *   `violations` receives what the agent did against the rules, also when the session
 *   fails: a write that reached staging counts even if no answer came back.
 *   `plannedChecks` are the checks the agent may file checkpoints for; null serves it
 *   no checkpoint tools
 * @returns {Promise<{ raw: any, runnerEvidence: any }>}
 */
export async function runAgentInBrowser(run, { query, maxTurns, label, readOnly, options, violations, plannedChecks = null, remoteSession = null }) {
  const { adapter, paths, allowedOrigins } = run;
  // Live `context.route` interception needs this process's event loop. An
  // adapter that uses the runner's browser tools runs in a child process and
  // leaves it free. Any other blocking adapter (spawnSync) freezes it for the
  // whole run — enabling the guards there deadlocks the browser, so it gets the
  // same coverage from the recorded HAR, inspected after the run.
  const runsInChild = servesQaBrowserTools(adapter);
  const liveInterception = adapter.capabilities.blocksEventLoop === false || runsInChild;
  const session = remoteSession ?? await openRunnerBrowser(run, {
    label,
    allowedOrigins: liveInterception ? allowedOrigins : [],
    blockMutations: liveInterception && readOnly,
  });
  const ownsBrowser = Boolean(session) && !remoteSession;
  const previousCdp = process.env.BROWSER_CDP_URL;
  if (ownsBrowser) process.env.BROWSER_CDP_URL = session.cdpUrl;

  let raw;
  let runnerEvidence = null;
  let checkpoint = 0;
  let browserTools;
  try {
    if (session && runsInChild && plannedChecks) {
      browserTools = await startQaBrowserTools({
        session, plannedChecks, allowedOrigins, evidenceDir: paths.evidenceDir, label, secrets: options.secrets,
      });
    }
    const agentOptions = {
      ...options,
      secrets: [...options.secrets, ...(remoteSession?.secrets ?? [])],
      ...(browserTools ? { browserTools: { url: browserTools.url, token: browserTools.token } } : {}),
      // An adapter in this process can file captures itself; a function cannot
      // cross into a child process.
      ...(ownsBrowser && !runsInChild ? {
        captureEvidence: () => session.capture(`${label}-checkpoint-${++checkpoint}`),
      } : {}),
    };
    raw = session && (remoteSession || runsInChild)
      ? await runBrowserbaseAgent(session, query, maxTurns, agentOptions)
      : await runAgentAsync(query, maxTurns, agentOptions);
  } finally {
    try { await browserTools?.close(); }
    finally {
      if (ownsBrowser) {
        if (previousCdp === undefined) delete process.env.BROWSER_CDP_URL;
        else process.env.BROWSER_CDP_URL = previousCdp;
        runnerEvidence = await session.close();
        violations.push(...(runnerEvidence.violations ?? []));
        if (!liveInterception && runnerEvidence.harPath) {
          violations.push(...inspectRecordedHar(runnerEvidence.harPath, { allowedOrigins, readOnly }));
        }
      }
    }
  }
  return { raw, runnerEvidence };
}
