import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { on, once } from 'node:events';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import WebSocket from 'ws';

const { BEZBROWSER_CHROME, RUST_BRIDGE } = process.env;
const extensionsPage = 'chrome://extensions/';

function startChild(cleanup, binary, args, options) {
  const child = spawn(binary, args, options);
  const closed = once(child, 'close');
  cleanup.push(async () => { child.kill(); await closed; });
  return { child, closed };
}

async function nextLine(lines, pattern) {
  let line;
  while (!(line = await lines.next()).done) {
    const match = pattern.exec(line.value);
    if (match) return match;
  }
  assert.fail(`Process stopped before logging ${pattern}`);
}

async function reloadExtension(browserDebuggerUrl, id, signal) {
  const { host } = new URL(browserDebuggerUrl);
  const target = await fetch(`http://${host}/json/new?${extensionsPage}`, { method: 'PUT', signal });
  assert.ok(target.ok, 'Chrome must open its extensions page in the disposable profile');
  const { webSocketDebuggerUrl } = await target.json();
  const socket = new WebSocket(webSocketDebuggerUrl, { handshakeTimeout: 5000 });
  try {
    await once(socket, 'open');
    const messages = on(socket, 'message', { signal, close: ['close'] });
    socket.send(JSON.stringify({ id: 1, method: 'Runtime.enable' }));
    for await (const [raw] of messages) {
      const { id: replyId, method, params, error, result } = JSON.parse(raw);
      assert.ok(!error, `DevTools request failed: ${raw}`);
      if (replyId === 2) {
        assert.ok(result && !result.exceptionDetails, `Chrome rejected the extension reload: ${raw}`);
        return;
      }
      // /json/new can return before WebUI commits. Ignore the initial blank
      // context and wait for Chrome's actual extensions page context.
      if (method !== 'Runtime.executionContextCreated' ||
          params.context.origin !== 'chrome://extensions' || !params.context.auxData?.isDefault) continue;
      // Use the same operations as the extensions page, including its
      // acknowledgment of unpacked reload errors rather than just navigation.
      socket.send(JSON.stringify({
        id: 2, method: 'Runtime.evaluate', params: {
          contextId: params.context.id, awaitPromise: true,
          expression: `(async () => {
            await chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true });
            const loadError = await chrome.developerPrivate.reload(${JSON.stringify(id)}, {
              failQuietly: true, populateErrorForUnpacked: true,
            });
            if (loadError) throw new Error(loadError.error ?? JSON.stringify(loadError));
          })()`,
        },
      }));
    }
    assert.fail('DevTools disconnected before acknowledging the extension reload');
  } finally {
    socket.close();
  }
}

test('real Chrome recovers the Rust bridge after a silent link loss, extension reload and Chrome restart',
  { skip: !(BEZBROWSER_CHROME && RUST_BRIDGE) && 'Set BEZBROWSER_CHROME and RUST_BRIDGE', timeout: 120000 },
  async t => {
    const cleanup = [];
    t.after(async () => {
      for (const stop of cleanup.reverse()) await stop();
    });
    const directory = await mkdtemp(join(tmpdir(), 'bezbrowser-recovery-'));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    const extension = join(directory, 'extension');
    const deviceKey = randomBytes(32).toString('hex');
    const { child: rust } = startChild(cleanup, RUST_BRIDGE, [], {
      env: { ...process.env, DEVICE_KEY: deviceKey }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const journal = createInterface({ input: rust.stderr })[Symbol.asyncIterator]();
    const [, port] = await nextLine(createInterface({ input: rust.stdout })[Symbol.asyncIterator](), /^127\.0\.0\.1:(\d+)$/);
    const routes = new Set();
    const proxy = createServer(browser => {
      const bridge = connect(Number(port), '127.0.0.1');
      const route = { browser, bridge, silent: false };
      routes.add(route);
      browser.on('data', data => { if (!route.silent) bridge.write(data); });
      bridge.on('data', data => { if (!route.silent) browser.write(data); });
      browser.on('close', () => { bridge.destroy(); routes.delete(route); });
      bridge.on('close', () => { if (!route.silent) browser.destroy(); });
      browser.on('error', () => browser.destroy());
      bridge.on('error', () => bridge.destroy());
    });
    cleanup.push(async () => {
      for (const { browser, bridge } of routes) { browser.destroy(); bridge.destroy(); }
      await new Promise(resolve => proxy.close(resolve));
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    await cp(new URL('../extension/', import.meta.url), extension, { recursive: true });
    const manifest = JSON.parse(await readFile(join(extension, 'manifest.json'), 'utf8'));
    const id = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex')
      .slice(0, 32).replace(/./g, c => String.fromCharCode(97 + parseInt(c, 16)));
    await writeFile(join(extension, 'bootstrap.json'), JSON.stringify({
      serverUrl: 'ws://127.0.0.1:' + proxy.address().port, deviceKey,
    }));

    const profile = join(directory, 'profile');

    async function launch() {
      const { child, closed } = startChild(cleanup, BEZBROWSER_CHROME, [
        '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
        '--no-proxy-server', '--remote-debugging-port=0', '--user-data-dir=' + profile,
        '--disable-extensions-except=' + extension, '--load-extension=' + extension, 'about:blank',
      ], { stdio: ['ignore', 'ignore', 'pipe'] });
      const [, wsUrl] = await nextLine(createInterface({ input: child.stderr })[Symbol.asyncIterator](),
        /^DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/\S+)$/);
      return { wsUrl, closed };
    }

    async function connected(stage, previous, sameBoot) {
      const [line, browserId, bootId, epoch] = await nextLine(journal,
        /bridge connected browserId=(\S+) bootId=(\S+) epoch=(\S+)$/);
      t.diagnostic(`${stage}: ${line}`);
      if (previous) {
        assert.equal(browserId, previous.browserId);
        assert.notEqual(epoch, previous.epoch);
        assert.equal(bootId === previous.bootId, sameBoot);
      }
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ browserId, expectedEpoch: epoch, operation: 'tabs.list', timeoutMs: 5000 }),
      });
      assert.ok(response.ok);
      assert.ok(Array.isArray(await response.json()), 'the recovered connection must execute tabs.list');
      return { browserId, bootId, epoch };
    }

    const firstChrome = await launch();
    const initial = await connected('initial start');
    // Keep Chrome's TCP socket open while dropping both directions. The proxy
    // passes new sockets, but recovery requires Chrome to discard the dead one.
    assert.equal(routes.size, 1);
    [...routes][0].silent = true;
    const linkRecovered = await connected('silent link recovered', initial, true);

    await reloadExtension(firstChrome.wsUrl, id, t.signal);
    t.diagnostic('Chrome acknowledged the extension reload');
    const extensionReloaded = await connected('extension reloaded', linkRecovered, false);

    const debuggerSocket = new WebSocket(firstChrome.wsUrl);
    try {
      await once(debuggerSocket, 'open');
      debuggerSocket.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
      assert.deepEqual(await firstChrome.closed, [0, null]);
    } finally { debuggerSocket.close(); }
    await launch();
    await connected('Chrome restarted', extensionReloaded, false);
  });
