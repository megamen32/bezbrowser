import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { dirname, join, extname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPageContent } from '../extension/content-adapters.js';

const executablePath = process.env.BEZBROWSER_PRODUCT_CHROME;
const require = createRequire(import.meta.url);
async function browser(t) {
  const moduleName = process.env.BEZBROWSER_PLAYWRIGHT_MODULE
    ?? (process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES ? join(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES, 'playwright') : 'playwright');
  const { chromium } = require(moduleName);
  const instance = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  t.after(() => instance.close()); return instance;
}

test('real Chromium extracts visible DOM, shadow text and selection while excluding password values', { skip: !executablePath }, async t => {
  const instance = await browser(t); const page = await instance.newPage();
  await page.route('https://content.test/**', route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><title>DOM fixture</title>
    <h1>Visible heading</h1><p id="chosen">Selected paragraph</p><p hidden>hidden confidential text</p>
    <input type="text" value="ordinary input"><input type="password" value="secret-password"><div style="display:none">hidden style</div>
    <div id="shadow"></div><script>document.getElementById('shadow').attachShadow({mode:'open'}).innerHTML='<p>Shadow content</p>';</script>` }));
  await page.goto('https://content.test/');
  const result = await page.evaluate(readPageContent, { format: 'text', maxChars: 10000 });
  assert.match(result.text, /Visible heading/); assert.match(result.text, /Shadow content/); assert.match(result.text, /ordinary input/);
  assert.doesNotMatch(result.text, /secret-password|hidden confidential|hidden style/);
  await page.locator('input[type=text]').fill('<img src=x onerror=alert(1)>');
  const html = await page.evaluate(readPageContent, { format: 'html', maxChars: 10000 });
  assert.match(html.text, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(html.text, /<img src=x/);
  await page.evaluate(() => getSelection().selectAllChildren(document.getElementById('chosen')));
  const selected = await page.evaluate(readPageContent, { kind: 'selection', maxChars: 10000 });
  assert.equal(selected.text, 'Selected paragraph');
});

test('real Chromium renders the panel and sends selected context with attached tabs', { skip: !executablePath }, async t => {
  const instance = await browser(t); const page = await instance.newPage({ viewport: { width: 390, height: 900 } });
  const extension = join(dirname(fileURLToPath(import.meta.url)), '..', 'extension'); const errors = [];
  page.on('pageerror', failure => errors.push(failure.message));
  await page.route('https://bezbrowser-ui.test/**', async route => {
    const name = basename(new URL(route.request().url()).pathname);
    const contentType = { '.js': 'application/javascript', '.css': 'text/css', '.html': 'text/html' }[extname(name)] ?? 'application/octet-stream';
    try { await route.fulfill({ contentType, body: await readFile(join(extension, name)) }); }
    catch { await route.fulfill({ status: 404, body: 'missing' }); }
  });
  await page.addInitScript(() => {
    const event = () => ({ addListener() {}, removeListener() {} });
    const tabs = [{ tabId: 1, title: 'Release notes', url: 'https://example.test/notes', windowId: 1, active: true },
      { tabId: 2, title: 'Project plan', url: 'https://example.test/plan', windowId: 1, active: false }];
    const state = { thread: null, paused: null, requests: [], status: { state: 'connected' } };
    window.__productCalls = [];
    window.chrome = { runtime: { async sendMessage(message) {
      window.__productCalls.push(message);
      const { action, args } = message;
      if (action === 'tabs') return { ok: true, result: tabs };
      if (action === 'state') return { ok: true, result: state };
      if (action === 'context') return { ok: true, result: { ...tabs[0], selectedText: 'A selected passage' } };
      if (action === 'send') {
        state.thread = { tabId: 1, title: tabs[0].title, url: tabs[0].url,
          messages: [{ id: 'm1', requestId: 'q1', role: 'user', text: args.text, context: args.context, createdAt: Date.now(), state: 'pending' }] };
        return { ok: true, result: { requestId: 'q1', status: 'pending' } };
      }
      if (action === 'provider.read') return { ok: true, result: { endpoint: '', model: '', enabled: false, hasToken: false } };
      if (action === 'pause') { state.paused = { paused: true }; return { ok: true, result: { paused: true } }; }
      if (action === 'resume') { state.paused = null; return { ok: true, result: { paused: false } }; }
      return { ok: true, result: {} };
    } }, storage: { onChanged: event() },
    tabs: { async query() { return [{ id: 1, windowId: 1 }]; }, onActivated: event(), onUpdated: event(), onRemoved: event() } };
  });
  await page.goto('https://bezbrowser-ui.test/sidepanel.html');
  await page.getByRole('button', { name: 'Release notes' }).waitFor();
  await page.getByRole('button', { name: 'Выделение', exact: true }).click();
  await page.getByText('Выделение · 18 знаков').waitFor();
  await page.getByRole('button', { name: '@ Вкладки', exact: true }).click();
  await page.getByRole('searchbox').fill('Project');
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Прикрепить выбранные' }).click();
  await page.getByRole('textbox', { name: 'Сообщение' }).fill('Summarize the selected text and compare it with the plan.');
  await page.getByRole('button', { name: 'Отправить сообщение' }).click();
  await page.getByText('В очереди агенту', { exact: true }).waitFor();
  const sent = await page.evaluate(() => window.__productCalls.find(message => message.action === 'send'));
  assert.equal(sent.args.context.primary.selectedText, 'A selected passage');
  assert.equal(sent.args.context.mentions[0].tabId, 2);
  assert.equal(sent.args.mode, 'agent');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.getByRole('button', { name: 'Приостановить', exact: true }).click();
  await page.getByText('Управление остановлено. Вы можете работать со страницей самостоятельно.').waitFor();
  await page.getByRole('button', { name: 'Продолжить управление', exact: true }).click();
  if (process.env.BEZBROWSER_PRODUCT_SCREENSHOT) await page.screenshot({ path: process.env.BEZBROWSER_PRODUCT_SCREENSHOT });
  assert.deepEqual(errors, []);
});
