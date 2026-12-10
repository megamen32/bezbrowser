import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createBrowserFeatures } from '../extension/browser-features.js';

// This exercises real page/CDP semantics; it does not pretend to exercise
// chrome.downloads or installation of the extension in a full Chrome profile.
const executable = [process.env.BEZBROWSER_FEATURES_CDP_CHROME, '/tmp/chromium'].find(path => path && existsSync(path));

async function cdpFixture() {
  const directory = await mkdtemp(join(tmpdir(), 'bezbrowser-features-cdp-'));
  const server = createServer((_request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.end('<!doctype html><meta charset="utf-8"><title>Features CDP</title>' +
      '<input id="upload" type="file"><textarea id="plain"></textarea><div id="rich" contenteditable="true">Rich</div>' +
      '<button id="dialog" onclick="window.promptResult=prompt(\'synchronous click prompt\',\'\')">Prompt</button>' +
      '<script>document.querySelector("#rich").addEventListener("paste",e=>{' +
      'window.richHtml=e.clipboardData.getData("text/html");e.preventDefault();e.currentTarget.textContent="handled";});' +
      'document.querySelector("#upload").addEventListener("change",()=>{window.uploadChanged=true;});</script>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const child = spawn(executable, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-first-run',
    '--no-default-browser-check', '--remote-debugging-port=0', '--user-data-dir=' + directory, 'about:blank'],
  { stdio: ['ignore', 'ignore', 'pipe'] });
  let log = '', endpoint, socket, features, nextId = 0, rootSession, commandId = 0;
  const pending = new Map(), stored = {};
  const lease = { tabId: 1, leaseId: 'live-feature-lease', fence: 1, expiresAt: Date.now() + 120000, sessionGroup: { id: 'live-feature-session' } };
  const connection = { epoch: 'live-feature-epoch', leases: new Map([[1, lease]]), disconnected: false,
    isActive() { return !this.disconnected; } };
  async function close() {
    features?.dispose();
    connection.disconnected = true;
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(new Error('Fixture closed')); }
    pending.clear();
    socket?.close();
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit').catch(() => {});
      child.kill('SIGTERM');
      let timer;
      await Promise.race([exited, new Promise(resolve => { timer = setTimeout(resolve, 2000); })]);
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; }
    }
    await rm(directory, { recursive: true, force: true });
  }
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP browser did not start: ' + log)), 15000);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', code => { if (!endpoint) { clearTimeout(timer); reject(new Error('CDP browser exited ' + code + ': ' + log)); } });
      child.stderr.on('data', data => {
        log = (log + data.toString()).slice(-16000);
        const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(log);
        if (match && !endpoint) { endpoint = match[1]; clearTimeout(timer); resolve(); }
      });
    });
    socket = new WebSocket(endpoint);
    await once(socket, 'open');
    socket.addEventListener('message', event => {
      const message = JSON.parse(String(event.data));
      if (message.id) {
        const entry = pending.get(message.id);
        if (!entry) return;
        pending.delete(message.id); clearTimeout(entry.timer);
        if (message.error) entry.reject(new Error(message.error.message));
        else entry.resolve(message.result || {});
      } else if (message.sessionId === rootSession) features?.onEvent({ tabId: 1 }, message.method, message.params);
    });
    const send = (method, params = {}, sessionId = rootSession) => new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP timeout: ' + method)); }, 10000);
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' }, null);
    rootSession = (await send('Target.attachToTarget', { targetId, flatten: true }, null)).sessionId;
    const host = {
      chrome: {
        storage: { local: { async get(key) { return { [key]: stored[key] }; }, async set(value) { Object.assign(stored, structuredClone(value)); } } },
        debugger: { sendCommand(_target, method, params) { return send(method, params); } },
      },
      guard(command, conn) {
        if (conn.disconnected || conn.leases.get(1)?.leaseId !== command.lease?.leaseId)
          throw Object.assign(new Error('Fixture lease lost'), { code: 'LEASE_LOST' });
        if (Date.now() >= command.deadline) throw Object.assign(new Error('Fixture deadline elapsed'), { code: 'DEADLINE_EXCEEDED' });
      },
      async cdp(command, conn, method, params = {}, options = {}) {
        host.guard(command, conn);
        const result = await send(method, params, options.sessionId || rootSession);
        host.guard(command, conn);
        return result;
      },
    };
    features = createBrowserFeatures(host);
    const command = (operation, args = {}) => ({ id: 'feature-' + (++commandId), epoch: connection.epoch, operation,
      args: { tabId: 1, ...args }, lease: { ...lease }, sessionGroup: lease.sessionGroup, deadline: Date.now() + 15000 });
    const run = (operation, args) => features.run(command(operation, args), connection);
    const evaluate = async expression => {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result?.value;
    };
    const waitFor = async (fn, timeoutMs = 3000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const result = await fn();
        if (result) return result;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      throw new Error('Condition did not become true in live CDP fixture.');
    };
    await run('events.read', { domains: ['Page', 'Runtime', 'Log', 'Network'] });
    await send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await send('Page.navigate', { url: 'http://127.0.0.1:' + server.address().port });
    await waitFor(() => evaluate('Boolean(document.querySelector("#upload"))'));
    return { run, send, evaluate, waitFor, close, features, connection };
  } catch (error) {
    await close();
    throw error;
  }
}

test('real page CDP: upload payloads, MIME paste/copy, events and synchronous dialog handling',
  { skip: !executable && 'Set BEZBROWSER_FEATURES_CDP_CHROME to a CDP-capable Chrome/headless shell.', timeout: 60000 },
  async t => {
    const f = await cdpFixture();
    t.after(() => f.close());
    const uploadText = 'Payload checked in real File: Привет\n';
    const uploaded = await f.run('files.upload', { selector: '#upload',
      files: [{ name: 'live.txt', mimeType: 'text/plain', data: Buffer.from(uploadText).toString('base64') }] });
    assert.equal(uploaded.count, 1);
    assert.equal(await f.evaluate('document.querySelector("#upload").files[0].text()'), uploadText);
    assert.equal(await f.evaluate('window.uploadChanged'), true);

    await f.run('clipboard.write', { text: 'live clipboard text',
      items: [{ mimeType: 'text/html', data: '<b>rich HTML</b>' }] });
    const plain = await f.run('clipboard.paste', { selector: '#plain' });
    assert.equal(plain.insertedTextFallback, true);
    assert.equal(await f.evaluate('document.querySelector("#plain").value'), 'live clipboard text');
    const rich = await f.run('clipboard.paste', { selector: '#rich' });
    assert.equal(rich.handledByPage, true);
    assert.equal(rich.insertedTextFallback, false);
    assert.equal(await f.evaluate('window.richHtml'), '<b>rich HTML</b>');
    assert.equal(await f.evaluate('document.querySelector("#rich").textContent'), 'handled');
    await f.evaluate('document.querySelector("#plain").setSelectionRange(0,4);true');
    const copied = await f.run('clipboard.read', { source: 'page', selector: '#plain' });
    assert.equal(copied.items.find(item => item.mimeType === 'text/plain').data, 'live');

    const before = await f.run('logs.read');
    await f.evaluate('console.error("feature-live password=private-value");true');
    const logs = await f.run('logs.read', { cursor: before.cursor, contains: 'feature-live', waitMs: 2000 });
    assert.equal(logs.events[0].method, 'Runtime.consoleAPICalled');
    assert.doesNotMatch(JSON.stringify(logs), /private-value/);

    const box = await f.evaluate('(()=>{const r=document.querySelector("#dialog").getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()');
    await f.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...box, button: 'left', buttons: 1, clickCount: 1 });
    let clickSettled = false;
    const click = f.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...box, button: 'left', buttons: 0, clickCount: 1 });
    click.then(() => { clickSettled = true; }, () => { clickSettled = true; });
    const clickDialog = await f.run('dialogs.get', { waitMs: 2000 });
    assert.equal(clickDialog.dialog?.message, 'synchronous click prompt');
    await new Promise(resolve => setTimeout(resolve, 80));
    t.diagnostic('Input.dispatchMouseEvent(mouseReleased) settled before handling its synchronous prompt: ' + clickSettled);
    await f.run('dialogs.handle', { dialogId: clickDialog.dialog.dialogId, accept: true, promptText: 'click response' });
    await click;
    assert.equal(await f.evaluate('window.promptResult'), 'click response');

    let evaluationSettled = false;
    const evaluation = f.evaluate('window.evalPromptResult=prompt("blocking evaluation prompt","")');
    evaluation.then(() => { evaluationSettled = true; }, () => { evaluationSettled = true; });
    const evalDialog = await f.run('dialogs.get', { waitMs: 2000 });
    assert.equal(evalDialog.dialog?.message, 'blocking evaluation prompt');
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(evaluationSettled, false, 'Runtime.evaluate(prompt()) must remain pending until its dialog is handled.');
    await f.run('dialogs.handle', { dialogId: evalDialog.dialog.dialogId, accept: true, promptText: 'evaluate response' });
    assert.equal(await evaluation, 'evaluate response');
    t.diagnostic('Runtime.evaluate(prompt()) stayed pending; an independent dialogs.handle CDP call unblocked it.');
  });

