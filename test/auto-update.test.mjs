import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { checkForUpdate, extractRelease, assertClientRetired } from '../scripts/auto-update.mjs';
import { zipFiles } from '../scripts/package-zip.mjs';
import { MANAGED_MARKER, digest, publicFiles, sourceDigest, copyPublicFiles } from '../scripts/lib/install-utils.mjs';
import { DEFAULT_CHANNEL } from '../scripts/lib/update-policy.mjs';
import ownManifest from '../extension/manifest.json' with { type: 'json' };

const extensionId = 'mhomnhlegnokooemahgpeambkjdcjcni';
const origin = 'https://bezbrowser.bezrabotnyi.com';
const write = async (file, value) => {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
};
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bez-auto-update-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const prefix = path.join(root, 'installation'), old = path.join(prefix, 'releases/0.4.2-old');
  const configPath = path.join(root, 'config/server.json');
  const config = { publicUrl: origin, serverUrl: origin + '/mcp', deviceKey: 'a'.repeat(64), bearerToken: 'b'.repeat(64),
    autoUpdate: { enabled: true, role: 'client', profileIds: ['host-default', 'host-profile1'], intervalSeconds: 900 } };
  await write(configPath, config);
  const bootstrap = { serverUrl: 'wss://bezbrowser.bezrabotnyi.com/bridge', deviceKey: config.deviceKey, browserLabel: 'fixture' };
  await write(path.join(old, 'extension/bootstrap.json'), bootstrap);
  const receipt = { managedBy: MANAGED_MARKER, prefix, release: old, version: '0.4.2', sourceSha256: 'c'.repeat(64),
    nodePath: process.execPath, configPath, browserLabel: 'fixture', extensionId, serverUrl: bootstrap.serverUrl, service: 'none' };
  await write(path.join(old, 'install.json'), receipt);
  await fs.symlink(path.relative(prefix, old), path.join(prefix, 'current'));
  const source = path.join(root, 'candidate');
  for (const [file, value] of Object.entries({ 'package.json': { name: 'fixture', version: '0.4.3' },
    'package-lock.json': { version: '0.4.3' }, 'src/cli.mjs': 'export const fixture = true;',
    'extension/manifest.json': { manifest_version: 3, name: 'fixture', version: '0.4.3', key: ownManifest.key },
    'scripts/install.mjs': '#!/usr/bin/env node\n', 'scripts/service.mjs': '#!/usr/bin/env node\n' })) await write(path.join(source, file), value);
  await fs.chmod(path.join(source, 'scripts/install.mjs'), 0o700);
  const files = await publicFiles(source), sourceSha = await sourceDigest(source, files);
  const bytes = zipFiles(await Promise.all(files.map(async file => ({ name: 'bezbrowser-0.4.3/' + file.relative,
    executable: file.executable, bytes: await fs.readFile(path.join(source, file.relative)) }))));
  const manifest = { schemaVersion: 1, version: '0.4.3', sourceDigest: sourceSha, artifact: {
    url: `https://github.com/megamen32/bezbrowser/releases/download/v0.4.3/bezbrowser-0.4.3-${sourceSha.slice(0, 12)}.zip`,
    sha256: digest(bytes), bytes: bytes.length } };
  const profiles = config.autoUpdate.profileIds.map((profileId, index) => ({ profileId, nativeId: index ? 'chrome-profile1' : 'chrome-default',
    host: os.hostname(), uid: process.getuid(), browserId: 'browser-' + index, nativeExecutorConfigured: true,
    userDataDir: '/physical/shared-chrome', directory: index ? 'Profile 1' : 'Default' }));
  const f = { root, prefix, old, source, receipt, configPath, config, manifest, bytes, profiles,
    stages: 0, activations: 0, fleetCalls: [], nativeRuns: new Map(), statuses: new Map(), publicFetches: 0,
    offlineSecond: false, loseFleetResponse: false, activationUnknown: false };
  f.proof = profile => ({ verification: { live: 'verified', runtimeCodeVersion: '0.4.3', browserId: profile.browserId,
    extension: { id: extensionId }, bootId: 'after-' + profile.browserId, epoch: 'epoch-' + profile.browserId,
    chatInbox: { schemaVersion: 1, queueId: 'queue', revision: 1, pending: 0, requests: [{ text: 'PRIVATE_INBOX_TEXT' }] } } });
  f.fetchImpl = async (input, options) => {
    const url = String(input);
    if (url.startsWith('https://github.com/')) {
      f.publicFetches++; assert.equal(options.headers.authorization, undefined);
      return new Response(url === DEFAULT_CHANNEL ? JSON.stringify(manifest) : bytes, { status: 200 });
    }
    assert.equal(url, origin + '/mcp'); assert.equal(options.headers.authorization, 'Bearer ' + config.bearerToken);
    const request = JSON.parse(options.body), args = request.params.arguments, name = request.params.name;
    let result;
    if (name === 'browser_status') result = { runtimeCodeVersion: '0.4.3', runtimeVerification: 1, pendingCommands: 0, profileGates: [], leases: [] };
    if (name === 'browser_profiles') result = { profiles };
    if (name === 'browser_extensions' && args.action === 'status') result = f.statuses.get(args.requestId) ??
      { status: 'unknown', error: { code: 'REQUEST_NOT_FOUND' } };
    if (name === 'browser_extensions' && args.action === 'fleet_update') {
      f.fleetCalls.push(args);
      assert.deepEqual(args.profileIds, config.autoUpdate.profileIds);
      assert.equal(args.updateMode, 'files'); assert.equal(args.autoConnect, false); assert.equal(args.force, undefined);
      assert.equal(args.source, path.join(f.release, 'extension'));
      const entries = [];
      for (const [index, profile] of profiles.entries()) {
        const requestId = args.requestId + ':' + profile.profileId;
        if (index && (f.offlineSecond || f.loseFleetResponse)) {
          entries.push({ profileId: profile.profileId, requestId, status: 'pending', attempts: 0 }); continue;
        }
        if (!f.statuses.has(requestId)) {
          f.nativeRuns.set(profile.profileId, (f.nativeRuns.get(profile.profileId) || 0) + 1);
          f.statuses.set(requestId, { status: 'completed', result: f.proof(profile) });
        }
        entries.push({ profileId: profile.profileId, status: 'completed', result: { ...f.statuses.get(requestId).result, requestId } });
      }
      if (f.loseFleetResponse) { f.loseFleetResponse = false; throw Error('lost fleet reply'); }
      result = { complete: entries.every(item => item.status === 'completed'), profiles: entries };
    }
    assert.notEqual(result, undefined, name);
    return Response.json({ jsonrpc: '2.0', id: request.id, result: { structuredContent: result } });
  };
  f.run = async (_program, argv) => {
    if (argv[0].endsWith('/scripts/install.mjs')) {
      f.stages++;
      const stagedSource = path.dirname(path.dirname(argv[0]));
      f.release = path.join(prefix, 'releases/0.4.3-' + sourceSha.slice(0, 12));
      await copyPublicFiles(stagedSource, f.release, await publicFiles(stagedSource));
      await write(path.join(f.release, 'extension/bootstrap.json'), bootstrap);
      await write(path.join(f.release, 'install.json'), { ...receipt, release: f.release, version: '0.4.3', sourceSha256: sourceSha });
      return { staged: true, release: f.release, sourceSha256: sourceSha };
    }
    assert.equal(argv[1], 'activate'); assert.ok(argv.includes('--expected-current')); f.activations++;
    if (f.activationUnknown) throw Error('lost service response');
    await fs.unlink(path.join(prefix, 'current')); await fs.symlink(path.relative(prefix, f.release), path.join(prefix, 'current'));
    return { activated: true };
  };
  f.check = () => checkForUpdate(prefix, { fetchImpl: f.fetchImpl, run: f.run, verifyRetirement: async actual => assert.equal(actual.service, 'none') });
  f.journal = async () => JSON.parse(await fs.readFile(path.join(prefix, 'updates/active.json'), 'utf8'));
  return f;
}

test('local update keeps the owned daemon, protected config and loopback bridge', async t => {
  const f = await fixture(t), local = 'http://127.0.0.1:17865';
  Object.assign(f.config, { host: '127.0.0.1', port: 17865, publicUrl: local, serverUrl: local + '/mcp' });
  f.config.autoUpdate.role = 'local';
  Object.assign(f.receipt, { serverUrl: 'ws://127.0.0.1:17865/bridge', service: 'systemd' });
  await write(path.join(f.old, 'install.json'), f.receipt);
  await write(path.join(f.old, 'extension/bootstrap.json'), { serverUrl: f.receipt.serverUrl, deviceKey: f.config.deviceKey });
  await write(f.configPath, f.config);
  const check = () => checkForUpdate(f.prefix, {
    fetchImpl: (url, opts) => {
      if (String(url).startsWith('https://github.com/')) return f.fetchImpl(url, opts);
      assert.equal(String(url), local + '/mcp');
      return f.fetchImpl(origin + '/mcp', opts);
    },
    run: (exe, args) => {
      assert.equal(args[args.indexOf('--service') + 1], 'systemd');
      return f.run(exe, args);
    }
  });
  for (const patch of [{ publicUrl: origin }, { serverUrl: origin + '/mcp' }, { host: '0.0.0.0' }]) {
    await write(f.configPath, { ...f.config, ...patch });
    await assert.rejects(check(), { code: 'LOCAL_ENDPOINT_MISMATCH' });
  }
  assert.equal(f.publicFetches, 0);
  await write(f.configPath, f.config);
  assert.equal((await check()).status, 'completed');
  assert.deepEqual(JSON.parse(await fs.readFile(f.configPath)), f.config);
});

test('one host updater preserves shared profile scope and waits for offline extension proof', async t => {
  const f = await fixture(t); f.offlineSecond = true;
  assert.equal((await f.check()).status, 'pending');
  assert.equal((await f.journal()).status, 'verifying-extensions');
  f.offlineSecond = false;
  assert.equal((await f.check()).status, 'completed');
  assert.equal(f.stages, 1); assert.equal(f.activations, 1);
  assert.equal(f.fleetCalls[0].requestId, f.fleetCalls[1].requestId);
  assert.deepEqual([...f.nativeRuns.values()], [1, 1]);
  const saved = JSON.stringify(await f.journal());
  for (const privateValue of [f.config.deviceKey, f.config.bearerToken, 'PRIVATE_INBOX_TEXT']) assert.equal(saved.includes(privateValue), false);
  assert.equal((await f.check()).status, 'current');
  assert.equal(f.fleetCalls.length, 2);
});

test('a lost fleet reply reads original child receipts and re-enters only their same durable key', async t => {
  const f = await fixture(t); f.loseFleetResponse = true;
  await assert.rejects(f.check(), { code: 'UPDATE_FAILED' });
  assert.ok((await f.journal()).profiles.every(entry => entry.status === 'submitting'));
  assert.equal((await f.check()).status, 'completed');
  assert.equal(f.fleetCalls[0].requestId, f.fleetCalls[1].requestId);
  assert.deepEqual([...f.nativeRuns.values()], [1, 1]);
});

test('overlapping scheduled checks share one durable owner gate', async t => {
  const f = await fixture(t), fetchImpl = f.fetchImpl;
  let release, ready;
  const held = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { ready = resolve; });
  f.fetchImpl = async (input, options) => {
    if (String(input) === DEFAULT_CHANNEL) { ready(); await held; }
    return fetchImpl(input, options);
  };
  const first = f.check(); await started;
  assert.equal((await f.check()).status, 'busy');
  release(); assert.equal((await first).status, 'completed');
  assert.equal(f.stages, 1); assert.equal(f.activations, 1); assert.equal(f.fleetCalls.length, 1);
});

test('uncertain service activation is not automatically dispatched again', async t => {
  const f = await fixture(t); f.activationUnknown = true;
  await assert.rejects(f.check(), { code: 'UPDATE_FAILED' });
  assert.equal((await f.journal()).status, 'activating');
  const retry = await f.check();
  assert.equal(retry.reason, 'activation-outcome-unknown');
  assert.equal(f.activations, 1); assert.equal(f.fleetCalls.length, 0);
});

test('local bootstrap overrides and wrong physical hosts stop before staging', async t => {
  const local = await fixture(t);
  await write(path.join(local.old, 'extension/bootstrap.json'), { serverUrl: 'ws://127.0.0.1:17865/bridge', deviceKey: local.config.deviceKey });
  await assert.rejects(local.check(), { code: 'CENTRAL_BOOTSTRAP_MIGRATION_REQUIRED' });
  assert.equal(local.publicFetches, 0); assert.equal(local.stages, 0);
  const otherHost = await fixture(t); otherHost.profiles[0].host = 'another-host';
  await assert.rejects(otherHost.check(), { code: 'UPDATE_PROFILE_HOST_MISMATCH' });
  assert.equal(otherHost.stages, 0); assert.equal(otherHost.publicFetches, 1);
});

test('release extraction binds archive bytes, source digest, version and executable modes', async t => {
  const f = await fixture(t), extracted = path.join(f.root, 'extracted');
  await extractRelease(f.bytes, f.manifest, extracted);
  assert.ok((await fs.stat(path.join(extracted, 'scripts/install.mjs'))).mode & 0o100);
  await assert.rejects(extractRelease(f.bytes, { ...f.manifest, artifact: { ...f.manifest.artifact, sha256: '0'.repeat(64) } }, path.join(f.root, 'bad')), { code: 'UPDATE_CHECKSUM_MISMATCH' });
  await assert.rejects(extractRelease(f.bytes, { ...f.manifest, sourceDigest: '0'.repeat(64) }, path.join(f.root, 'bad-source')), { code: 'UPDATE_SOURCE_DIGEST_MISMATCH' });
});

test('service-none alone cannot certify retirement of an owned daemon', async t => {
  const f = await fixture(t);
  await assert.rejects(assertClientRetired({ ...f.receipt, service: 'launchd' }, f.config.autoUpdate, () => { throw Error('must not probe'); }),
    { code: 'LOCAL_DAEMON_RETIREMENT_REQUIRED' });
  await assert.rejects(assertClientRetired(f.receipt, f.config.autoUpdate, () => ({ status: 0, stdout: 'active\n' })),
    { code: 'LOCAL_DAEMON_RETIREMENT_UNCONFIRMED' });
});
