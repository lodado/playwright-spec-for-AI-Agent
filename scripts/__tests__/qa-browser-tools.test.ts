import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { chromium, type Browser } from '@playwright/test';
import { startQaBrowserTools } from '../qa-browser-tools.mjs';
import { requestCheckpoint } from '../qa-checkpoint.mjs';
import { requestUploadFixture } from '../qa-upload-fixture.mjs';
import { normalizeBrowseDecision } from '../judge-verdict.mjs';
import { buildBrowseChecklist } from '../spec-annotation-reader.mjs';
import { evidenceIo } from "./test-node-io.mjs";

const root = mkdtempSync(join(tmpdir(), 'qa-tools-test-'));
const fixture = join(root, 'fixture.txt');
writeFileSync(fixture, 'approved fixture bytes');
const checks = [{ checkId: 'chk_upload', item: 'upload a file', liveRunPolicy: 'executable-interaction', uploadFixtures: { upload: fixture } },
  { checkId: 'chk_read', item: 'read the dialog', liveRunPolicy: 'executable-readonly' }];
let browser: Browser;
let origin: string;
const app = createServer((_req, res) => res.end('<div role="dialog">Transient dialog</div><input type="file" onchange="window.uploads=(window.uploads||0)+1">'));
beforeAll(async () => {
  await new Promise<void>(resolve => app.listen(0, '127.0.0.1', resolve));
  const address = app.address();
  if (!address || typeof address === 'string') throw new Error('missing server address');
  origin = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
  await new Promise<void>(resolve => app.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

async function withTools(run: (state: any) => Promise<void>, documents: Array<{ name: string; text: string }> = []) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(origin);
  const session = { context, evidence: { screenshots: [], ariaSnapshots: [], violations: [] } };
  const tools = await startQaBrowserTools({ session, plannedChecks: checks, documents, allowedOrigins: [origin], evidenceDir: root, label: 'test' });
  const call = async (body: object, headers: object = {}) => fetch(tools.url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tools.token}`, ...headers }, body: JSON.stringify(body),
  });
  try { await run({ page, context, session, tools, call }); }
  finally { await tools.close(); await context.close(); }
}

it('does not let a selector escape into an iframe file input', async () => withTools(async ({ page, call }) => {
  await page.evaluate(() => { const frame = document.createElement('iframe'); frame.srcdoc = '<input type="file">'; document.body.append(frame); });
  await page.frameLocator('iframe').locator('input').waitFor({ state: 'attached' });
  const response = await call({ action: 'upload', checkId: 'chk_upload', fixture: 'upload', url: page.url(),
    selector: 'iframe >> internal:control=enter-frame >> input[type=file]' });
  expect(response.ok).toBe(false);
  expect(JSON.stringify(await response.json())).toContain('main-frame');
}));

it('binds upload receipts and intermediate snapshots to their own check', () => {
  const snapshot = join(root, 'owned.yaml');
  writeFileSync(snapshot, '- text: Upload complete');
  const other = { ...checks[0], checkId: 'chk_other' };
  const evidence = { ariaSnapshots: [snapshot], checkpoints: [{ checkId: 'chk_upload', evidenceRefs: [snapshot] }],
    uploads: [{ checkId: 'chk_upload', receiptId: 'upload_1', path: fixture, sha256: 'a'.repeat(64) }] };
  const decision = normalizeBrowseDecision({ checks: [checks[0], other].map(check => ({
    checkId: check.checkId, result: 'pass', detail: 'Saw "Upload complete"', evidenceRefs: [snapshot], uploadRefs: ['upload_1'],
  })) }, { ...evidenceIo, plannedChecks: [checks[0], other], runnerEvidence: evidence });
  expect(decision.checks.map(check => check.result)).toEqual(['pass', 'manual_review']);
  expect(decision.checks[1].evidenceRefs).toEqual([]);
  expect(decision.checks[1].uploadRefs).toEqual([]);
});

it('does not turn available fixture defaults into a readonly upload requirement', () => {
  const snapshot = join(root, 'readonly.yaml');
  writeFileSync(snapshot, '- text: Readonly content');
  const planned = { ...checks[1], uploadFixtures: { upload: fixture }, requiredUploadFixtures: {} };
  const decision = normalizeBrowseDecision({ status: 'pass', checks: [{ checkId: planned.checkId, result: 'pass', detail: 'Saw "Readonly content"' }] },
    { ...evidenceIo, plannedChecks: [planned], runnerEvidence: { ariaSnapshots: [snapshot] } });
  expect(decision.status).toBe('pass');
});

it('carries inherited fixture capability separately from explicit upload requirements', () => {
  const checklist = buildBrowseChecklist({ scenarios: [{ scenarioId: 'S', fixtures: { upload: 'default.pdf' }, tests: [
    { title: 'read', liveRunPolicy: 'executable-readonly' },
    { title: 'upload', liveRunPolicy: 'executable-interaction', fixtures: { upload: 'override.pdf' } },
  ] }] });
  expect(checklist[0].fixtures).toEqual({ upload: 'default.pdf' });
  expect(checklist[0].requiredUploadFixtures).toBeUndefined();
  expect(checklist[1].fixtures).toEqual({ upload: 'override.pdf' });
  expect(checklist[1].requiredUploadFixtures).toEqual({ upload: 'override.pdf' });
});

it('retains per-check evidence after a transient dialog disappears', async () => withTools(async ({ page, session, call }) => {
  const captured = await (await call({ action: 'capture', checkId: 'chk_read', url: page.url() })).json();
  expect(captured.evidenceRefs.some((file: string) => file.endsWith('.yaml'))).toBe(true);
  await page.getByRole('dialog').evaluate((el: HTMLElement) => el.remove());
  expect(session.evidence.checkpoints[0].checkId).toBe('chk_read');
  expect(readFileSync(session.evidence.ariaSnapshots[0], 'utf8')).toContain('Transient dialog');
  const result = normalizeBrowseDecision({ status: 'pass', checks: [{ checkId: 'chk_read', result: 'pass', detail: 'Saw "Transient dialog"' }] }, { ...evidenceIo, plannedChecks: [checks[1]], runnerEvidence: session.evidence });
  expect(result.status).toBe('pass');
}));

async function captureOf(html: string, { page, call }: any): Promise<string[]> {
  await page.setContent(html);
  const { evidenceRefs } = await (await call({ action: 'capture', checkId: 'chk_read', url: page.url() })).json();
  return readFileSync(evidenceRefs.find((file: string) => file.endsWith('.yaml')), 'utf8').split('\n');
}

it('to be: a capture without what password fields hold, and with everything else that the page shows', async () => withTools(async state => {
  expect(await captureOf(`
    <label>Key <input type="password" value="hunter two"></label>
    <label>Hinted <input type="password" placeholder="Paste it" value="hunter: 2"></label>
    <label>Key: live <input type="password" value="12345"></label>
    <label>Owner <input value="Ada"></label>
    <p>Hunter two sent 12345 and 123456.</p>`, state)).toEqual([
    '- text: Key',
    '- textbox "Key": [redacted]',
    '- text: Hinted',
    '- textbox "Hinted":',
    '  - /placeholder: Paste it',
    '  - text: [redacted]',
    '- text: "Key: live"',
    `- 'textbox "Key: live"': [redacted]`,
    '- text: Owner',
    '- textbox "Owner": Ada',
    '- paragraph: Hunter two sent 12345 and 123456.',
  ]);
}));

// What is around a field is named by everything in it, the content of the field included.
it('to be: a capture without it in the names around the field either', async () => withTools(async state => {
  expect(await captureOf(`
    <table>
      <tr><th>Live: key</th><td><input type="password" value='it&apos;s "q": x'></td></tr>
      <tr><th>Seats 4</th><td>4 of 40 <input type="password" value="4"></td></tr>
      <tr><th>Path</th><td><input type="password" value="/a/b/"></td></tr>
    </table>
    <label><input type="checkbox"> Use <input type="password" value="hunter two"> for it</label>`, state)).toEqual([
    '- table:',
    '  - rowgroup:',
    `    - 'row "Live: key [redacted]"':`,
    `      - 'rowheader "Live: key"'`,
    `      - 'cell "[redacted]"':`,
    '        - textbox: [redacted]',
    '    - row "Seats [redacted] [redacted] of 40 [redacted]":',
    '      - rowheader "Seats [redacted]"',
    '      - cell "[redacted] of 40 [redacted]":',
    '        - text: 4 of 40',
    '        - textbox: [redacted]',
    '    - row "Path [redacted]":',
    '      - rowheader "Path"',
    '      - cell [redacted]:',
    '        - textbox: [redacted]',
    '- checkbox "Use [redacted] for it"',
    '- text: Use',
    '- textbox: [redacted]',
    '- text: for it',
  ]);
}));

it.each([
  ['/plans', '/plans'],
  ['/help?jwt=abc', '/help?[redacted]'],
  ['/help?abc', '/help?[redacted]'],
  ['https://ada:abc@shop.test/cart?id=1#abc=1', 'https://shop.test/cart?[redacted]#[redacted]'],
  ['#', '"#"'],
  ['#/', '"#/"'],
  ['#pricing', '"#pricing"'],
  ['#section-2', '"#section-2"'],
  ['#/settings/members', '"#/settings/members"'],
  ['/app#access_token=abc', '/app#[redacted]'],
  ['/app#eyJhbGciOiJub25lIn0.eyJzdWIiOiIxIn0.', '/app#[redacted]'],
  ['#/reset/k3Jx9QpLw2', '"#[redacted]"'],
  ['#kJxQpLwZrT', '"#[redacted]"'],
])('to be: the link address %s in a capture as %s', async (address, shown) => withTools(async state => {
  expect(await captureOf(`<a href="${address}">Go</a>`, state)).toEqual(['- link "Go":', `  - /url: ${shown}`]);
}));

it('to be: checkpoints and receipts that name their page without its query and fragment', async () => withTools(async ({ page, session, call }) => {
  await page.goto(`${origin}/settings?sid=abc#access_token=abc`);
  const target = { checkId: 'chk_upload', url: page.url() };
  const checkpoint = await (await call({ action: 'capture', ...target })).json();
  const receipt = await (await call({ action: 'upload', fixture: 'upload', ...target })).json();
  expect([checkpoint.url, receipt.url]).toEqual([`${origin}/settings`, `${origin}/settings`]);
  expect(session.evidence).toMatchObject({ checkpoints: [checkpoint], uploads: [receipt] });
  expect(JSON.parse(readFileSync(receipt.receiptPath, 'utf8')).url).toBe(`${origin}/settings`);
}));

it('uploads only declared bytes on the target page and does not duplicate a retry', async () => withTools(async ({ page, session, call }) => {
  const request = { action: 'upload', checkId: 'chk_upload', fixture: 'upload', url: page.url() };
  const first = await (await call(request)).json();
  expect(first.receiptId).toBeTruthy();
  expect(await page.locator('input').evaluate(async (el: HTMLInputElement) => el.files?.[0].text())).toBe('approved fixture bytes');
  expect(await (await call(request)).json()).toEqual(first);
  expect(await page.evaluate('window.uploads')).toBe(1);
  expect(session.evidence.uploads).toHaveLength(1);
  expect(session.evidence.uploads[0].sha256).toMatch(/^[0-9a-f]{64}$/);
}));

it('rejects forged IDs, undeclared files, cross-origin requests and browser-origin calls', async () => withTools(async ({ page, call }) => {
  for (const body of [
    { action: 'capture', checkId: 'forged', url: page.url() },
    { action: 'capture', checkId: 'chk_read', url: 'https://example.com' },
    { action: 'upload', checkId: 'chk_read', fixture: 'upload', url: page.url() },
    { action: 'upload', checkId: 'chk_upload', fixture: '/etc/passwd', url: page.url() },
  ]) expect((await call(body)).ok).toBe(false);
  const body = { action: 'capture', checkId: 'chk_read', url: page.url() };
  expect((await call(body, { Authorization: 'Bearer wrong' })).status).toBe(403);
  expect((await call(body, { Origin: origin })).status).toBe(403);
}));

it('refuses ambiguous tabs instead of silently capturing or uploading to the wrong one', async () => withTools(async ({ page, context, call }) => {
  await (await context.newPage()).goto(page.url());
  const result = await call({ action: 'upload', checkId: 'chk_upload', fixture: 'upload', url: page.url() });
  expect(result.ok).toBe(false);
  expect(JSON.stringify(await result.json())).toMatch(/exactly one/i);
}));

it('to be: the shell checkpoint command captures evidence owned by the named check', async () => withTools(async ({ page, session, tools }) => {
  const env = { QA_BROWSER_TOOLS_URL: tools.url, QA_BROWSER_TOOLS_TOKEN: tools.token };
  const captured = await requestCheckpoint({ checkId: 'chk_read', url: page.url(), env });
  expect(captured.checkId).toBe('chk_read');
  expect(captured.evidenceRefs.filter((file: string) => file.endsWith('.yaml'))).toHaveLength(1);
  expect(session.evidence.checkpoints.map((checkpoint: any) => checkpoint.checkId)).toEqual(['chk_read']);
}));

it('to be: a second server on one browser keeps the first one\'s files and lists only its own captures and uploads', async () => withTools(async ({ page, session, tools, call }) => {
  const target = { checkId: 'chk_upload', url: page.url() };
  const first = await (await call({ action: 'capture', ...target })).json();
  await call({ action: 'upload', fixture: 'upload', ...target });
  const again = await startQaBrowserTools({ session, plannedChecks: checks, allowedOrigins: [origin], evidenceDir: root, label: 'test' });
  try {
    const { evidenceRefs } = await requestCheckpoint({ ...target, env: { QA_BROWSER_TOOLS_URL: again.url, QA_BROWSER_TOOLS_TOKEN: again.token } });
    expect(evidenceRefs.filter((file: string) => first.evidenceRefs.includes(file))).toEqual([]);
    expect(again.ownEvidence).toMatchObject({ checkpoints: [{ checkId: 'chk_upload', evidenceRefs }], uploads: [] });
    expect(tools.ownEvidence).toMatchObject({ checkpoints: [first], uploads: [{ receiptId: 'upload_1' }] });
  } finally { await again.close(); }
}));

const DOCUMENTS = [{ name: 'basic', text: '# basic\nGiven: the plan is "Basic"\n' }, { name: 'enterprise', text: '# enterprise\n' }];

it.each(['basic', 'basic.md'])('to be: the document named %s, and on record which ones the agent opened', async name => withTools(async ({ tools, call }) => {
  const first = await call({ action: 'read', document: name });
  await call({ action: 'read', document: name });
  expect(await first.json()).toEqual(DOCUMENTS[0]);
  expect(tools.ownEvidence.documents).toEqual(['basic']);
}, DOCUMENTS));

it.each([['a name that is not on the list', 'pro'], ['a file path', '../basic'], ['another file', '/etc/passwd'], ['no name', undefined]])(
  'to be: %s refused, with the names it may use', async (_case, document) => withTools(async ({ tools, call }) => {
    const response = await call({ action: 'read', document });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/basic, enterprise/);
    expect(tools.ownEvidence.documents).toEqual([]);
  }, DOCUMENTS));

it('to be: no document to read in a session that judges a test', async () => withTools(async ({ call }) => {
  expect((await call({ action: 'read', document: 'basic' })).status).toBe(400);
}));

it('to be: the shell command prints a document as its plain text', async () => withTools(async ({ tools }) => {
  const script = fileURLToPath(new URL('../qa-read-document.mjs', import.meta.url));
  const env = { ...process.env, QA_BROWSER_TOOLS_URL: tools.url, QA_BROWSER_TOOLS_TOKEN: tools.token };
  const { stdout } = await promisify(execFile)(process.execPath, [script, 'basic'], { env });
  expect(stdout).toBe('# basic\nGiven: the plan is "Basic"\n\n');
  await expect(promisify(execFile)(process.execPath, [script, 'pro'], { env })).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('basic, enterprise') });
}, DOCUMENTS));

it('to be: a sandboxed shell command reaches the server through a file when it has no network', async () => {
  const server = createServer((req, res) => res.end(JSON.stringify({ host: req.headers.host })));
  const socket = join(root, 'tools.sock');
  await new Promise<void>(resolve => server.listen(socket, resolve));
  const env = { QA_BROWSER_TOOLS_URL: 'http://127.0.0.1:1/', QA_BROWSER_TOOLS_TOKEN: 'token', QA_BROWSER_TOOLS_SOCKET: socket };
  expect(await requestCheckpoint({ checkId: 'chk_read', url: origin, env })).toEqual({ host: '127.0.0.1:1' });
  await new Promise(resolve => server.close(resolve));
});

it('to be: the shell checkpoint command reports a refusal instead of returning evidence', async () => withTools(async ({ page, session, tools }) => {
  const env = { QA_BROWSER_TOOLS_URL: tools.url, QA_BROWSER_TOOLS_TOKEN: tools.token };
  await expect(requestCheckpoint({ checkId: 'forged', url: page.url(), env })).rejects.toThrow(/check ID/i);
  await expect(requestCheckpoint({ checkId: 'chk_read', url: page.url(), env: {} })).rejects.toThrow(/QA_BROWSER_TOOLS_URL/);
  expect(session.evidence.checkpoints).toHaveLength(0);
}));

it('to be: the shell upload command attaches only the declared bytes and returns a receipt for its check', async () => withTools(async ({ page, session, tools }) => {
  const env = { QA_BROWSER_TOOLS_URL: tools.url, QA_BROWSER_TOOLS_TOKEN: tools.token };
  const receipt = await requestUploadFixture({ checkId: 'chk_upload', url: page.url(), fixture: 'upload', env });
  expect(receipt.checkId).toBe('chk_upload');
  expect(await page.locator('input').evaluate(async (el: HTMLInputElement) => el.files?.[0].text())).toBe('approved fixture bytes');
  expect(session.evidence.uploads).toHaveLength(1);
  await expect(requestUploadFixture({ checkId: 'chk_read', url: page.url(), fixture: 'upload', env })).rejects.toThrow(/does not authorize/);
  expect(session.evidence.uploads).toHaveLength(1);
}));

it('does not accept an upload-dependent pass without a runner receipt', () => {
  const snapshot = join(root, 'completed.yaml');
  writeFileSync(snapshot, '- text: Upload complete');
  const raw = { checks: [{ checkId: 'chk_upload', result: 'pass', detail: 'Saw "Upload complete"', uploadRefs: ['invented'] }] };
  const result = normalizeBrowseDecision(raw, { ...evidenceIo, plannedChecks: checks.slice(0, 1), runnerEvidence: { ariaSnapshots: [snapshot] } });
  expect(result.status).toBe('manual_review');
  expect(result.summary).toMatch(/upload.*receipt/i);
});
