import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LeaseStore } from '../src/leases.mjs';
import { reloadOwnExtension } from '../src/self-reload.mjs';
import { withConfirmationLock } from '../scripts/lib/confirmation-lock.mjs';

function directory(t) {
  const root = mkdtempSync(join(tmpdir(), 'bez-self-reload-'));
  t.after(() => rmSync(root, { recursive: true, force: true })); return root;
}
const extensionId = 'gobhoocjlpfamhhjpnckaclmedbidoha';

test('a created reload tab survives a pre-dispatch crash and waits for exact-page readiness', async t => {
  const store = new LeaseStore(directory(t)); t.after(() => store.close());
  const connection = { browserId: 'own', bootId: 'before', epoch: 'before-epoch' };
  let created = 0, reloads = 0, readinessReads = 0, tab, checkpoint, crash = true;
  const bridge = { resolve: () => connection, command: async ({ operation, args, lease }) => {
    if (operation === 'tabs.create') { created++; tab = { tabId: 42, url: args.url }; return { ...tab, url: 'about:blank' }; }
    if (operation === 'tabs.list') return [{ tabId: 7, url: 'https://user.example/' }, tab];
    assert.equal(args.tabId, 42); assert.ok(lease.leaseId);
    if (args.expression.includes('chrome.runtime.reload()')) {
      assert.equal(checkpoint.runtimeReload.phase, 'dispatching'); reloads++; return { result: { value: true } };
    }
    return { result: { value: ++readinessReads >= 3 } };
  } };
  let result = {};
  const save = async () => {
    checkpoint = structuredClone(result);
    if (crash && result.runtimeReload.phase === 'created') { crash = false; throw Error('simulated process loss after checkpoint'); }
  };
  const options = { bridge, store, profile: { browserId: 'own' }, extensionId, principal: 'updater', save, readinessTimeoutMs: 1000 };
  await assert.rejects(reloadOwnExtension({ ...options, result }), { code: 'OUTCOME_UNKNOWN' });
  assert.deepEqual([created, reloads], [1, 0]);
  result = structuredClone(checkpoint);
  await reloadOwnExtension({ ...options, result });
  assert.deepEqual([created, reloads, readinessReads], [1, 1, 3]);
  await reloadOwnExtension({ ...options, result });
  assert.deepEqual([created, reloads], [1, 1]);
});

test('confirmation CAS recovers a dead owner and never steals an active confirmer', async t => {
  const file = join(directory(t), 'confirmation.sqlite');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE confirmation (id INTEGER PRIMARY KEY CHECK(id=1), nonce TEXT NOT NULL, owner TEXT NOT NULL)');
  db.prepare('INSERT INTO confirmation VALUES (1,?,?)').run('dead', JSON.stringify({ pid: 999999, fingerprint: 'dead' }));
  db.close();
  const owner = { pid: process.pid, fingerprint: 'live' };
  let completed = 0;
  await withConfirmationLock(file, owner, previous => previous.fingerprint === 'live', async () => {
    await assert.rejects(withConfirmationLock(file, owner, previous => previous.fingerprint === 'live',
      async () => { throw Error('must not steal an active lock'); }), { code: 'PROFILE_OPERATION_IN_PROGRESS' });
    completed++;
  });
  assert.equal(completed, 1);
  await withConfirmationLock(file, owner, () => false, async () => { completed++; });
  assert.equal(completed, 2);
});

test('disconnect after readiness retains the dispatch checkpoint and cannot schedule another reload', async t => {
  const store = new LeaseStore(directory(t)); t.after(() => store.close());
  const connection = { browserId: 'own', bootId: 'before', epoch: 'epoch' };
  let disconnected = false, reloads = 0, checkpoint;
  const bridge = {
    resolve() {
      if (disconnected) throw Object.assign(new Error('offline'), { code: 'BROWSER_OFFLINE' });
      return connection;
    },
    async command({ operation, args }) {
      if (operation === 'tabs.create') return { tabId: 42, url: args.url };
      if (args.expression.includes('chrome.runtime.reload()')) { reloads++; return { result: { value: true } }; }
      disconnected = true;
      return { result: { value: true } };
    },
  };
  const result = {}, save = async () => { checkpoint = structuredClone(result); };
  const options = { bridge, store, profile: { browserId: 'own' }, extensionId, principal: 'updater', result, save };
  await assert.rejects(reloadOwnExtension(options), { code: 'OUTCOME_UNKNOWN' });
  assert.equal(checkpoint.runtimeReload.phase, 'dispatching');
  assert.equal(checkpoint.runtimeReload.error, 'BROWSER_OFFLINE');
  await reloadOwnExtension(options);
  assert.equal(reloads, 0);
});
