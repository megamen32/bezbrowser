#!/usr/bin/env node
// Real acceptance runner. Execute only against an explicitly owned test profile.
// Credentials remain in the private server config. Receipts contain no bearer/device keys.
import { readFileSync, writeFileSync, mkdirSync, statSync, existsSync } from 'node:fs';
import { resolve, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const execute = promisify(execFile);
const VERSION = '2026-07-28';
const assert = (value, code) => { if (!value) throw Object.assign(new Error(code), { code }); };
const safeError = error => ({ code: /^[A-Z0-9_.-]{1,100}$/.test(String(error?.code)) ? error.code : error?.name || 'Error',
  ...(error?.httpStatus ? { httpStatus: error.httpStatus } : {}) });

async function main() {
  const { values } = parseArgs({ options: {
    config: { type: 'string' }, 'browser-id': { type: 'string' }, receipt: { type: 'string' },
    'transport-proof': { type: 'string' }, 'profile-id': { type: 'string' },
    source: { type: 'string' }, 'extension-id': { type: 'string' }, version: { type: 'string' },
    'restart-command': { type: 'string' },
  } });
  assert(values.config && values.receipt && values['transport-proof'], 'CONFIG_RECEIPT_AND_TRANSPORT_PROOF_REQUIRED');
  const configPath = resolve(values.config), receiptPath = resolve(values.receipt);
  assert((statSync(configPath).mode & 0o077) === 0, 'CONFIG_NOT_PRIVATE');
  assert(!existsSync(receiptPath), 'RECEIPT_ALREADY_EXISTS');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const proof = JSON.parse(readFileSync(resolve(values['transport-proof']), 'utf8'));
  const browserId = values['browser-id'];
  assert(typeof browserId === 'string' && /^[0-9a-f-]{36}$/i.test(browserId), 'EXPLICIT_BROWSER_ID_REQUIRED');
  assert(config.publicUrl && config.bearerToken, 'REMOTE_CONFIG_REQUIRED');
  const endpoint = new URL(config.mcpPath || '/mcp', config.publicUrl);
  assert(endpoint.protocol === 'https:', 'HTTPS_ENDPOINT_REQUIRED');
  const runId = randomUUID(), principal = 'remote-acceptance-' + runId;
  const fixtureId = values['extension-id'], profileId = values['profile-id'];
  const native = Boolean(values.source || profileId || fixtureId || values['restart-command']);
  if (native) {
    assert(values.source && profileId && /^[a-p]{32}$/.test(fixtureId || '') && values['restart-command'],
      'SOURCE_PROFILE_FIXTURE_AND_COLD_RESTART_REQUIRED');
  }
  mkdirSync(dirname(receiptPath), { recursive: true, mode: 0o700 });
  const receipt = { format: 1, runId, browserId, endpoint: endpoint.href,
    startedAt: new Date().toISOString(), status: 'running', steps: [], cleanup: [],
    nativeRequested: native, taskCancellation: 'not_exercised_by_this_runner' };
  const save = () => writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
  save();
  let rpcId = 0, ownedFixture = false, failure;

  async function step(name, fn) {
    const started = Date.now();
    try {
      const detail = await fn();
      receipt.steps.push({ name, passed: true, durationMs: Date.now() - started, ...detail }); save();
      return detail;
    } catch (error) {
      receipt.steps.push({ name, passed: false, durationMs: Date.now() - started, error: safeError(error) }); save();
      throw error;
    }
  }
  async function rpc(method, params, tasks = false) {
    const id = ++rpcId;
    const headers = { authorization: 'Bearer ' + config.bearerToken, 'content-type': 'application/json',
      accept: 'application/json, text/event-stream', 'mcp-protocol-version': VERSION,
      'mcp-method': method, 'x-bezbrowser-client-id': principal };
    if (params.name || params.taskId) headers['mcp-name'] = params.name || params.taskId;
    const response = await fetch(endpoint, { method: 'POST', headers, signal: AbortSignal.timeout(45000),
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params: { ...params, _meta: {
        'io.modelcontextprotocol/protocolVersion': VERSION,
        'io.modelcontextprotocol/clientCapabilities': tasks ? { extensions: { 'io.modelcontextprotocol/tasks': {} } } : {},
      } } }) });
    if (!response.ok) throw Object.assign(new Error('HTTP_ERROR'), { code: 'HTTP_ERROR', httpStatus: response.status });
    const text = await response.text();
    const body = response.headers.get('content-type')?.includes('text/event-stream')
      ? text.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5))).find(item => item.id === id)
      : JSON.parse(text);
    assert(body?.id === id, 'INVALID_RPC_RESPONSE');
    if (body.error) throw Object.assign(new Error('RPC_ERROR'), { code: 'RPC_' + String(body.error.code).replace('-', 'NEG_') });
    return body.result;
  }
  function checked(result) {
    if (result?.isError) throw Object.assign(new Error('TOOL_ERROR'), { code: result.structuredContent?.error?.code || 'TOOL_ERROR' });
    return result?.structuredContent ?? result;
  }
  async function tool(name, args, tasks = false) {
    let result = await rpc('tools/call', { name, arguments: args }, tasks);
    if (result?.resultType === 'task') {
      const taskId = result.taskId, end = Date.now() + 180000;
      while (true) {
        const task = await rpc('tasks/get', { taskId }, true);
        if (task.status === 'completed') return { value: checked(task.result), taskId };
        assert(!['failed', 'cancelled'].includes(task.status), 'TASK_' + String(task.status).toUpperCase());
        assert(Date.now() < end, 'TASK_WAIT_TIMEOUT');
        await delay(250);
      }
    }
    return { value: checked(result) };
  }
  const ext = async (action, args = {}, tasks = false) =>
    tool('browser_extensions', { browserId, action, ...args }, tasks);
  const list = async () => {
    const result = (await ext('list')).value;
    const extensions = Array.isArray(result) ? result : result.extensions ?? result.value;
    assert(Array.isArray(extensions), 'INVALID_EXTENSION_LIST');
    return extensions;
  };
  const get = async () => {
    const value = (await ext('get', { extensionId: fixtureId })).value;
    return value.extension ?? value;
  };
  const checkFixture = info => {
    assert(info?.id === fixtureId, 'FIXTURE_ID_MISMATCH');
    return { extensionId: info.id, version: info.version, enabled: info.enabled };
  };
  async function connected() {
    const end = Date.now() + 45000;
    while (true) {
      try {
        const status = (await tool('browser_status', {})).value;
        const browser = status.browsers?.find(item => item.browserId === browserId && item.status === 'connected');
        if (browser) return browser;
      } catch (error) { if (Date.now() >= end) throw error; }
      assert(Date.now() < end, 'BROWSER_RECONNECT_TIMEOUT');
      await delay(200);
    }
  }
  const summary = value => ({ profileId: value.profileId, browserId: value.browserId, commandId: value.commandId,
    requestId: value.requestId, nativeVersion: value.native?.version ?? value.native?.extension?.version,
    liveVerification: value.verification?.live });

  try {
    await step('distinct browser and MCP hosts with verified direct WSS', async () => {
      assert(proof.browserHost?.hostname !== proof.mcpHost?.hostname, 'HOSTS_NOT_DISTINCT');
      assert(proof.browserHost?.machineIdSha256 && proof.mcpHost?.machineIdSha256 &&
        proof.browserHost.machineIdSha256 !== proof.mcpHost.machineIdSha256, 'MACHINE_IDENTITIES_NOT_DISTINCT');
      assert(proof.tls?.verified === true, 'TLS_NOT_VERIFIED');
      const bridgeUrl = new URL('/bridge', config.publicUrl); bridgeUrl.protocol = 'wss:';
      assert(proof.websocketEvents?.some(event => event.url === bridgeUrl.href), 'DIRECT_WSS_NOT_RECORDED');
      assert(proof.publicUrl === config.publicUrl, 'PROOF_ENDPOINT_MISMATCH');
      return { browserHost: proof.browserHost.hostname, mcpHost: proof.mcpHost.hostname,
        wss: bridgeUrl.href, tls: proof.tls.version, loopbackBrowserNetworkEvents: proof.loopbackBrowserNetworkEvents?.length ?? null,
        proofPath: resolve(values['transport-proof']),
        scope: 'Isolated Chrome profile and remote MCP. Existing production services are not stopped.' };
    });
    await step('real browser operations and two independent agents', async () => {
      await connected();
      const childReceipt = join(dirname(receiptPath), runId + '-tabs.json');
      await execute(process.execPath, [fileURLToPath(new URL('./accept-profile.mjs', import.meta.url)),
        '--config', configPath, '--browser-id', browserId, '--url', endpoint.href, '--receipt', childReceipt],
      { timeout: 180000, maxBuffer: 4 * 1024 * 1024 });
      const result = JSON.parse(readFileSync(childReceipt, 'utf8'));
      assert(result.status === 'passed' && result.cleanup.every(item => item.closed), 'TAB_ACCEPTANCE_FAILED');
      return { receipt: childReceipt, passedChecks: result.steps.length, ownedTabsClosed: result.cleanup.length };
    });
    if (native) {
      await step('native executor is bound to the actual browser host', async () => {
        const descriptor = (await tool('browser_profiles', { action: 'list' })).value;
        const profile = descriptor.profiles?.find(item => item.profileId === profileId);
        assert(profile?.browserId === browserId && profile.host === proof.browserHost.hostname, 'NATIVE_PROFILE_BINDING_MISMATCH');
        assert(descriptor.localServerRequired === false, 'LOCAL_SERVER_REQUIRED');
        const probe = (await tool('browser_profiles', { action: 'probe', profileId, browserId, timeoutMs: 45000 })).value;
        receipt.nativeProbe = probe;
        const installed = await list();
        assert(!installed.some(item => item.id === fixtureId), 'FIXTURE_ALREADY_INSTALLED');
        return { profileId, browserId, host: profile.host, localServerRequired: false };
      });
      const installRequest = runId + '-install';
      const installed = await step('Web Store URL installs through a modern MCP Task', async () => {
        const result = await ext('install', { profileId, source: values.source, requestId: installRequest, timeoutMs: 120000 }, true);
        assert(result.taskId, 'INSTALL_DID_NOT_RETURN_TASK');
        ownedFixture = true;
        await connected();
        const actual = checkFixture(await get());
        if (values.version) assert(actual.version === values.version, 'FIXTURE_VERSION_MISMATCH');
        assert(actual.enabled === true, 'INSTALLED_FIXTURE_DISABLED');
        return { ...summary(result.value), ...actual, taskId: result.taskId, source: values.source };
      });
      await step('same request returns the existing install receipt without replay', async () => {
        const before = await connected();
        const replay = (await ext('install', { profileId, source: values.source, requestId: installRequest, timeoutMs: 120000 })).value;
        assert(replay.commandId === installed.commandId, 'INSTALL_WAS_REPLAYED');
        const after = await connected();
        assert(before.bootId === after.bootId, 'REPLAY_RESTARTED_BROWSER');
        const status = (await ext('status', { profileId, requestId: installRequest })).value;
        assert(status.status === 'completed' && status.commandId === installed.commandId, 'DURABLE_STATUS_MISMATCH');
        return { commandId: installed.commandId, status: status.status, browserBootUnchanged: before.bootId === after.bootId };
      });
      await step('installed extension survives a full owned-browser cold restart', async () => {
        const before = await connected();
        const restart = JSON.parse(readFileSync(resolve(values['restart-command']), 'utf8'));
        assert(isAbsolute(restart.command) && Array.isArray(restart.args) && restart.args.every(arg => typeof arg === 'string'), 'INVALID_RESTART_COMMAND');
        const output = await execute(restart.command, restart.args, {
          env: { ...process.env, ...(restart.env ?? {}) }, timeout: 120000, maxBuffer: 2 * 1024 * 1024 });
        const restartProof = JSON.parse(output.stdout.trim());
        assert(restartProof.profileRoot && restartProof.stoppedPid && restartProof.startedPid &&
          restartProof.stoppedPid !== restartProof.startedPid, 'COLD_RESTART_NOT_PROVED');
        const after = await connected();
        assert(after.browserId === before.browserId && after.bootId !== before.bootId, 'BROWSER_BOOT_ID_NOT_CHANGED');
        const actual = checkFixture(await get());
        assert(actual.version === installed.version && actual.enabled === true, 'COLD_RESTART_CHANGED_FIXTURE');
        return { ...actual, oldBootId: before.bootId, newBootId: after.bootId, restartProof };
      });
      await step('update resolves the current source and verifies the live version', async () => {
        const result = await ext('update', { profileId, extensionId: fixtureId, requestId: runId + '-update', timeoutMs: 120000 }, true);
        await connected();
        return { ...summary(result.value), ...checkFixture(await get()), taskId: result.taskId,
          versionTransition: 'Latest published source is resolved; a newer published version is not assumed.' };
      });
      await step('reload returns and the same installed extension reconnects', async () => {
        const result = await ext('reload', { profileId, extensionId: fixtureId, requestId: runId + '-reload', timeoutMs: 120000 }, true);
        await connected();
        return { ...summary(result.value), ...checkFixture(await get()), taskId: result.taskId };
      });
      await step('management disables and enables the owned fixture', async () => {
        await ext('disable', { extensionId: fixtureId, requestId: runId + '-disable' });
        assert((await get()).enabled === false, 'DISABLE_NOT_OBSERVED');
        await ext('enable', { extensionId: fixtureId, requestId: runId + '-enable' });
        assert((await get()).enabled === true, 'ENABLE_NOT_OBSERVED');
        return { extensionId: fixtureId, disabledObserved: true, enabledObserved: true };
      });
      await step('same MCP uninstalls the owned fixture through its optional native executor', async () => {
        const removed = await ext('uninstall', { profileId, extensionId: fixtureId, requestId: runId + '-uninstall', timeoutMs: 120000 }, true);
        await connected();
        assert(!(await list()).some(item => item.id === fixtureId), 'UNINSTALL_NOT_OBSERVED');
        ownedFixture = false;
        receipt.cleanup.push({ extensionId: fixtureId, uninstalled: true });
        return { extensionId: fixtureId, absent: true, ...summary(removed.value), taskId: removed.taskId };
      });
    }
  } catch (error) { failure = safeError(error); receipt.failure = failure; }
  finally {
    if (ownedFixture) {
      try {
        await connected();
        await ext('uninstall', { extensionId: fixtureId, requestId: runId + '-cleanup' });
        assert(!(await list()).some(item => item.id === fixtureId), 'CLEANUP_NOT_OBSERVED');
        receipt.cleanup.push({ extensionId: fixtureId, uninstalled: true });
      } catch (error) {
        failure ??= safeError(error);
        receipt.cleanup.push({ extensionId: fixtureId, uninstalled: false, error: safeError(error) });
      }
    }
    receipt.finishedAt = new Date().toISOString(); receipt.status = failure ? 'failed' : 'passed'; save();
    console.log(JSON.stringify({ receiptPath, ...receipt }));
    if (failure) process.exitCode = 1;
  }
}
main().catch(error => { console.error(JSON.stringify({ status: 'failed_before_actions', error: safeError(error) })); process.exitCode = 1; });
