/**
 * Pre-authenticated QA browser session.
 *
 * The operator logs in once (`login` command, headed browser) into a private
 * persistent profile. `judge` relaunches that profile headless with a CDP
 * endpoint and hands `BROWSER_CDP_URL` to Hermes, so the agent browses an
 * already-authenticated browser and credentials never enter the prompt,
 * model context, or artifacts.
 *
 * The runner owns the context; the agent only gets a CDP URL. Everything the
 * runner captures from that context (trace, HAR, video, screenshots, aria
 * snapshots, blocked requests) is evidence the agent cannot forge or omit —
 * a different trust tier from the agent's own narrative.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  chmodSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { EnvironmentError, UsageError } from "./errors.mjs";
import { reportableUrl } from "./judge-verdict.mjs";
import { captureSettledEvidence, listRequests } from "./qa-evidence.mjs";
import { keepPictures } from "./trace-pictures.mjs";

export const SESSION_PROFILE_DIR = join(".private", "qa-browser-profile");

/**
 * Written by `runOperatorLogin` only after the profile actually gained session
 * state. Chromium creates the profile directory (and an empty cookie DB) the
 * moment the window opens, so directory existence proves nothing.
 */
export const SESSION_MARKER_FILE = ".qa-session";

export function sessionProfilePath(root = process.cwd()) {
  return resolve(root, SESSION_PROFILE_DIR);
}

export function sessionMarkerPath(root = process.cwd()) {
  return join(sessionProfilePath(root), SESSION_MARKER_FILE);
}

/**
 * True only when a login actually stored session state. An aborted login
 * (operator closes the window without signing in) leaves a populated-looking
 * profile directory, and treating that as authenticated makes every later
 * judge run browse staging logged out while believing it is signed in.
 */
export function hasSessionProfile(root = process.cwd()) {
  return existsSync(sessionMarkerPath(root));
}

/** Written only once a session actually exists; `hasSessionProfile` reads it. */
export function writeSessionMarker(root = process.cwd(), { cookieCount = 0 } = {}) {
  writeFileSync(
    sessionMarkerPath(root),
    `${JSON.stringify({ savedAt: new Date().toISOString(), cookieCount })}\n`,
    { mode: 0o600 }
  );
}

export function ensurePrivateProfileDir(root = process.cwd()) {
  const path = sessionProfilePath(root);
  try {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    chmodSync(resolve(root, ".private"), 0o700);
    chmodSync(path, 0o700);
  } catch (cause) {
    throw new EnvironmentError(
      `Cannot create the owner-only QA browser profile at ${SESSION_PROFILE_DIR}: ${cause.message}`,
      { hint: `Check ownership and permissions of ${resolve(root, ".private")}.`, cause }
    );
  }
  return path;
}

export function assertPrivateProfileDir(root = process.cwd()) {
  const path = sessionProfilePath(root);
  let stat;
  try {
    stat = statSync(path);
  } catch (cause) {
    throw new EnvironmentError(
      `No QA browser profile at ${SESSION_PROFILE_DIR}.`,
      { hint: "Run: npx playwright-spec-for-ai-agent login", lasting: true, cause }
    );
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new EnvironmentError(
      "QA browser profile must be owner-only.",
      { hint: `Run: chmod -R go-rwx ${SESSION_PROFILE_DIR}`, lasting: true }
    );
  }
  return path;
}

export async function findFreePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
  });
}

export async function importChromium() {
  try {
    const mod = await import("@playwright/test");
    return mod.chromium;
  } catch (cause) {
    throw new EnvironmentError(
      [
        "The pre-authenticated session flow needs the optional peer dependency @playwright/test.",
        "Install it (npm i -D @playwright/test && npx playwright install chromium)",
        "or pass --credentials-in-prompt to use the legacy prompt-credential flow.",
      ].join("\n"),
      { lasting: true, cause }
    );
  }
}

/**
 * What went wrong. Playwright's messages repeat addresses, and one can carry the
 * key of a hosted browser or the code of a login.
 */
function describe(error) {
  return (error?.message ?? String(error)).replace(/\b(?:https?|wss?):\/\/[^\s"'<>]+/gi, browserAddress);
}

function normalizeOrigins(origins) {
  return new Set(
    origins.map(origin => {
      try {
        return new URL(origin).origin;
      } catch {
        return origin;
      }
    })
  );
}

function originOf(address) {
  try {
    return new URL(address).origin;
  } catch {
    return null;
  }
}

/**
 * A browser's address without what can open it: user, path, and query. A hosted
 * browser puts its key there, and messages end up in run records and CI logs.
 *
 * @param {string} address
 */
export function browserAddress(address) {
  const origin = originOf(address);
  return origin && origin !== "null" ? origin : "the configured address";
}

/**
 * The tabs a capture may use. An agent can open a tab with a text of its own
 * choice, and a capture is what its quotes are checked against. A project can
 * set `allowedOrigins: false`; then there is nothing to tell the tabs apart by.
 */
function siteTabs(context, siteOrigins) {
  const site = normalizeOrigins(siteOrigins);
  if (site.size === 0) return context;
  return { pages: () => context.pages().filter(page => site.has(originOf(page.url()))) };
}

/**
 * Whether a tab shows what the run has no business with. The browser's own
 * pages, such as a new tab or the one for an address that did not load, are fine.
 */
function isForeign(address, site) {
  return site.size > 0 && address !== "" && !/^(?:about|chrome|chrome-error|edge):/i.test(address) && !site.has(originOf(address));
}

/**
 * What else is open in the operator's browser. A local file is named by its
 * scheme only: its path is nobody else's business either.
 */
function otherSites(browser, siteOrigins) {
  const site = normalizeOrigins(siteOrigins);
  const others = browser.contexts().flatMap(context => context.pages()).map(page => page.url())
    .filter(address => isForeign(address, site))
    .map(address => /^https?:/i.test(address) ? originOf(address) : `a ${address.slice(0, address.indexOf(":") + 1)} page`);
  return [...new Set(others)];
}

/**
 * Leaves the operator's browser as the next session needs it, which refuses a
 * tab on another site and captures every tab of this one. A tab that opened in
 * the meantime goes, and one of the operator's that was led away is emptied. One
 * tab always stays, because Chrome quits with its last.
 *
 * @returns {Promise<string[]>} what did not work
 */
async function leaveTabs(context, { operatorTabs, siteOrigins }) {
  const site = normalizeOrigins(siteOrigins);
  const open = context.pages();
  const own = open.filter(page => operatorTabs.includes(page));
  const staying = own.length ? own : open.slice(0, 1);
  const failures = [];
  for (const page of open) {
    try {
      if (!staying.includes(page)) await page.close();
      else if (isForeign(page.url(), site)) await page.goto("about:blank");
    } catch (error) {
      failures.push(`tab: ${describe(error)}`);
    }
  }
  return failures;
}

function isMainFrameNavigation(request) {
  try {
    return request.isNavigationRequest() && !request.frame().parentFrame();
  } catch {
    // The first request of a new tab comes before the tab has a frame.
    return false;
  }
}

/**
 * Collects the addresses that tabs open, and returns them when it is asked. That has
 * to be at the end: the first request of a new tab comes before the tab has a frame.
 */
function watchTabAddresses(context) {
  const navigations = [];
  context.on("request", request => {
    if (request.isNavigationRequest()) navigations.push(request);
  });
  const isOfFrameInPage = request => {
    try {
      return request.frame().parentFrame() !== null;
    } catch {
      // A tab that was gone before it had a frame.
      return false;
    }
  };
  return () => new Set(navigations.filter(request => !isOfFrameInPage(request)).map(request => request.url()));
}

/**
 * Puts on record where a tab arrived past the guard, which stops neither a
 * redirect (Playwright hands a route only the request that it answers) nor a link
 * that opens another site in a new tab. It fails no run: an expired login ends on
 * the page of an identity provider, and that says nothing about the product.
 */
function recordArrivalsOffSite(context, { allowed, violations }) {
  const record = address => {
    if (!/^https?:/i.test(address) || allowed.has(originOf(address))) return;
    violations.push({ kind: "off-origin-redirect", detail: reportableUrl(address) });
  };
  const watch = page => page.on("framenavigated", frame => {
    if (!frame.parentFrame()) record(frame.url());
  });
  context.pages().forEach(watch);
  context.on("page", page => {
    watch(page);
    // A tab that a link opened is announced when it has arrived already.
    record(page.url());
  });
}

/**
 * What the servers of one site have in common: `api.shop.test` and `www.shop.test`
 * share it. Two sites under `co.uk` do as well, because only a list of such endings
 * could tell them apart. It is null when the name does not say whose server it is,
 * as for `api`, `api.localhost` and an address in numbers.
 */
function siteOf(address) {
  const host = URL.canParse(address) ? new URL(address).hostname : "";
  return /\.(?!localhost$)[a-z][a-z\d-]*$/.test(host) ? host.split(".").slice(-2).join(".") : null;
}

/**
 * The record of a write that was stopped. One to the product means that
 * something wrote where nothing may. A page sends one to another site by itself,
 * to its statistics service, and that tells nothing about the product. When a name
 * is missing on either side, nobody can tell, and it counts as one to the product.
 */
function describeStoppedWrite(method, url, allowed) {
  const site = siteOf(url);
  const productSites = [...allowed].map(siteOf);
  const isElsewhere = productSites.length > 0 && ![site, ...productSites].includes(null) && !productSites.includes(site);
  return isElsewhere
    ? { kind: "blocked-off-site-mutation", detail: `${method} ${reportableUrl(url)}` }
    : { kind: "blocked-mutation", detail: `${method} ${new URL(url).pathname}` };
}

/**
 * Origin pinning and mutation blocking at the browser layer. A prompt-injected
 * page can talk an agent into opening any address; it cannot talk its way past
 * an aborted request.
 *
 * ponytail: interception is serviced by this process's event loop, and the
 * hermes adapter runs the agent with spawnSync — while it blocks, no route
 * handler runs and intercepted requests stall until the agent exits. Only
 * enable these guards with an adapter that leaves the loop free; the passive
 * evidence (trace/HAR/video) needs no handler and is unaffected.
 */
async function installRequestGuards(
  context,
  { allowedOrigins, blockMutations, violations }
) {
  const allowed = normalizeOrigins(allowedOrigins);
  if (allowed.size > 0) recordArrivalsOffSite(context, { allowed, violations });
  await context.route("**/*", async route => {
    const request = route.request();
    try {
      const url = request.url();
      if (
        allowed.size > 0 &&
        isMainFrameNavigation(request) &&
        !allowed.has(new URL(url).origin)
      ) {
        violations.push({ kind: "off-origin-navigation", detail: reportableUrl(url) });
        await route.abort("blockedbyclient");
        return;
      }
      // A read-only run has no business writing anywhere, not even statistics
      // to another site.
      const method = request.method();
      if (blockMutations && method !== "GET" && method !== "HEAD") {
        violations.push(describeStoppedWrite(method, url, allowed));
        await route.abort("blockedbyclient");
        return;
      }
      await route.continue();
    } catch (error) {
      violations.push({ kind: "route-error", detail: describe(error) });
      await route.continue().catch(() => {});
    }
  });
}

/**
 * Films the session with a Playwright trace. That holds more than pictures, and a
 * signed-in page can have its login in the rest, so it stays in the private folder.
 *
 * @returns {Promise<() => Promise<void>>} ends the film and puts it into the evidence
 */
async function startFilm(context, { evidence, evidenceDir, label, privateDir }) {
  const giveUp = (step, error) => {
    evidence.violations.push({ kind: "capture-failed", detail: `tracing.${step}: ${describe(error)}` });
    evidence.tracePath = null;
  };
  try {
    await context.tracing.start({ screenshots: true, snapshots: false });
  } catch (error) {
    giveUp("start", error);
    return async () => {};
  }
  evidence.tracePath = join(evidenceDir, `${label}-trace.zip`);
  return async () => {
    const rawTrace = join(privateDir, "trace.zip");
    try {
      await context.tracing.stop({ path: rawTrace });
      writeFileSync(evidence.tracePath, keepPictures(readFileSync(rawTrace)));
    } catch (error) {
      giveUp("stop", error);
    }
  };
}

function firstVideo(context) {
  try {
    for (const page of context.pages()) {
      const video = page.video?.();
      if (video) return video;
    }
  } catch {
    // A closing context has no pages; no video handle is the same as no video.
  }
  return null;
}

/**
 * Relaunch the operator-authenticated profile headless with a CDP endpoint.
 * Returns `{ cdpUrl, capture, close, evidence }`; keep it open for the whole
 * agent run. `close()` resolves to the evidence summary.
 *
 * `evidenceDir` turns on the runner-owned capture set: a film of the session as a
 * Playwright trace, a HAR that lists every request, and a settled screenshot +
 * aria snapshot per open page taken just before teardown. Evidence is passed on,
 * so what signs in is left out of it.
 * `recordVideoDir` saves the session as webm, renamed from Playwright's random
 * filename to `<label>.webm` so the file maps back to the run that produced it.
 * `temporaryProfile` opens a browser that knows no login instead of the
 * operator's profile.
 *
 * ponytail: capture is exposed as `capture(label)` rather than driven on an
 * interval, because the hermes adapter runs the agent with spawnSync — a timer
 * cannot fire while the event loop is blocked, so an interval would silently
 * capture nothing. `close()` calls it once for the settled end state, and an
 * async adapter can call it between steps.
 *
 * `allowedOrigins` and `blockMutations` switch the live guards on, so a run whose
 * agent freezes this process leaves them out. `siteOrigins` says which tabs show
 * the site under test, which every run knows.
 */
export async function launchAuthenticatedBrowser({
  root = process.cwd(),
  recordVideoDir = null,
  evidenceDir = null,
  allowedOrigins = [],
  siteOrigins = allowedOrigins,
  blockMutations = false,
  label = "session",
  chromiumFactory = importChromium,
  sessionCookies = [],
  temporaryProfile = false,
} = {}) {
  // A profile that knows no login, for a page that needs none: the operator's
  // session has no business on a public page.
  const profile = temporaryProfile
    ? createTemporaryFolder("qa-public-profile-")
    : { dir: assertPrivateProfileDir(root), remove: () => {} };
  // What Playwright records holds the login. Its own folder for that outlives an
  // interrupted run.
  const recordings = evidenceDir ? createTemporaryFolder("qa-recording-") : null;
  const removeFolders = () => {
    profile.remove();
    recordings?.remove();
  };
  try {
    return await launchIntoProfile(profile.dir, {
      recordVideoDir, evidenceDir, allowedOrigins, siteOrigins, blockMutations, label, chromiumFactory, sessionCookies,
      privateDir: recordings?.dir, removeFolders,
    });
  } catch (error) {
    removeFolders();
    throw error;
  }
}

/** A folder that goes away with the browser, and with the process when that ends first. */
function createTemporaryFolder(prefix) {
  // mkdtemp creates the directory owner-only.
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const remove = () => {
    process.removeListener("exit", remove);
    // Chromium can still be writing its last files for a moment after it closed.
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  process.once("exit", remove);
  return { dir, remove };
}

async function launchIntoProfile(profileDir, {
  recordVideoDir, evidenceDir, allowedOrigins, siteOrigins, blockMutations, label, chromiumFactory, sessionCookies,
  privateDir, removeFolders,
}) {
  const chromium = await chromiumFactory();
  const port = await findFreePort();
  if (evidenceDir) mkdirSync(evidenceDir, { recursive: true });
  if (recordVideoDir) mkdirSync(recordVideoDir, { recursive: true });

  const evidence = {
    tracePath: null,
    harPath: evidenceDir ? join(evidenceDir, `${label}.har`) : null,
    videoPath: null,
    screenshots: [],
    ariaSnapshots: [],
    violations: [],
  };
  // The evidence gets a list of the requests in its place.
  const rawHar = evidenceDir ? join(privateDir, "requests.har") : null;

  const context = await chromium.launchPersistentContext(profileDir, {
    headless: true,
    ...(privateDir ? { tracesDir: privateDir } : {}),
    // The CDP endpoint is loopback-only but UNAUTHENTICATED for as long as the
    // agent runs: any process running as this user can attach and drive the
    // authenticated session. Chromium and Playwright offer no authentication
    // for CDP, so the only mitigations are the loopback bind and keeping the
    // window short — close() ends the browser process and with it the port.
    args: [
      `--remote-debugging-port=${port}`,
      "--remote-debugging-address=127.0.0.1",
    ],
    ...(recordVideoDir ? { recordVideo: { dir: recordVideoDir } } : {}),
    ...(rawHar ? { recordHar: { path: rawHar, content: "omit" } } : {}),
  });
  const listTabAddresses = watchTabAddresses(context);

  try {
    if (sessionCookies.length > 0) await context.addCookies(sessionCookies);
    if (allowedOrigins.length > 0 || blockMutations) {
      await installRequestGuards(context, {
        allowedOrigins,
        blockMutations,
        violations: evidence.violations,
      });
    }
  } catch (error) {
    await context.close().catch(() => {});
    throw error;
  }

  const endFilm = evidenceDir ? await startFilm(context, { evidence, evidenceDir, label, privateDir }) : null;

  async function capture(captureLabel = "capture") {
    if (!evidenceDir) return { screenshots: [], ariaSnapshots: [], violations: [] };
    const captured = await captureSettledEvidence(
      siteTabs(context, siteOrigins),
      evidenceDir,
      captureLabel
    );
    evidence.screenshots.push(...captured.screenshots);
    evidence.ariaSnapshots.push(...captured.ariaSnapshots);
    evidence.violations.push(...captured.violations);
    return captured;
  }

  let closed = false;
  async function close() {
    if (closed) return evidence;
    closed = true;
    await capture(`${label}-final`);
    await endFilm?.();
    const video = recordVideoDir ? firstVideo(context) : null;
    try {
      await context.close();
    } catch (error) {
      // Throwing here would mask whatever the caller was already reporting.
      evidence.violations.push({
        kind: "session-close-failed",
        detail: describe(error),
      });
    }
    if (rawHar) {
      try {
        const requests = listRequests(JSON.parse(readFileSync(rawHar, "utf8")), listTabAddresses());
        writeFileSync(evidence.harPath, JSON.stringify(requests));
      } catch (error) {
        evidence.violations.push({ kind: "capture-failed", detail: `har: ${describe(error)}` });
        evidence.harPath = null;
      }
    }
    removeFolders();
    if (video) {
      try {
        const produced = await video.path();
        const target = join(recordVideoDir, `${label}.webm`);
        if (produced !== target) renameSync(produced, target);
        evidence.videoPath = target;
      } catch (error) {
        evidence.violations.push({
          kind: "capture-failed",
          detail: `video: ${describe(error)}`,
        });
      }
    }
    return evidence;
  }

  return { cdpUrl: `http://127.0.0.1:${port}`, context, capture, close, evidence };
}

/**
 * Attach to a browser the operator already runs and already signed into.
 *
 * The headed `login` command covers password and SSO flows, but an identity
 * provider that refuses automation-controlled browsers (Google is the common
 * one) cannot be signed into there at all. Letting the operator use their own
 * Chrome — started once with `--remote-debugging-port` — sidesteps that
 * entirely: they log in as a human, we only borrow the session.
 *
 * Evidence is thinner than a runner-launched context: tracing and per-page
 * capture work, HAR does not, because `recordHar` is a launch-time option and
 * this context already exists. `close()` closes the tabs that opened since and
 * disconnects; it never closes the operator's browser. The request guards cover
 * every tab of that browser while the run is connected, because the agent can
 * switch between them.
 *
 * `signIn` gets the context of a browser that is not signed in yet.
 */
export async function connectExistingBrowser({
  cdpUrl,
  evidenceDir = null,
  label = "session",
  allowedOrigins = [],
  siteOrigins = allowedOrigins,
  blockMutations = false,
  signIn = async _context => {},
  chromiumFactory = importChromium,
} = {}) {
  if (!cdpUrl) {
    throw new UsageError("connectExistingBrowser needs a cdpUrl.", {
      hint: "Pass --cdp-url=http://127.0.0.1:9222 or set QA_BROWSER_CDP_URL.",
    });
  }
  const chromium = await chromiumFactory();
  if (evidenceDir) mkdirSync(evidenceDir, { recursive: true });

  const evidence = {
    tracePath: null,
    harPath: null,
    videoPath: null,
    screenshots: [],
    ariaSnapshots: [],
    violations: [],
  };

  let browser;
  try {
    browser = await chromium.connectOverCDP(cdpUrl);
  } catch (cause) {
    throw new EnvironmentError(
      `Could not attach to a browser at ${browserAddress(cdpUrl)}: ${describe(cause)}`,
      {
        hint: [
          "Start Chrome with a dedicated profile and remote debugging, sign in there, then re-run:",
          '  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \\',
          "    --remote-debugging-port=9222 --user-data-dir=/tmp/qa-chrome",
        ].join("\n"),
        cause,
      }
    );
  }

  // The agent could read them, and what they do in the background would count
  // against the page under test.
  const others = otherSites(browser, siteOrigins);
  if (others.length > 0) {
    await browser.close();
    throw new EnvironmentError(`The browser at ${browserAddress(cdpUrl)} has tabs open on other sites: ${others.join(", ")}.`, {
      hint: "Close them, or start a browser for QA only. Sign in to the site under test there, and leave no other tab open.",
    });
  }

  const context = browser.contexts()[0] ?? (await browser.newContext());
  const operatorTabs = context.pages();
  try {
    await signIn(context);
    if (allowedOrigins.length > 0 || blockMutations) {
      await installRequestGuards(context, { allowedOrigins, blockMutations, violations: evidence.violations });
    }
  } catch (error) {
    await browser.close();
    throw error;
  }

  const recordings = evidenceDir ? createTemporaryFolder("qa-recording-") : null;
  const endFilm = recordings ? await startFilm(context, { evidence, evidenceDir, label, privateDir: recordings.dir }) : null;
  if (evidenceDir) {
    evidence.violations.push({
      kind: "capture-unavailable",
      detail: "HAR is not recorded for an attached browser (launch-time option).",
    });
  }

  async function capture(captureLabel = "capture") {
    if (!evidenceDir) return { screenshots: [], ariaSnapshots: [], violations: [] };
    const captured = await captureSettledEvidence(
      siteTabs(context, siteOrigins),
      evidenceDir,
      captureLabel
    );
    evidence.screenshots.push(...captured.screenshots);
    evidence.ariaSnapshots.push(...captured.ariaSnapshots);
    evidence.violations.push(...captured.violations);
    return captured;
  }

  let closed = false;
  async function close() {
    if (closed) return evidence;
    closed = true;
    await capture(`${label}-final`);
    await endFilm?.();
    recordings?.remove();
    const seen = evidence.violations.length;
    const failures = await leaveTabs(context, { operatorTabs, siteOrigins });
    // What a page sends while it is left is not the agent's doing.
    evidence.violations.splice(seen, Infinity, ...failures.map(detail => ({ kind: "session-close-failed", detail })));
    try {
      // Disconnects the client. The operator's browser keeps running — we did
      // not launch it, so it is not ours to close.
      await browser.close();
    } catch (error) {
      evidence.violations.push({
        kind: "session-close-failed",
        detail: describe(error),
      });
    }
    return evidence;
  }

  return { cdpUrl, context, capture, close, evidence, attached: true };
}

async function readCookies(context) {
  try {
    return await context.cookies();
  } catch {
    // The operator closed the window; the last successful poll stands.
    return null;
  }
}

function cookieFingerprint(cookies) {
  return new Set(cookies.map(c => `${c.domain}|${c.name}=${c.value}`));
}

/**
 * Headed login for the operator: opens the login URL in the persistent
 * profile and resolves when the operator closes the browser window.
 * No selectors, no stored credentials — SSO/CAPTCHA flows work unchanged.
 *
 * The session marker is written only when the cookie jar actually changed
 * between the freshly loaded login page and the moment the window closed.
 *
 * ponytail: cookie-set diff, polled once a second — it cannot tell an
 * authenticated cookie from an anonymous one, but it does catch the case that
 * caused the false positive (window closed without ever logging in). Upgrade
 * path if it proves too weak: have the operator confirm an authenticated
 * selector, or check a configured post-login cookie name.
 *
 * @returns {Promise<{authenticated: boolean, cookieCount: number}>}
 */
export async function runOperatorLogin({
  loginUrl,
  root = process.cwd(),
  pollMs = 1000,
  channel = null,
  chromiumFactory = importChromium,
}) {
  const profileDir = ensurePrivateProfileDir(root);
  const chromium = await chromiumFactory();
  const context = await chromium.launchPersistentContext(profileDir, {
    headless: false,
    // Real Chrome, not bundled Chromium, when asked: some identity providers
    // (Google above all) refuse to sign in from a browser they do not
    // recognise, and the bundled build is the one they refuse most.
    ...(channel ? { channel } : {}),
  });
  const page = context.pages()[0] ?? (await context.newPage());
  await page.goto(loginUrl);

  const baseline = cookieFingerprint((await readCookies(context)) ?? []);
  let latest = baseline;
  let open = true;
  const untilClosed = new Promise(resolveClosed =>
    context.once("close", () => {
      open = false;
      resolveClosed();
    })
  );
  while (open) {
    await Promise.race([
      untilClosed,
      new Promise(tick => setTimeout(tick, pollMs)),
    ]);
    const cookies = await readCookies(context);
    if (cookies) latest = cookieFingerprint(cookies);
  }

  const authenticated = [...latest].some(cookie => !baseline.has(cookie));
  if (authenticated) {
    writeSessionMarker(root, { cookieCount: latest.size });
  } else {
    console.warn(
      [
        "No session cookies were stored — the login did not complete.",
        `judge will not treat ${SESSION_PROFILE_DIR} as authenticated; run login again and sign in before closing the window.`,
      ].join("\n")
    );
  }
  return { authenticated, cookieCount: latest.size };
}
