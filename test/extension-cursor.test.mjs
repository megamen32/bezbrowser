import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { createExecutor } from '../extension/executor.js';
import { cursorExpression } from '../extension/cursor.js';
import { fakeTimers, mockChrome } from './extension-fixtures.mjs';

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

function cursorPage({ reducedMotion = false } = {}) {
  function element() {
    return {
      style: { setProperty(name, value) { this[name] = value; } }, children: [], attributes: {}, animations: [],
      get isConnected() { return this.root === true || Boolean(this.parentNode?.isConnected); },
      setAttribute(name, value) { this.attributes[name] = value; },
      append(...children) { for (const child of children) {
        child.remove(); this.children.push(child); child.parentNode = this;
      } },
      attachShadow({ mode }) {
        this.shadowMode = mode;
        this.testShadow = element(); this.testShadow.parentNode = this;
        return this.testShadow;
      },
      closest() { return null; },
      animate(keyframes, options) {
        const animation = { keyframes, options, cancelled: false, cancel() { this.cancelled = true; } };
        this.animations.push(animation); return animation;
      },
      remove() {
        if (!this.parentNode) return;
        const index = this.parentNode.children.indexOf(this);
        if (index >= 0) this.parentNode.children.splice(index, 1);
        this.parentNode = null;
      },
    };
  }
  const page = Object.assign(element(), { root: true });
  const input = Object.assign(element(), { getBoundingClientRect: () =>
    ({ left: 20, right: 100, top: 40, bottom: 60, width: 80, height: 20 }) });
  const document = { documentElement: page, body: element(), activeElement: input, createElement: element,
    createElementNS: element, visibilityState: 'visible', elementFromPoint: () => input };
  const timers = fakeTimers();
  const frames = new Set();
  const env = { document, innerWidth: 600, innerHeight: 400, matchMedia: () => ({ matches: reducedMotion }),
    performance: { now: timers.now }, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    requestAnimationFrame(fn) {
      const id = timers.setTimeout(() => { frames.delete(id); fn(timers.now()); }, 16);
      frames.add(id); return id;
    },
    cancelAnimationFrame(id) { timers.clearTimeout(id); frames.delete(id); },
  };
  const paint = (method, params) => runInNewContext(cursorExpression(method, params), env);
  const mouse = (type, x, y) => paint('Input.dispatchMouseEvent', { type, x, y });
  const state = () => document[Symbol.for('bezbrowser.actionCursor')];
  const position = () => {
    const transform = state().pointer.style.transform;
    return transform.slice(transform.indexOf('(') + 1).split(',').slice(0, 2).map(parseFloat);
  };
  return { document, page, paint, mouse, state, position, advance: timers.advance, frames, timers: timers.timers };
}

test('one inert cursor survives pauses and retargets smoothly from its rendered position', () => {
  const p = cursorPage();
  assert.equal(p.mouse('mouseMoved', 10, 30), true);
  const { host, surface } = p.state();
  assert.equal(host.inert, true);
  assert.match(host.style.cssText, /pointer-events:none!important/);
  assert.equal(host.attributes['aria-hidden'], 'true');
  assert.equal(host.shadowMode, 'closed');
  assert.deepEqual(p.position(), [10, 30]);

  p.advance(2000);
  assert.equal(p.state().host, host);
  assert.equal(surface.style.opacity, '1');
  assert.equal(p.frames.size, 0, 'a stationary cursor must not keep an animation loop running');

  p.mouse('mouseMoved', 410, 230);
  assert.deepEqual(p.position(), [10, 30], 'a new destination must not teleport the arrow');
  p.advance(80);
  const midway = p.position();
  assert.ok(midway[0] > 10 && midway[0] < 410);
  assert.ok(midway[1] > 30 && midway[1] < 230);

  p.mouse('mouseMoved', 100, 300);
  assert.deepEqual(p.position(), midway, 'retargeting must keep the last rendered position');
  p.advance(16);
  const retargeted = p.position();
  assert.ok(retargeted[0] < midway[0] && retargeted[0] > 100);
  assert.ok(retargeted[1] > midway[1] && retargeted[1] < 300);
  p.advance(500);
  assert.deepEqual(p.position(), [100, 300]);
  assert.equal(p.page.children.length, 1);
  assert.equal(p.state().host, host);
  assert.equal(p.frames.size, 0);
});

test('pressing the movement destination preserves the flight and marks the actual click point', () => {
  const p = cursorPage();
  const withoutPress = cursorPage();
  for (const fixture of [p, withoutPress]) {
    fixture.mouse('mouseMoved', 10, 30);
    fixture.mouse('mouseMoved', 410, 230);
    fixture.advance(48);
  }
  const beforePress = p.position();
  p.mouse('mousePressed', 410, 230);
  assert.deepEqual(p.position(), beforePress);
  const { ring, label, host } = p.state();
  assert.equal(parseFloat(ring.style.left) + 12, 410);
  assert.equal(parseFloat(ring.style.top) + 12, 230);
  assert.equal(ring.animations.length, 1);
  assert.equal(ring.animations[0].cancelled, false);
  assert.equal(label.textContent, 'Клик');

  p.advance(16); withoutPress.advance(16);
  assert.deepEqual(p.position(), withoutPress.position(), 'the press must not restart the movement easing');
  p.advance(1100);
  assert.deepEqual(p.position(), [410, 230]);
  assert.equal(label.style.opacity, '0', 'action text is transient');
  assert.equal(host.isConnected, true, 'the arrow stays after action text disappears');
});

test('activity resets the minute idle timeout and revives the cursor during its fade', () => {
  const p = cursorPage();
  p.mouse('mouseMoved', 10, 30);
  const { host, surface, ring, label } = p.state();
  p.advance(59000);
  assert.equal(surface.style.opacity, '1');

  p.mouse('mouseWheel', 30, 50);
  assert.equal(label.textContent, 'Прокрутка');
  assert.equal(ring.animations.length, 0, 'scrolling does not pretend to click');
  p.advance(59999);
  assert.equal(host.isConnected, true);
  assert.equal(surface.style.opacity, '1');
  p.advance(1);
  assert.equal(surface.style.opacity, '0');
  assert.equal(host.isConnected, true, 'fade keeps the overlay available for revival');

  p.advance(90);
  p.mouse('mouseMoved', 30, 50);
  assert.equal(surface.style.opacity, '1');
  p.advance(180);
  assert.equal(p.state().host, host, 'the old fade callback must not remove a revived cursor');
  p.advance(59819);
  assert.equal(surface.style.opacity, '1');
  p.advance(1);
  assert.equal(surface.style.opacity, '0');
  p.advance(180);
  assert.equal(host.isConnected, false);
  assert.equal(p.state(), undefined);
  assert.equal(p.page.children.length, 0);
  assert.equal(p.frames.size, 0);
  assert.equal(p.timers.size, 0);
});

test('hidden tabs stay untouched and reduced motion preserves focused input feedback without exposing text', () => {
  const p = cursorPage({ reducedMotion: true });
  p.document.visibilityState = 'hidden';
  assert.equal(p.paint('Input.insertText', { text: 'Secret' }), false);
  assert.equal(p.page.children.length, 0);
  p.document.visibilityState = 'visible';

  p.mouse('mouseMoved', 10, 30);
  p.mouse('mouseMoved', 410, 230);
  assert.deepEqual(p.position(), [410, 230]);
  assert.equal(p.frames.size, 0);
  p.paint('Input.insertText', { text: 'Secret' });
  const { host, label, surface, ring } = p.state();
  assert.deepEqual(p.position(), [60, 50]);
  assert.equal(label.textContent, 'Ввод');
  assert.doesNotMatch(label.textContent, /Secret/);

  p.document.activeElement = p.document.body;
  p.paint('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Secret-Key' });
  assert.deepEqual(p.position(), [60, 50], 'page shortcuts retain the previous pointer position');
  assert.equal(label.textContent, 'Клавиша');
  p.mouse('mousePressed', 60, 50);
  assert.equal(surface.animations.length, 0);
  assert.equal(ring.animations.length, 0);
  assert.equal(p.frames.size, 0);
  p.advance(59999);
  assert.equal(host.isConnected, true);
  p.advance(1);
  assert.equal(host.isConnected, false, 'reduced motion does not wait for a fade animation');
  assert.equal(p.timers.size, 0);
});
