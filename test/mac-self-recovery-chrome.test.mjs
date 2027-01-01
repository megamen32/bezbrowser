import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const { BEZBROWSER_CHROME, RUST_BRIDGE } = process.env;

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
    // A test-only internal page triggers the ordinary Chrome extension reload.
    await writeFile(join(extension, 'test-reload.html'), '<script src="test-reload.js"></script>');
    await writeFile(join(extension, 'test-reload.js'), 'chrome.runtime.reload();');

    // Chrome loads the command-line extension initially, but disables it on
    // reload unless Developer mode is enabled in the disposable profile.
    const profile = join(directory, 'profile');
    const defaultProfile = join(profile, 'Default');
    await mkdir(defaultProfile, { recursive: true });
    await writeFile(join(defaultProfile, 'Preferences'), JSON.stringify({
      extensions: { ui: { developer_mode: true } },
    }));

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

    const url = new URL(firstChrome.wsUrl);
    const reload = await fetch(`http://${url.host}/json/new?chrome-extension://${id}/test-reload.html`, { method: 'PUT' });
    assert.ok(reload.ok);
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
