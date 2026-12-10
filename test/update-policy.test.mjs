import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DEFAULT_CHANNEL, compareVersions, validateRelease, fetchPublicAsset, centralClient } from '../scripts/lib/update-policy.mjs';
import { updaterSchedule, scheduleUpdater } from '../scripts/lib/update-schedule.mjs';

const manifest = { schemaVersion: 1, version: '0.4.3', sourceDigest: 'a'.repeat(64), artifact: {
  url: 'https://github.com/megamen32/bezbrowser/releases/download/v0.4.3/bezbrowser-0.4.3-aaaaaaaaaaaa.zip',
  sha256: 'b'.repeat(64), bytes: 42 } };
async function directory(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bez-update-policy-'));
  t.after(() => fs.rm(root, { recursive: true, force: true })); return root;
}

test('release policy rejects unsafe numeric versions even when an earlier component orders them', () => {
  assert.equal(compareVersions('0.4.2', '0.4.3'), -1);
  assert.equal(compareVersions('0.5.0', '0.4.99'), 1);
  assert.throws(() => compareVersions('1.9007199254740992.0', '0.4.2'), { code: 'INVALID_UPDATE_VERSION' });
  assert.throws(() => compareVersions('2.0.0', '1.0.9007199254740992'), { code: 'INVALID_UPDATE_VERSION' });
  assert.deepEqual(validateRelease(manifest), manifest);
  assert.throws(() => validateRelease({ ...manifest, artifact: { ...manifest.artifact,
    url: manifest.artifact.url.replace('v0.4.3/', 'v0.4.4/') } }), { code: 'UPDATE_VERSION_BINDING_MISMATCH' });
  assert.throws(() => validateRelease({ ...manifest, artifact: { ...manifest.artifact,
    url: manifest.artifact.url.replace('github.com/', 'github.com:444/') } }), { code: 'INVALID_UPDATE_URL' });
});

test('public release redirects carry no bearer and cannot leave the GitHub asset allowlist', async () => {
  const calls = [];
  const bytes = await fetchPublicAsset(manifest.artifact.url, 42, async (url, options) => {
    calls.push({ url: String(url), headers: options.headers });
    return calls.length === 1 ? new Response(null, { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/owned.zip?sig=private-url-signature' } })
      : new Response('bytes');
  });
  assert.equal(bytes.toString(), 'bytes'); assert.equal(calls.length, 2);
  assert.ok(calls.every(call => !Object.keys(call.headers).some(key => /authorization|cookie/i.test(key))));
  let rejectedCalls = 0;
  await assert.rejects(fetchPublicAsset(DEFAULT_CHANNEL, 65536, async () => {
    rejectedCalls++; return new Response(null, { status: 302, headers: { location: 'https://unrelated.example/stable.json' } });
  }, true), { code: 'INVALID_UPDATE_REDIRECT' });
  assert.equal(rejectedCalls, 1);
  await assert.rejects(fetchPublicAsset(manifest.artifact.url, 4, async () => new Response('12345')), { code: 'UPDATE_TOO_LARGE' });
});

test('central MCP authentication is never copied to release requests or reflective errors', async () => {
  const token = 'secret-token-'.repeat(8);
  const tool = centralClient({ publicUrl: 'https://bezbrowser.bezrabotnyi.com', bearerToken: token }, 'stable-client', async (url, options) => {
    assert.equal(String(url), 'https://bezbrowser.bezrabotnyi.com/mcp');
    assert.equal(options.headers.authorization, 'Bearer ' + token);
    const input = JSON.parse(options.body);
    assert.deepEqual(input.params._meta['io.modelcontextprotocol/clientCapabilities'], {});
    return Response.json({ id: input.id, result: { isError: true, structuredContent: { error: { code: 'PROFILE_BUSY', message: token } } } });
  });
  await assert.rejects(tool('browser_status'), error => error.code === 'PROFILE_BUSY' && !error.message.includes(token));
});

test('launchd schedule is valid XML, idempotent while loaded, and preserves literal arguments', async t => {
  const root = await directory(t), prefix = path.join(root, 'owned--prefix with & quotes');
  const options = { prefix, nodePath: '/literal node', intervalSeconds: 900, platform: 'darwin', uid: 1000, home: root };
  const planned = updaterSchedule(options);
  const parsed = JSON.parse(execFileSync('python3', ['-c', 'import json,plistlib,sys; print(json.dumps(plistlib.loads(sys.stdin.buffer.read())))'],
    { input: planned.files[0].text, encoding: 'utf8' }));
  assert.deepEqual(parsed.ProgramArguments, ['/literal node', path.join(prefix, 'current/scripts/auto-update.mjs'), 'check', '--prefix', prefix]);
  assert.equal(parsed.StartInterval, 900); assert.equal(parsed.KeepAlive, undefined);
  const calls = []; let loaded = false;
  const run = (program, argv) => {
    calls.push([program, argv]);
    if (argv[0] === 'print') return loaded ? { status: 0 } : { status: 113, stderr: 'Could not find service' };
    loaded = true; return { status: 0 };
  };
  assert.equal((await scheduleUpdater(options, { run })).scheduled, true);
  assert.equal((await scheduleUpdater(options, { run })).existing, true);
  assert.equal(calls.filter(([, argv]) => argv[0] === 'bootstrap').length, 1);
  await assert.rejects(scheduleUpdater({ ...options, intervalSeconds: 600 }, { run }), { code: 'UPDATE_SCHEDULER_CHANGE_REQUIRES_IDLE' });
});

test('systemd scheduling only enables its own timer and preserves foreign files', async t => {
  const root = await directory(t), options = { prefix: path.join(root, 'own $path %x'), nodePath: '/node',
    platform: 'linux', home: root, configHome: path.join(root, '.config') };
  const plan = updaterSchedule(options);
  assert.ok(plan.files[0].text.includes('$$path %%x'));
  const calls = [];
  await scheduleUpdater(options, { run: (program, argv) => { calls.push([program, argv]); return { status: 0 }; } });
  assert.deepEqual(calls, [['systemctl', ['--user', 'daemon-reload']], ['systemctl', ['--user', 'enable', '--now', plan.label + '.timer']]]);
  await fs.writeFile(plan.files[0].file, 'a foreign service definition', { mode: 0o600 });
  await assert.rejects(scheduleUpdater(options, { run: () => { throw Error('must not dispatch'); } }), { code: 'UPDATE_SCHEDULER_FOREIGN_FILE' });
  assert.equal(await fs.readFile(plan.files[0].file, 'utf8'), 'a foreign service definition');
});
