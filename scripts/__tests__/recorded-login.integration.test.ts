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

const signedInPage = () => `<!doctype html><title>Account</title><h1>Account</h1><iframe src="${elsewhere()}/advert"></iframe>
<script>
  localStorage.setItem("token", "${LOGIN.storage}");
  fetch("/api/session?token=${LOGIN.query}", {
    method: "POST",
    headers: { authorization: "Bearer ${LOGIN.authorization}", "x-api-key": "${LOGIN.ownHeader}" },
    body: new URLSearchParams({ password: "${LOGIN.form}" }),
  }).then(() => fetch("/go")).then(() => document.body.append("Signed in"));
</script>`;

beforeAll(async () => {
  otherSite = await serve((_request, response) => response.writeHead(200, { "content-type": "text/html" }).end("<p>Elsewhere</p>"));
  site = await serve((request, response) => {
    if (!request.headers.cookie?.includes(LOGIN.cookie)) {
      response.writeHead(401).end();
    } else if (request.url!.startsWith("/api/session")) {
      response.writeHead(200, { "content-type": "application/json", "set-cookie": `next=${LOGIN.newCookie}` }).end(JSON.stringify({ token: LOGIN.answer }));
    } else if (request.url === "/go") {
      response.writeHead(302, { location: `/landed?code=${LOGIN.redirect}` }).end();
    } else {
      response.writeHead(200, { "content-type": "text/html" }).end(request.url === "/account" ? signedInPage() : "<p>Landed</p>");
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

/** Opens the signed-in page, goes to another site in a new tab and then in the same one, and returns the evidence. */
async function recordSession(kind: keyof typeof SESSIONS) {
  root = mkdtempSync(join(tmpdir(), "qa-recorded-"));
  const session = await SESSIONS[kind]({ root, evidenceDir: join(root, "evidence"), label: "run" });
  const context: BrowserContext = session.context;
  const page = await context.newPage();
  await page.goto(`${originOf(site)}/account`);
  await page.getByText("Signed in").waitFor();
  const [newTab] = await Promise.all([
    context.waitForEvent("page"),
    page.evaluate(address => { window.open(address); }, `${elsewhere()}/new-tab`),
  ]);
  await newTab.waitForLoadState();
  await newTab.close();
  await page.goto(`${elsewhere()}/left`);
  return session.close();
}

/** A file as text; of a zip, what is in it. */
function textOf(path: string) {
  return path.endsWith(".zip")
    ? execFileSync("unzip", ["-p", path], { encoding: "latin1", maxBuffer: 1 << 28 })
    : readFileSync(path, "latin1");
}

describe.skipIf(!existsSync(chromium.executablePath()))("the evidence of a signed-in session as files that others get to read", () => {
  it.each(["launched", "attached"] as const)("to be without anything that signs in, from a browser that the runner %s", async kind => {
    const { tracePath } = await recordSession(kind);

    const folder = join(root, "evidence");
    const files = readdirSync(folder).map(name => ({ name, text: textOf(join(folder, name)) }));
    expect(files.map(({ name }) => join(folder, name))).toContain(tracePath);
    const found = files.flatMap(({ name, text }) =>
      Object.entries(LOGIN).filter(([, value]) => text.includes(value)).map(([where]) => `${where} in ${name}`));
    expect(found).toEqual([]);
  });

  it("to be a list of the requests that still shows what was asked, and with what outcome", async () => {
    const { harPath } = await recordSession("launched");

    const { entries } = JSON.parse(readFileSync(harPath!, "utf8")).log;
    const asked = entries.map(({ request, response }: any) => `${request.method} ${request.url} ${response.status}`);
    expect(asked).toEqual(expect.arrayContaining([
      `GET ${originOf(site)}/account 200`,
      `POST ${originOf(site)}/api/session 200`,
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
