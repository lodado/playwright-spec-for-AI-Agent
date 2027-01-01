/**
 * One agent session of a judge run: the browser it works in, the agent call,
 * and what the runner recorded meanwhile. The survey of the account and every
 * judged test go through here, so both see the same signed-in browser behind
 * the same request guards.
 */
import { readFileSync } from "node:fs";
import { runAgentAsync } from "./ai-agent-adapter.mjs";
import { runBrowserbaseAgent } from "./browserbase-agent-runner.mjs";
import { SIGNAL_EXIT_CODES, interruptedBy } from "./errors.mjs";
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

/** Whether each session gets a browser from this runner. Without one, the agent signs in by itself. */
function opensRunnerBrowser({ adapter, attachUrl, preauthenticated, config }) {
  return adapter.capabilities.auth === "cdp-attach" && Boolean(attachUrl || preauthenticated || !isAuthRequired(config));
}

/** Whether the agents of this run have the runner's browser tools, which also hand out spec documents. */
export function usesBrowserTools(run) {
  return servesQaBrowserTools(run.adapter) && opensRunnerBrowser(run);
}

/**
 * Whether the runner captures what an agent of this run sees. What the agent
 * quotes can be checked then, and only then.
 */
export function capturesPages(run) {
  return usesBrowserTools(run) || (opensRunnerBrowser(run) && !run.cloud);
}

/**
 * Whether a forbidden request is stopped on its way, or only found in the
 * recording afterwards.
 *
 * Live `context.route` interception needs this process's event loop, and a
 * blocking adapter (spawnSync) freezes it for the whole run. One that uses the
 * runner's browser tools is therefore run in a child process. For any other,
 * enabling the guards would deadlock the browser.
 */
export function stopsRequests({ adapter }) {
  return adapter.capabilities.blocksEventLoop === false || servesQaBrowserTools(adapter);
}

/** Whether the agent works inside this process and stops everything else in it, a signal handler too. */
function freezesRunner(run) {
  const inChildProcess = run.cloud || usesBrowserTools(run);
  return run.adapter.capabilities.blocksEventLoop !== false && !inChildProcess;
}

/** The runner-owned browser of one session, or null for an adapter that brings its own. */
async function openRunnerBrowser(run, { label, allowedOrigins, blockMutations }) {
  const { paths, config, attachUrl, allowedOrigins: siteOrigins } = run;
  if (!opensRunnerBrowser(run)) return null;
  if (attachUrl) {
    // The operator's own browser, already signed in — the only path an
    // identity provider that blocks automated browsers leaves open. It records
    // no HAR, so these guards are the only thing that sees a forbidden request.
    return connectExistingBrowser({
      cdpUrl: attachUrl, evidenceDir: paths.evidenceDir, label, allowedOrigins, siteOrigins, blockMutations,
    });
  }
  const isPublic = !isAuthRequired(config);
  return launchAuthenticatedBrowser({
    recordVideoDir: process.env.QA_RECORD_VIDEO ? paths.videosDir : null,
    evidenceDir: paths.evidenceDir,
    label,
    allowedOrigins,
    siteOrigins,
    blockMutations,
    sessionCookies: isPublic ? [] : await seedRunnerProfile(run),
    temporaryProfile: isPublic,
  });
}

/**
 * Runs `work` with a signal that remembers that somebody stopped the run.
 *
 * Playwright closes its browsers on SIGTERM and lets the process live. Without
 * this the session would then fail for having no browser, which looks like a
 * flapping environment, and be retried. An agent that freezes this process
 * keeps Node's default instead: the signal ends the run on the spot.
 */
export async function untilStopped(run, work) {
  if (freezesRunner(run)) return work(null);
  const stop = new AbortController();
  const onSignal = name => stop.abort(interruptedBy(name, "judge"));
  for (const name of Object.keys(SIGNAL_EXIT_CODES)) process.on(name, onSignal);
  try {
    const result = await work(stop.signal);
    // The signal may have come while the last browser closed.
    stop.signal.throwIfAborted();
    return result;
  } finally {
    for (const name of Object.keys(SIGNAL_EXIT_CODES)) process.removeListener(name, onSignal);
  }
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
 *   violations: any[], plannedChecks: any[], documents?: Array<{ name: string, text: string }>, remoteSession?: any }} request
 *   `violations` receives what the agent did against the rules, also when the session
 *   fails: a write that reached staging counts even if no answer came back.
 *   `plannedChecks` are the checks the agent may file checkpoints for, and `documents`
 *   the spec documents it may open
 * @returns {Promise<{ raw: any, runnerEvidence: any, ownEvidence: any }>} `ownEvidence` is what this
 *   attempt captured, uploaded and opened, which a rented browser's record does not tell apart
 */
export async function runAgentInBrowser(run, request) {
  run.stop?.throwIfAborted();
  try {
    return await runSession(run, request);
  } catch (error) {
    // Once the run is stopped its browser is gone, and everything fails in its own way.
    run.stop?.throwIfAborted();
    throw error;
  }
}

async function runSession(run, { query, maxTurns, label, readOnly, options, violations, plannedChecks, documents = [], remoteSession = null }) {
  const { adapter, paths, allowedOrigins, stop = null } = run;
  const servesTools = servesQaBrowserTools(adapter);
  const blocks = adapter.capabilities.blocksEventLoop !== false;
  const liveInterception = stopsRequests(run);
  const session = remoteSession ?? await openRunnerBrowser(run, {
    label,
    allowedOrigins: liveInterception ? allowedOrigins : [],
    blockMutations: liveInterception && readOnly,
  });
  const ownsBrowser = Boolean(session) && !remoteSession;
  const runsInChild = Boolean(session) && (servesTools ? blocks : Boolean(remoteSession));
  const previousCdp = process.env.BROWSER_CDP_URL;
  if (session && !runsInChild) process.env.BROWSER_CDP_URL = session.cdpUrl;

  let raw;
  let runnerEvidence = null;
  let checkpoint = 0;
  let browserTools;
  try {
    if (session && servesTools) {
      browserTools = await startQaBrowserTools({
        session, plannedChecks, documents, allowedOrigins, evidenceDir: paths.evidenceDir, label, secrets: options.secrets,
      });
    }
    const agentOptions = {
      ...options,
      secrets: [...options.secrets, ...(remoteSession?.secrets ?? [])],
      ...(session && !runsInChild ? { cdpUrl: session.cdpUrl } : {}),
      ...(browserTools ? {
        browserTools: { url: browserTools.url, token: browserTools.token, ...(documents.length ? { servesDocuments: true } : {}) },
      } : {}),
      // Without those tools an adapter in this process files captures itself; a
      // function cannot cross into a child process.
      ...(ownsBrowser && !servesTools ? {
        captureEvidence: () => session.capture(`${label}-checkpoint-${++checkpoint}`),
      } : {}),
    };
    stop?.throwIfAborted();
    raw = runsInChild
      ? await runBrowserbaseAgent(session, query, maxTurns, agentOptions)
      : await runAgentAsync(query, maxTurns, agentOptions);
  } finally {
    if (previousCdp === undefined) delete process.env.BROWSER_CDP_URL;
    else process.env.BROWSER_CDP_URL = previousCdp;
    try { await browserTools?.close(); }
    finally {
      if (ownsBrowser) {
        runnerEvidence = await session.close();
        violations.push(...(runnerEvidence.violations ?? []));
        if (!liveInterception && runnerEvidence.harPath) {
          violations.push(...inspectRecordedHar(runnerEvidence.harPath, { allowedOrigins, readOnly }));
        }
      }
    }
  }
  return { raw, runnerEvidence, ownEvidence: browserTools?.ownEvidence ?? null };
}
