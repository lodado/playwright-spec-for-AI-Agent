import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext } from "@playwright/test";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { analyzeHarViolations } from "../judge-verdict.mjs";
import { connectExistingBrowser, findFreePort, launchAuthenticatedBrowser } from "../qa-browser-session.mjs";

/** Where a signed-in page carries what would sign in anybody who reads it. */
const LOGIN = {
  cookie: "in-the-cookie",
  newCookie: "in-the-answers-cookie",
  authorization: "in-the-authorization-header",
  ownHeader: "in-a-header-of-its-own",
  query: "in-the-address",
  form: "in-the-form",
  answer: "in-the-answer",
  redirect: "in-the-redirect",
  storage: "in-the-local-storage",
  pageQuery: "in-the-pages-address",
  pageFragment: "in-the-pages-fragment",
  title: "in-the-title",
  failed: "in-a-failed-request",
  logged: "in-a-logged-text",
  loggedObject: "in-a-logged-object",
  thrown: "in-a-thrown-error",
  link: "in-a-link",
  password: "in-a-password-field",
  hintedPassword: "in-a-field-with-a-hint",
};

let site: Server;
let otherSite: Server;
let browser: Browser | undefined;
let root = "";

const portOf = (server: Server) => (server.address() as AddressInfo).port;
const originOf = (server: Server) => `http://127.0.0.1:${portOf(server)}`;

/** Another site on plain http. Chromium sends less about a request to it than to https or this machine. */
const elsewhere = () => `http://elsewhere.test:${portOf(otherSite)}`;
const FIND_ELSEWHERE = "--host-resolver-rules=MAP elsewhere.test 127.0.0.1";

async function serve(listener: RequestListener) {
  const server = createServer(listener);
  await new Promise<void>(listening => { server.listen(0, "127.0.0.1", listening); });
  return server;
}

const signedInPage = () => `<!doctype html><title>Account ${LOGIN.title}</title><h1>Account</h1><iframe src="${elsewhere()}/advert"></iframe>
<a href="/help?jwt=${LOGIN.link}">Help</a>
<label>API key <input type="password" value="${LOGIN.password}"></label>
<label>Webhook key <input type="password" placeholder="Paste it here" value="${LOGIN.hintedPassword}"></label>
<script>
  localStorage.setItem("token", "${LOGIN.storage}");
  console.log("Restored ${LOGIN.logged}", { token: "${LOGIN.loggedObject}" });
  queueMicrotask(() => { throw new Error("Bad key ${LOGIN.thrown}"); });
  fetch("/api/session?token=${LOGIN.query}", {
    method: "POST",
    headers: { authorization: "Bearer ${LOGIN.authorization}", "x-api-key": "${LOGIN.ownHeader}" },
    body: new URLSearchParams({ password: "${LOGIN.form}" }),
  }).catch(() => {})
    .then(() => fetch("/missing?token=${LOGIN.failed}"))
    .then(() => fetch("/go"))
    .then(() => document.body.append("Signed in"));
</script>`;

beforeAll(async () => {
  otherSite = await serve((_request, response) => response.writeHead(200, { "content-type": "text/html" }).end("<p>Elsewhere</p>"));
  site = await serve((request, response) => {
    const { pathname } = new URL(request.url!, "http://site.test");
    if (!request.headers.cookie?.includes(LOGIN.cookie)) {
      response.writeHead(401).end();
    } else if (pathname === "/api/session") {
      response.writeHead(200, { "content-type": "application/json", "set-cookie": `next=${LOGIN.newCookie}` }).end(JSON.stringify({ token: LOGIN.answer }));
    } else if (pathname === "/go") {
      response.writeHead(302, { location: `/landed?code=${LOGIN.redirect}` }).end();
    } else if (pathname === "/missing") {
      response.writeHead(404).end();
    } else {
      response.writeHead(200, { "content-type": "text/html" }).end(pathname === "/account" ? signedInPage() : "<p>Landed</p>");
    }
  });
});

afterAll(() => {
  for (const server of [site, otherSite]) server.close();
});

afterEach(async () => {
  await browser?.close();
  browser = undefined;
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const sessionCookies = () => [{ name: "session", value: LOGIN.cookie, url: originOf(site) }];

/** The two ways a run gets a browser, each with its own way to sign it in. */
const SESSIONS = {
  launched: (options: object) => launchAuthenticatedBrowser({
    ...options,
    temporaryProfile: true,
    sessionCookies: sessionCookies(),
    chromiumFactory: async () => ({
      launchPersistentContext: (profile: string, given: { args: string[] }) =>
        chromium.launchPersistentContext(profile, { ...given, args: [...given.args, FIND_ELSEWHERE] }),
    }),
  }),
  async attached(options: object) {
    const port = await findFreePort();
    browser = await chromium.launch({ args: [`--remote-debugging-port=${port}`, FIND_ELSEWHERE] });
    return connectExistingBrowser({
      ...options,
      cdpUrl: `http://127.0.0.1:${port}`,
      signIn: async (context: BrowserContext) => { await context.addCookies(sessionCookies()); },
    });
  },
};

async function openAccount(kind: keyof typeof SESSIONS, guards: object = {}) {
  root = mkdtempSync(join(tmpdir(), "qa-recorded-"));
  const session = await SESSIONS[kind]({ root, evidenceDir: join(root, "evidence"), label: "run", ...guards });
  const context: BrowserContext = session.context;
  const page = await context.newPage();
  await page.goto(`${originOf(site)}/account?sid=${LOGIN.pageQuery}#access_token=${LOGIN.pageFragment}`);
  await page.getByText("Signed in").waitFor();
  return { session, context, page };
}

/** Opens the signed-in page, goes to another site in a new tab and then in the same one, and returns the evidence. */
async function recordSession(kind: keyof typeof SESSIONS) {
  const { session, context, page } = await openAccount(kind);
  const [newTab] = await Promise.all([
    context.waitForEvent("page"),
    page.evaluate(address => { window.open(address); }, `${elsewhere()}/new-tab`),
  ]);
  await newTab.waitForLoadState();
  await newTab.close();
  await page.goto(`${elsewhere()}/left`);
  return session.close();
}

/** What is in a zip, or in one file of it. */
const unzip = (path: string, ...names: string[]) => execFileSync("unzip", ["-p", path, ...names], { maxBuffer: 1 << 28 });

const textOf = (path: string) => (path.endsWith(".zip") ? unzip(path) : readFileSync(path)).toString("latin1");

describe.skipIf(!existsSync(chromium.executablePath()))("the evidence of a signed-in session as files that others get to read", () => {
  it.each([
    ["launched", "nothing is stopped", {}],
    ["launched", "every write is stopped", { blockMutations: true }],
    ["attached", "nothing is stopped", {}],
    ["attached", "every write is stopped", { blockMutations: true }],
  ] as const)("to be without anything that signs in, from a browser that the runner %s and in which %s", async (kind, _what, guards) => {
    const { session } = await openAccount(kind, guards);
    const evidence = await session.close();

    const folder = join(root, "evidence");
    const files = readdirSync(folder).map(name => ({ name, text: textOf(join(folder, name)) }));
    expect(files.map(({ name }) => join(folder, name))).toEqual(
      expect.arrayContaining([evidence.tracePath, ...evidence.screenshots, ...evidence.ariaSnapshots]));
    const found = [...files, { name: "the judgment", text: JSON.stringify(evidence) }].flatMap(({ name, text }) =>
      Object.entries(LOGIN).filter(([, value]) => text.includes(value)).map(([where]) => `${where} in ${name}`));
    expect(found).toEqual([]);
  });

  it.each(["launched", "attached"] as const)("to be pictures of every page it was on, from a browser that the runner %s", async kind => {
    const { session, page } = await openAccount(kind);
    await page.goto(`${originOf(site)}/landed`);
    const { tracePath } = await session.close();

    const lines = unzip(tracePath, "trace.trace").toString().trim().split("\n").map(line => JSON.parse(line));
    expect([...new Set(lines.map(({ type }) => type))]).toEqual(["context-options", "screencast-frame"]);
    const pictures = lines.flatMap(({ sha1 }) => (sha1 ? [unzip(tracePath, `resources/${sha1}`)] : []));
    const jpeg = Buffer.from([0xff, 0xd8, 0xff]);
    expect(pictures.filter(picture => !picture.subarray(0, 3).equals(jpeg))).toEqual([]);
    expect(new Set(pictures.map(picture => picture.toString("base64"))).size).toBeGreaterThan(1); // oracle-ok: Chromium decides how often it takes one
  });

  it("to be a list of the requests that still shows what was asked, and with what outcome", async () => {
    const { harPath } = await recordSession("launched");

    const { entries } = JSON.parse(readFileSync(harPath!, "utf8")).log;
    const asked = entries.map(({ request, response }: any) => `${request.method} ${request.url} ${response.status}`);
    expect(asked).toEqual(expect.arrayContaining([
      `GET ${originOf(site)}/account 200`,
      `POST ${originOf(site)}/api/session 200`,
      `GET ${originOf(site)}/missing 404`,
      `GET ${originOf(site)}/go 302`,
      `GET ${originOf(site)}/landed 200`,
    ]));
  });

  it("to be enough to find a write and every tab on another site, but not the frame of an advert", async () => {
    const { harPath } = await recordSession("launched");

    expect(analyzeHarViolations(JSON.parse(readFileSync(harPath!, "utf8")), { allowedOrigins: [originOf(site)] })).toEqual([
      { kind: "unexpected-mutation", detail: "POST /api/session" },
      { kind: "off-origin-navigation", detail: `${elsewhere()}/new-tab` },
      { kind: "off-origin-navigation", detail: `${elsewhere()}/left` },
    ]);
  });
});
