// Chrome drops presses and keys until a page has painted for the first time, and a background tab never paints.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startFixture, windowedSkip } from './page-scripts-chrome-fixture.mjs';
import { suggestionExtension } from './suggestion-extension.mjs';

const form = `<!doctype html><title>form</title><form onsubmit="document.documentElement.dataset.sent=this.password.value;return false">
<input name=username><input type=password name=password><button>Change</button></form>`;

test('the second page of a sign-in in a background tab gets clicks and keys', { skip: windowedSkip }, async t => {
  const f = await startFixture(t, { label: 'background-input', windowed: true, pages: { '/': form, '/next': form }, otherExtensions: [suggestionExtension(t, 'closed')] });
  const { tab: { tabId } } = await f.call('new_page', { url: f.origin + '/', active: false });
  await f.call('new_page', { url: f.origin + '/', active: true });
  const evaluate = async expression => (await f.call('browser_evaluate', { tabId, expression })).result.value;
  const loaded = path => f.waitFor(async () => await evaluate('location.pathname + document.readyState') === path + 'complete');
  await loaded('/');
  await f.call('browser_login', { tabId, username: 'someone', password: 'synthetic-pass', expectedHosts: ['127.0.0.1'], submit: true });
  assert.equal(await evaluate('document.documentElement.dataset.sent'), 'synthetic-pass');
  await f.call('browser_navigate', { tabId, url: f.origin + '/next' });
  await loaded('/next');
  assert.equal(await evaluate('document.visibilityState'), 'hidden', 'the check needs a tab that Chrome does not draw');
  await f.call('browser_type', { tabId, selector: '[name=password]', text: 'synthetic-new', clear: true, expectedHosts: ['127.0.0.1'] });
  await f.call('browser_click', { tabId, selector: 'button' });
  assert.equal(await evaluate('document.documentElement.dataset.sent'), 'synthetic-new', 'the press did not reach the page');
  await f.call('browser_navigate', { tabId, url: f.origin + '/' });
  await loaded('/');
  await f.call('browser_key', { tabId, key: 'Shift' });
  assert.equal(await evaluate(`performance.eventCounts.get('keydown')`), 1, 'the key did not reach the page');
});
