import test from 'node:test';
import assert from 'node:assert/strict';
import { chromeSkip, startFixture, collect, readAll, tickProblems } from './page-scripts-chrome-fixture.mjs';

const sleep = ms => new Promise(done => setTimeout(done, ms));
// Ticks every 50 ms for 600 ticks (about 30 s), independent of any lease.
const ticker = 'let n=0;const t=setInterval(()=>{bezbrowser.emit("tick",{n});n++;if(n>=600)clearInterval(t)},50);';

// A saved script must deliver its events while the tab is open, whatever leases come and go.
// Each lease change below is a release or claim through the public tools, as a runner does it.
async function churn(t, label, scopeFor) {
  const f = await startFixture(t, { label });
  const tab = await f.call('browser_tabs', { action: 'create', url: f.origin + '/', sessionId: 'churn' });
  const tabId = tab.lease.tabId;
  await f.call('browser_script_save', { name: 'churn-probe', world: 'MAIN', matches: [f.origin + '/*'], runAt: 'document_start',
    scope: scopeFor({ tabId, leaseId: tab.lease.leaseId }), code: ticker });
  // The stored scope is the tab, whichever scope was requested: a leaseId only proves the caller holds it.
  assert.deepEqual((await f.call('browser_script_list', {}, { browser: false })).value.find(script => script.name === 'churn-probe').scope, { browserId: f.browserId, tabId },
    'a tab scope is stored without a lease');
  // A saved tab script arms its tab on the next action there; this one is the arming action.
  await f.call('browser_evaluate', { tabId, leaseId: tab.lease.leaseId, expression: '1' });
  await collect(f, 'churn-probe', 0, events => events.filter(event => event.name === 'tick').length >= 3);

  let lease = tab.lease;
  const release = async (client) => f.call('browser_tab_release', { tabId, leaseId: lease.leaseId }, { client });
  const claim = async (args = {}, client) => { lease = await f.call('browser_tab_claim', { tabId, ...args }, { client }); return lease; };
  // 1. release, then re-claim at once by the same owner
  await release(); await claim({ owner: 'runner-a' });
  // 2. release, a 1.2 s gap with no lease at all, then claim
  await release(); await sleep(1200); await claim({ owner: 'runner-a' });
  // 3. release, 300 ms gap, then claim by another client of the same credential
  await release(); await sleep(300); await claim({ owner: 'runner-b' }, label + '-other');
  // 4. a forced claim by another client while that lease is live
  await claim({ owner: 'diag', force: true }, label + '-diag');
  // 5. a short lease that expires on its own, then a fresh claim (the diagnostic client releases first)
  await release(label + '-diag'); await claim({ owner: 'runner-a', ttlMs: 1000 }); await sleep(1500);
  await claim({ owner: 'runner-a' });
  await release(); await sleep(500);

  const events = await readAll(f, 'churn-probe', 0, 1500);
  const ticks = events.filter(event => event.name === 'tick');
  assert.ok(ticks.length > 100, `the page kept ticking through the churn (${ticks.length} ticks)`);
  assert.ok(ticks.every(event => event.tabId === tabId), 'every tick names its tab');
  assert.deepEqual(tickProblems(events), [], 'one contiguous, ordered tick stream');
}

test('a tab-scoped MAIN script delivers a contiguous tick stream through lease churn',
  { skip: chromeSkip, timeout: 120000 }, t => churn(t, 'lease-churn-tab', scope => ({ tabId: scope.tabId })));

test('a script saved with both leaseId and tabId keeps delivering through lease churn',
  { skip: chromeSkip, timeout: 120000 }, t => churn(t, 'lease-churn-both', scope => ({ leaseId: scope.leaseId, tabId: scope.tabId })));
