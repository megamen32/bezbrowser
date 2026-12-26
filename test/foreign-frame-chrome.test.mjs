// Password managers put their suggestion frame (chrome-extension://…) into the page when a login field gets
// focus. Chrome then detaches the debugger and refuses it for as long as that frame is in the page.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromeSkip, startFixture } from './page-scripts-chrome-fixture.mjs';

const form = `<!doctype html><title>form</title><form onsubmit="document.documentElement.dataset.sent=this.password.value;return false"><input name=username autocomplete=username>
<input type=password name=password autocomplete=current-password><button>Sign in</button></form>`;

// The stand-in does what the real ones do: a top-layer element whose shadow root holds the frame.
function suggestionExtension(t, mode) {
  const directory = mkdtempSync(join(tmpdir(), 'bezbrowser-suggestions-' + mode + '-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'suggestions', version: '1',
    content_scripts: [{ matches: ['<all_urls>'], js: ['content.js'], run_at: 'document_start' }],
    web_accessible_resources: [{ resources: ['list.html'], matches: ['<all_urls>'] }] }));
  writeFileSync(join(directory, 'list.html'), '<!doctype html><p>suggestions</p>');
  writeFileSync(join(directory, 'content.js'), `addEventListener('focusin', event => {
    if (event.target.localName !== 'input') return;
    const host = document.createElement('div'); host.popover = 'manual'; document.body.append(host);
    const frame = document.createElement('iframe'); frame.src = chrome.runtime.getURL('list.html');
    host.attachShadow({ mode: '${mode}' }).append(frame); host.showPopover();
    document.documentElement.dataset.shown = Number(document.documentElement.dataset.shown ?? 0) + 1;
  }, true);`);
  return directory;
}

for (const mode of ['open', 'closed']) {
  test('a login form stays usable next to a password manager with ' + mode + ' suggestions', { skip: chromeSkip }, async t => {
    const f = await startFixture(t, { label: 'foreign-frame-' + mode, pages: { '/': form, '/next': form, '/autofocus': form.replace('<input', '<input autofocus') }, otherExtensions: [suggestionExtension(t, mode)] });
    const evaluate = async (tabId, expression) => (await f.call('browser_evaluate', { tabId, expression })).result.value;
    const { tab: { tabId } } = await f.call('new_page', { url: f.origin + '/', active: false });
    await f.waitFor(async () => await evaluate(tabId, 'document.readyState') === 'complete');
    // The first page meets the suggestions, the second one is opened in a tab that already met them, the third
    // one gives the field the focus by itself.
    for (const path of ['/', '/next', '/autofocus']) {
      if (path !== '/') await f.call('browser_navigate', { tabId, url: f.origin + path });
      await f.waitFor(async () => await evaluate(tabId, 'location.pathname + document.readyState') === path + 'complete');
      const started = performance.now();
      const login = await f.call('browser_login', { tabId, username: 'someone', password: 'synthetic-pass', expectedHosts: ['127.0.0.1'], submit: true });
      assert.deepEqual([login.usernameFilled, login.passwordFilled, login.submitted], [true, true, true], path);
      assert.ok(performance.now() - started < 4000, 'a click in a background tab waited for a frame that is never drawn');
      assert.equal(await evaluate(tabId, 'document.documentElement.dataset.sent'), 'synthetic-pass', path);
      if (path === '/') assert.ok(Number(await evaluate(tabId, 'document.documentElement.dataset.shown')) > 0, 'the stand-in did not react to the focus');
    }
    const typed = await f.call('new_page', { url: f.origin + '/', active: false });
    await f.call('browser_type', { tabId: typed.tab.tabId, selector: '[name=password]', text: 'synthetic-type', clear: true, expectedHosts: ['127.0.0.1'] });
    assert.equal(await evaluate(typed.tab.tabId, `document.querySelector('[name=password]').value`), 'synthetic-type');
  });

  test('a page that already shows ' + mode + ' suggestions can be taken over', { skip: chromeSkip }, async t => {
    const page = form + `<script>addEventListener('load', () => setTimeout(() => document.querySelector('input').focus(), 300))</script>`;
    const f = await startFixture(t, { label: 'foreign-frame-before-' + mode, pages: { '/': page }, otherExtensions: [suggestionExtension(t, mode)] });
    const { tab: { tabId } } = await f.call('new_page', { url: f.origin + '/', active: true });
    await new Promise(done => setTimeout(done, 1500)); // the suggestions appear before the first command
    const { result } = await f.call('browser_evaluate', { tabId, expression: 'document.documentElement.dataset.shown' });
    assert.ok(Number(result.value) > 0);
  });
}
