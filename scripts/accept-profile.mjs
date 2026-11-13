#!/usr/bin/env node
// Prepared acceptance runner. It acts only when explicitly executed.
// Uses standard Node APIs; it neither imports ws nor reads existing browser tabs.
import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { randomUUID, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const VERSION = '2026-07-28';
const error = code => Object.assign(new Error(code), { code });
const requireTrue = (value, code) => { if (!value) throw error(code); };
const safeError = e => ({ code: /^[A-Z0-9_.-]{1,80}$/.test(String(e?.code)) ? String(e.code) : e?.name ?? 'Error',
  ...(e?.httpStatus ? { httpStatus: e.httpStatus } : {}),
  ...(e?.commandId ? { commandId: e.commandId } : {}) });

async function main() {
  const { values } = parseArgs({ options: {
    config: { type: 'string' }, 'browser-id': { type: 'string' }, receipt: { type: 'string' }, url: { type: 'string' },
  } });
  requireTrue(values.config, 'CONFIG_ARGUMENT_REQUIRED');
  const configPath = resolve(values.config);
  requireTrue((statSync(configPath).mode & 0o077) === 0, 'CONFIG_NOT_PRIVATE');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const browserId = values['browser-id'];
  requireTrue(typeof browserId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(browserId), 'EXPLICIT_BROWSER_ID_REQUIRED');
  requireTrue(typeof config.bearerToken === 'string', 'MISSING_CREDENTIAL');
  const mcpPath = config.mcpPath ?? '/mcp';
  const local = new URL(`http://127.0.0.1:${config.port ?? 17865}${mcpPath}`);
  const endpoint = new URL(values.url ?? local.href);
  const allowedOrigins = new Set([local.origin, ...(config.publicUrl ? [new URL(config.publicUrl).origin] : [])]);
  requireTrue(allowedOrigins.has(endpoint.origin) && endpoint.pathname === mcpPath, 'UNEXPECTED_ENDPOINT');
  const runId = randomUUID();
  const principals = ['a', 'b'].map(role => `acceptance-${runId}-${role}`);
  const stateDir = resolve(dirname(configPath), config.stateDir);
  const receiptPath = resolve(values.receipt ?? join(stateDir, 'acceptance', `${runId}.json`));
  requireTrue(!existsSync(receiptPath), 'RECEIPT_ALREADY_EXISTS');
  mkdirSync(dirname(receiptPath), { recursive: true, mode: 0o700 });
  const receipt = { format: 1, runId, browserId, startedAt: new Date().toISOString(),
    endpoint: endpoint.origin + endpoint.pathname, status: 'running', steps: [], createdTabIds: [], cleanup: [],
    liveTaskCancellation: 'not_exercised; covered by existing regression tests' };
  const save = () => writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
  save();
  let rpcId = 0;
  const owned = [];
  let failed = false;

  async function rpc(principal, method, params, { tasks = false, timeout = 12000 } = {}) {
    const id = ++rpcId;
    const capabilities = tasks ? { extensions: { 'io.modelcontextprotocol/tasks': {} } } : {};
    const headers = { authorization: `Bearer ${config.bearerToken}`, 'x-bezbrowser-client-id': principal,
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
      'mcp-protocol-version': VERSION, 'mcp-method': method };
    if (params.name ?? params.taskId) headers['mcp-name'] = params.name ?? params.taskId;
    const response = await fetch(endpoint, { method: 'POST', headers, signal: AbortSignal.timeout(timeout),
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params: { ...params, _meta: {
        'io.modelcontextprotocol/protocolVersion': VERSION,
        'io.modelcontextprotocol/clientCapabilities': capabilities,
      } } }) });
    if (!response.ok) throw Object.assign(error('HTTP_ERROR'), { httpStatus: response.status });
    const text = await response.text();
    let body;
    if (response.headers.get('content-type')?.includes('text/event-stream')) {
      body = text.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5))).find(item => item.id === id);
    } else body = JSON.parse(text);
    requireTrue(body && body.id === id, 'INVALID_RPC_RESPONSE');
    if (body.error) throw error(`RPC_${String(body.error.code).replace('-', 'NEG_')}`);
    return body.result;
  }
  function assertTool(result) {
    if (result?.isError) {
      const detail = result.structuredContent?.error;
      throw Object.assign(error(detail?.code ?? 'TOOL_ERROR'), { commandId: detail?.details?.commandId });
    }
    return result;
  }
  async function tool(principal, name, args, options) {
    return assertTool(await rpc(principal, 'tools/call', { name, arguments: args }, options));
  }
  const argsFor = tab => ({ browserId, tabId: tab.tabId, leaseId: tab.leaseId, timeoutMs: 8000 });
  const evaluated = result => assertTool(result).structuredContent?.result?.value;
  const fixtureExpression = `({run:document.body?.dataset.run,role:document.body?.dataset.role,value:document.querySelector('#value')?.value,output:document.querySelector('#output')?.textContent,clicks:window.fixtureClicks,chrome:navigator.userAgent.match(/Chrome\\/([0-9.]+)/)?.[1]})`;
  async function evaluate(tab, expression = fixtureExpression) {
    return evaluated(await tool(tab.principal, 'browser_evaluate', { ...argsFor(tab), expression, awaitPromise: false }));
  }
  async function step(name, fn, keepGoing = false) {
    const started = Date.now();
    try { const detail = await fn(); receipt.steps.push({ name, passed: true, durationMs: Date.now() - started, ...detail }); save(); return detail; }
    catch (e) { failed = true; receipt.steps.push({ name, passed: false, durationMs: Date.now() - started, error: safeError(e) }); save(); if (!keepGoing) throw e; }
  }
  async function expectDenied(principal, args) {
    const result = await rpc(principal, 'tools/call', { name: 'browser_evaluate', arguments: args });
    requireTrue(result?.isError === true && result.structuredContent?.error?.code === 'LEASE_REQUIRED', 'LEASE_DENIAL_NOT_OBSERVED');
  }
  try {
    await step('connected browser matches installed extension', async () => {
      const status = (await tool(principals[0], 'browser_status', {})).structuredContent;
      const browser = status?.browsers?.find(item => item.browserId === browserId);
      requireTrue(browser?.status === 'connected', 'EXPECTED_BROWSER_OFFLINE');
      receipt.browserLabel = browser.browserLabel;
      return { extensionVersion: browser.extensionVersion, browserLabel: browser.browserLabel };
    });
    await step('create two inactive fixture tabs', async () => {
      for (let i = 0; i < 2; i++) {
        const role = i === 0 ? 'A' : 'B';
        const html = `<!doctype html><meta charset="utf-8"><title>Bezbrowser acceptance ${role}</title><body data-run="${runId}" data-role="${role}" style="font:24px sans-serif;padding:32px;background:#eef3fa"><h1>Bezbrowser ${role}</h1><input id="value" autocomplete="off"><button id="apply" type="button">Apply</button><p><output id="output"></output></p><script>window.fixtureClicks=0;document.querySelector('#apply').onclick=()=>{window.fixtureClicks++;document.querySelector('#output').textContent=document.querySelector('#value').value;};</script></body>`;
        const result = (await tool(principals[i], 'browser_tabs', { browserId, action: 'create', active: false,
          url: 'data:text/html;charset=utf-8,' + encodeURIComponent(html), owner: `acceptance-${runId}-${role}`,
          ttlMs: 180000, timeoutMs: 8000, requestId: `${runId}-create-${role}` })).structuredContent;
        const tabId = result?.tab?.tabId ?? result?.tab?.id;
        requireTrue(Number.isSafeInteger(tabId) && typeof result?.lease?.leaseId === 'string', 'INVALID_CREATED_TAB');
        owned.push({ tabId, leaseId: result.lease.leaseId, principal: principals[i], role });
        receipt.createdTabIds.push(tabId); save();
        requireTrue(result.tab.active === false, 'CREATED_TAB_WAS_ACTIVE');
      }
      await Promise.all(owned.map(async tab => {
        const end = Date.now() + 8000;
        while (true) {
          const state = await evaluate(tab);
          if (state?.run === runId && state.role === tab.role && state.value === '' && state.clicks === 0) return;
          if (Date.now() >= end) throw error('FIXTURE_NOT_READY');
          await delay(150);
        }
      }));
      return { tabs: owned.map(tab => ({ role: tab.role, tabId: tab.tabId })) };
    });
    await step('parallel typing and clicking remain isolated', async () => {
      await Promise.all(owned.map(tab => tool(tab.principal, 'browser_type', { ...argsFor(tab), selector: '#value', clear: true, text: `agent-${tab.role}-${runId}` })));
      await Promise.all(owned.map(tab => tool(tab.principal, 'browser_click', { ...argsFor(tab), selector: '#apply' })));
      const states = await Promise.all(owned.map(tab => evaluate(tab)));
      for (let i = 0; i < owned.length; i++) {
        const tab = owned[i], state = states[i];
        requireTrue(state?.run === runId && state.role === tab.role && state.value === `agent-${tab.role}-${runId}` && state.output === state.value && state.clicks === 1, 'TAB_ISOLATION_FAILED');
      }
      return { chromeVersion: states[0].chrome, independentPrincipals: 2 };
    });
    await step('cross-principal lease and stale lease are denied', async () => {
      const tab = owned[0];
      await expectDenied(principals[1], { ...argsFor(tab), expression: 'true' });
      const stale = tab.leaseId;
      await tool(tab.principal, 'browser_tab_release', argsFor(tab));
      const renewed = (await tool(tab.principal, 'browser_tab_claim', { browserId, tabId: tab.tabId,
        owner: `acceptance-${runId}-A`, ttlMs: 180000 })).structuredContent;
      requireTrue(typeof renewed?.leaseId === 'string' && renewed.leaseId !== stale, 'NEW_LEASE_NOT_CREATED');
      tab.leaseId = renewed.leaseId;
      await expectDenied(tab.principal, { ...argsFor(tab), leaseId: stale, expression: 'true' });
      return { crossPrincipalDenied: true, staleLeaseDenied: true };
    });
    await step('one modern MCP Task completes in the real profile', async () => {
      const tab = owned[0];
      const created = await tool(tab.principal, 'browser_evaluate', { ...argsFor(tab), expression: fixtureExpression, awaitPromise: false }, { tasks: true });
      requireTrue(created?.resultType === 'task' && typeof created.taskId === 'string', 'MODERN_TASK_NOT_CREATED');
      const end = Date.now() + 10000;
      while (true) {
        const task = await rpc(tab.principal, 'tasks/get', { taskId: created.taskId }, { tasks: true, timeout: 5000 });
        if (task.status === 'completed') {
          const state = evaluated(task.result);
          requireTrue(state?.run === runId && state.role === 'A' && state.clicks === 1, 'TASK_RESULT_INCORRECT');
          return { taskId: created.taskId, status: task.status };
        }
        requireTrue(!['failed', 'cancelled'].includes(task.status), 'TASK_TERMINATED_UNSUCCESSFULLY');
        requireTrue(Date.now() < end, 'TASK_COMPLETION_TIMEOUT');
        await delay(150);
      }
    });
    for (const tab of owned) await step(`background screenshot ${tab.role} after input`, async () => {
      const result = await tool(tab.principal, 'browser_screenshot', { ...argsFor(tab), format: 'png', fullPage: false }, { timeout: 11000 });
      const image = result.content?.find(item => item.type === 'image');
      requireTrue(image?.mimeType === 'image/png' && typeof image.data === 'string', 'SCREENSHOT_IMAGE_MISSING');
      const png = Buffer.from(image.data, 'base64');
      requireTrue(png.length > 24 && png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')), 'SCREENSHOT_INVALID_PNG');
      const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
      requireTrue(width > 0 && height > 0, 'SCREENSHOT_EMPTY');
      return { bytes: png.length, width, height, sha256: createHash('sha256').update(png).digest('hex') };
    }, true);
  } catch (e) { failed = true; receipt.failure = safeError(e); }
  finally {
    for (const tab of owned) {
      try {
        const result = (await tool(tab.principal, 'browser_tabs', { ...argsFor(tab), action: 'close', requestId: `${runId}-close-${tab.role}` }, { timeout: 11000 })).structuredContent;
        requireTrue(result?.closed === true, 'CLOSE_NOT_CONFIRMED');
        receipt.cleanup.push({ tabId: tab.tabId, closed: true });
      } catch (e) { failed = true; receipt.cleanup.push({ tabId: tab.tabId, closed: false, error: safeError(e) }); }
      save();
    }
    receipt.finishedAt = new Date().toISOString();
    receipt.status = failed ? 'failed' : 'passed';
    save();
    console.log(JSON.stringify({ receiptPath, ...receipt }));
    if (failed) process.exitCode = 1;
  }
}

main().catch(e => { console.error(JSON.stringify({ status: 'failed_before_browser_actions', error: safeError(e) })); process.exitCode = 1; });
