import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { createExecutor } from '../extension/executor.js';
import { cursorExpression } from '../extension/cursor.js';
import { mockChrome } from './extension-fixtures.mjs';

test('native input keeps its CDP target, data and result even when visual feedback is unavailable', async t => {
  const { chrome, calls } = mockChrome({ sendCommand: async (_target, method) => {
    if (method === 'Runtime.evaluate') throw new Error('target has no HTML document');
    return { native: true };
  } });
  const executor = createExecutor({ chrome });
  t.after(() => executor.dispose());
  const connection = executor.createConnection('e', () => true);
  const lease = { tabId: 1, leaseId: 'lease', fence: 1, expiresAt: Date.now() + 60000 };
  executor.updateLease(connection, lease);
  const run = (id, operation, args) => executor.execute({ id, epoch: 'e', lease,
    operation, args: { tabId: 1, ...args } }, connection);
  assert.equal((await run('1', 'click', { x: 25, y: 50 })).clicked, true);
  assert.equal((await run('2', 'type', { text: 'secret-password' })).typed, true);
  const result = await run('3', 'cdp', { sessionId: 'frame-123', method: 'Input.dispatchKeyEvent',
    params: { type: 'rawKeyDown', key: 'Secret-Key-Name' } });
  assert.deepEqual(result, { native: true });
  const evals = calls.filter(c => c.args[1] === 'Runtime.evaluate');
  assert.equal(evals.length, 4);
  assert.deepEqual(evals[3].args[0], { tabId: 1, sessionId: 'frame-123' });
  assert.deepEqual(calls.at(-1).args[0], evals[3].args[0]);
  assert.ok(evals.every(c => !/secret-password|Secret-Key-Name/.test(c.args[2].expression)));
  assert.deepEqual(calls.filter(c => c.args[1] === 'Input.dispatchMouseEvent').map(c => c.args[2].type),
    ['mouseMoved', 'mousePressed', 'mouseReleased']);
  assert.deepEqual(calls.find(c => c.args[1] === 'Input.insertText').args[2], { text: 'secret-password' });
});

test('one inert cursor follows movement, presses and focused input, then removes itself', () => {
  function element() {
    return {
      style: { setProperty(name, value) { this[name] = value; } }, children: [], attributes: {},
      setAttribute(name, value) { this.attributes[name] = value; },
      append(...children) { this.children.push(...children); for (const child of children) {
        child.parentNode = this; child.isConnected = true;
      } },
      attachShadow({ mode }) { this.shadowMode = mode; return this.testShadow = element(); },
      closest() { return null; },
      animate() { return { cancel() {} }; },
      remove() { this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1); this.isConnected = false; },
    };
  }
  const page = element();
  const input = Object.assign(element(), { getBoundingClientRect: () =>
    ({ left: 20, right: 100, top: 40, bottom: 60, width: 80, height: 20 }) });
  const document = { documentElement: page, body: element(), activeElement: input, createElement: element,
    createElementNS: element, visibilityState: 'visible', elementFromPoint: () => input };
  let timer;
  const env = { document, innerWidth: 600, innerHeight: 400, matchMedia: () => ({ matches: false }),
    clearTimeout() {}, setTimeout(fn) { timer = fn; } };
  const paint = (method, params) => runInNewContext(cursorExpression(method, params), env);
  paint('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 10, y: 30 });
  const [host] = page.children;
  const [ring, , label] = host.testShadow.children;
  assert.equal(host.inert, true);
  assert.match(host.style.cssText, /pointer-events:none!important/);
  assert.equal(host.attributes['aria-hidden'], 'true');
  assert.equal(host.shadowMode, 'closed');
  assert.equal(host.style.transform, 'translate(10px,30px)');
  paint('Input.dispatchMouseEvent', { type: 'mousePressed', x: 22, y: 33 });
  assert.equal(host.style.transform, 'translate(22px,33px)');
  assert.equal(ring.style.display, 'block');
  assert.match(label.textContent, /Клик/);
  paint('Input.insertText', { text: 'Secret' });
  assert.match(label.textContent, /Ввод/);
  assert.doesNotMatch(label.textContent, /Secret/);
  assert.equal(host.style.transform, 'translate(60px,50px)');
  assert.equal(page.children.length, 1);
  timer();
  assert.equal(page.children.length, 0);
  document.visibilityState = 'hidden';
  assert.equal(paint('Input.insertText', { text: 'Secret' }), false);
  assert.equal(page.children.length, 0);
});
