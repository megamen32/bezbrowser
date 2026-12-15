import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, cpSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { startServer } from '../src/server.mjs';

const fixtureHtml = '<!doctype html><meta charset="utf-8"><title>BezBrowser feature fixture</title>' +
  '<input id="upload" type="file" multiple><textarea id="plain"></textarea>' +
  '<div id="rich" contenteditable="true">Rich paste target</div>' +
  '<button id="dialog">Open prompt</button>' +
  '<script>' +
  'document.querySelector("#upload").addEventListener("change",()=>{window.uploadChanged=true;});' +
  'document.querySelector("#rich").addEventListener("paste",event=>{' +
    'window.richTypes=Array.from(event.clipboardData.types);window.richHtml=event.clipboardData.getData("text/html");' +
    'event.preventDefault();document.querySelector("#rich").textContent="handled";});' +
  'document.querySelector("#dialog").addEventListener("click",()=>{' +
    'window.promptResult=prompt("feature prompt","");});' +
  '</script>';

test('real Chrome extension feature lifecycle: files, virtual clipboard, dialog, logs and owned downloads',
  { skip: !process.env.BEZBROWSER_CHROME && 'Set BEZBROWSER_CHROME to a full Chrome/Chromium build with extension support.', timeout: 90000 },
  async t => {
    const directory = mkdtempSync(join(tmpdir(), 'bezbrowser-features-chrome-'));
    const downloads = join(directory, 'downloads');
    const profile = join(directory, 'profile');
    mkdirSync(downloads);
    mkdirSync(join(profile, 'Default'), { recursive: true });
    writeFileSync(join(profile, 'Default', 'Preferences'), JSON.stringify({
      download: { default_directory: downloads, prompt_for_download: false, directory_upgrade: true },
    }));
    const bytes = Buffer.from('BezBrowser integration download\n', 'utf8');
    const web = createServer((request, response) => {
      const url = new URL(request.url, 'http://fixture.test');
      if (url.pathname === '/download') {
        response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8',
          'content-disposition': 'attachment; filename="feature-result.txt"', 'content-length': bytes.length });
        response.end(bytes);
      } else if (url.pathname === '/pixel.svg') {
        response.writeHead(200, { 'content-type':'image/svg+xml' });
        response.end('<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><rect width="2" height="2" fill="red"/></svg>');
      } else if (url.pathname === '/trace') {
        request.resume();
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{"ok":true}');
      } else {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end(fixtureHtml);
      }
    });
    let runtime, chrome, chromeLog = '', spawnError;
    async function stopChrome() {
      if (!chrome || chrome.exitCode !== null || chrome.signalCode !== null) return;
      const exited = once(chrome, 'exit').catch(() => {});
      chrome.kill('SIGTERM');
      let timer;
      await Promise.race([exited, new Promise(resolve => { timer = setTimeout(resolve, 2000); })]);
      clearTimeout(timer);
      if (chrome.exitCode === null && chrome.signalCode === null) { chrome.kill('SIGKILL'); await exited; }
    }
    t.after(async () => {
      await stopChrome();
      if (runtime) await runtime.close();
      if (web.listening) await new Promise(resolve => { web.close(resolve); web.closeAllConnections(); });
      rmSync(directory, { recursive: true, force: true });
    });
    await new Promise((resolve, reject) => {
      web.once('error', reject);
      web.listen(0, '127.0.0.1', resolve);
    });
    const origin = 'http://127.0.0.1:' + web.address().port;
    const config = { host: '127.0.0.1', port: 0, stateDir: join(directory, 'state'), requestTimeoutMs: 15000,
      tokens: [{id:'outsider',token:randomBytes(32).toString('hex')}],
      deviceKey: randomBytes(32).toString('hex'), bearerToken: randomBytes(32).toString('hex') };
    runtime = await startServer(config);
    const port = runtime.address.port;
    const extension = join(directory, 'extension');
    cpSync(resolve('extension'), extension, { recursive: true });
    writeFileSync(join(extension, 'bootstrap.json'), JSON.stringify({
      serverUrl: 'ws://127.0.0.1:' + port + '/bridge', deviceKey: config.deviceKey, browserLabel: 'feature-integration',
    }), { mode: 0o600 });
    chrome = spawn(process.env.BEZBROWSER_CHROME, [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking',
      '--disable-component-update', '--disable-sync', '--no-first-run', '--no-default-browser-check',
      '--user-data-dir=' + profile, '--disable-extensions-except=' + extension, '--load-extension=' + extension, 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    chrome.stderr.on('data', chunk => { chromeLog = (chromeLog + chunk.toString()).slice(-16000); });
    chrome.on('error', error => { spawnError = error; });
    async function waitFor(fn, timeoutMs = 15000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (spawnError) throw spawnError;
        if (chrome.exitCode !== null || chrome.signalCode !== null)
          throw new Error('Chrome exited before the fixture completed: ' + chromeLog);
        const value = await fn();
        if (value) return value;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      throw new Error('Timed out waiting for the feature fixture. Chrome log: ' + chromeLog);
    }
    await waitFor(() => runtime.service.bridge.list().length === 1);
    const browserId = runtime.service.bridge.list()[0].browserId;
    let requestId = 0;
    async function rpc(name, args, agent = 'feature-agent') {
      const response = await fetch('http://127.0.0.1:' + port + '/mcp', {
        method: 'POST', signal: AbortSignal.timeout(20000),
        headers: { authorization: 'Bearer ' + (agent==='other-agent' ? config.tokens[0].token : config.bearerToken),
          'content-type': 'application/json', accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': name, 'x-bezbrowser-client-id': agent },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++requestId, method: 'tools/call',
          params: { name, arguments: { browserId, ...args }, _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {},
          } } }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      const value = response.headers.get('content-type')?.includes('text/event-stream')
        ? (await response.text()).split('\n').filter(line => line.startsWith('data:'))
          .map(line => JSON.parse(line.slice(5))).find(message => Object.hasOwn(message, 'id'))
        : await response.json();
      assert.ok(value && !value.error, JSON.stringify(value));
      return value.result;
    }
    async function call(name, args = {}, agent) {
      const result = await rpc(name, args, agent);
      assert.ok(!result.isError, name + ': ' + JSON.stringify(result));
      return result.structuredContent;
    }
    const opened = await call('browser_tabs', { action: 'create', url: origin + '/', sessionId: 'feature-session' });
    const own = { tabId: opened.lease.tabId, leaseId: opened.lease.leaseId };
    const peer = await call('browser_tabs', { action: 'create', url: origin + '/', sessionId: 'feature-session' });
    const peerArgs = { tabId: peer.lease.tabId, leaseId: peer.lease.leaseId };
    const outsider = await call('browser_tabs', { action: 'create', url: origin + '/', sessionId: 'outsider' }, 'other-agent');
    const outsiderArgs = { tabId: outsider.lease.tabId, leaseId: outsider.lease.leaseId };
    async function evaluate(expression, args = own) {
      const result = await call('browser_evaluate', { ...args, expression, awaitPromise: true });
      return result.result.value;
    }
    await waitFor(() => evaluate('Boolean(document.querySelector("#upload"))'));
    t.diagnostic('Authenticated real extension and created isolated temporary tabs.');

    const observing = await call('browser_events', { ...own, domains: ['Page', 'Runtime', 'Log', 'Network'] });
    await evaluate('console.error("feature-event password=hidden-value");' +
      'fetch("/trace?token=hidden-value",{method:"POST",body:"private-request-body"}).then(()=>true)');
    const logs = await call('browser_logs', { ...own, cursor: observing.cursor, kind: 'console', contains: 'feature-event', waitMs: 2000 });
    assert.ok(logs.events.some(event => event.method === 'Runtime.consoleAPICalled'));
    assert.doesNotMatch(JSON.stringify(logs), /hidden-value/);
    const network = await call('browser_logs', { ...own, cursor: observing.cursor, kind: 'network' });
    assert.ok(network.events.some(event => event.data?.request?.url?.includes('/trace')));
    assert.doesNotMatch(JSON.stringify(network), /hidden-value|private-request-body/);

    const armed = await call('browser_files_arm', { ...own, kind: 'upload' });
    await call('browser_click', { ...own, selector: '#upload' });
    const chooser = await call('browser_files_status', { ...own, generation: armed.generation, kind: 'upload', waitMs: 2000 });
    assert.ok(chooser.chooser?.backendNodeId, JSON.stringify(chooser));
    const uploadText = 'Inline UTF-8 upload: Привет\n';
    const uploaded = await call('browser_files_upload', { ...own, generation: armed.generation, chooserId: chooser.chooser.chooserId,
      files: [{ name: 'hello.txt', mimeType: 'text/plain', data: Buffer.from(uploadText, 'utf8').toString('base64') }] });
    assert.equal(uploaded.count, 1);
    assert.equal(await evaluate('document.querySelector("#upload").files[0].text()'), uploadText);
    assert.equal(await evaluate('window.uploadChanged'), true);
    t.diagnostic('Real file chooser interception and inline File upload verified in the page.');

    await call('browser_clipboard_write', { ...own, text: 'virtual clipboard text',
      items: [{ mimeType: 'text/html', data: '<strong>rich clipboard</strong>' }] });
    assert.equal((await call('browser_clipboard_read', peerArgs)).items[0].data, 'virtual clipboard text');
    assert.equal((await call('browser_clipboard_read', outsiderArgs, 'other-agent')).items.length, 0);
    const plainPaste = await call('browser_clipboard_paste', { ...own, selector: '#plain' });
    assert.equal(plainPaste.insertedTextFallback, true);
    assert.equal(await evaluate('document.querySelector("#plain").value'), 'virtual clipboard text');
    const richPaste = await call('browser_clipboard_paste', { ...own, selector: '#rich' });
    assert.equal(richPaste.handledByPage, true);
    assert.equal(richPaste.insertedTextFallback, false);
    assert.equal(await evaluate('window.richHtml'), '<strong>rich clipboard</strong>');
    assert.equal(await evaluate('document.querySelector("#rich").textContent'), 'handled');
    await evaluate('document.querySelector("#plain").setSelectionRange(0,7);true');
    const copied = await call('browser_clipboard_read', { ...own, source: 'page', selector: '#plain' });
    assert.equal(copied.items.find(item => item.mimeType === 'text/plain').data, 'virtual');

    await call('browser_dialog_get', own);
    const clicking = call('browser_click', { ...own, selector: '#dialog' });
    clicking.catch(() => {}); // Awaited after handling; teardown may reject it if an assertion fails.
    const dialog = await call('browser_dialog_get', { ...own, waitMs: 2000 });
    assert.equal(dialog.dialog?.type, 'prompt', JSON.stringify(dialog));
    await call('browser_dialog_handle', { ...own, dialogId: dialog.dialog.dialogId, accept: true, promptText: 'feature-response' });
    await clicking;
    await waitFor(() => evaluate('window.promptResult === "feature-response"'));
    t.diagnostic('Session MIME clipboard, real paste handlers, copy selection and JavaScript prompt verified.');

    const started = await call('browser_files_download', { ...own, url: origin + '/download', filename: 'feature-result.txt' });
    const downloadId = started.downloads[0].id;
    const rejected = await rpc('browser_files_status', { ...outsiderArgs, downloadId }, 'other-agent');
    assert.equal(rejected.isError, true);
    assert.match(JSON.stringify(rejected), /DOWNLOAD_NOT_OWNED/);
    const completed = await call('browser_files_status', { ...own, downloadId, kind: 'download', waitMs: 10000 });
    assert.equal(completed.downloads[0].state, 'complete', JSON.stringify(completed));
    const filename = completed.downloads[0].filename;
    assert.equal(dirname(filename), downloads);
    assert.deepEqual(readFileSync(filename), bytes);
    await evaluate(`document.body.insertAdjacentHTML('beforeend', '<img id="fixture-resource" src="/pixel.svg">'); true`);
    const saved = await call('browser_files_save_resource', { ...own, selector:'#fixture-resource', filename:'fixture-copy.svg' });
    assert.equal(saved.original.download.state,'complete');
    assert.equal(saved.original.size,readFileSync(saved.original.download.filename).length);
    assert.equal(saved.original.sha256,createHash('sha256').update(readFileSync(saved.original.download.filename)).digest('hex'));
    await evaluate(`(() => {const blob=new Blob(['synthetic blob'],{type:'text/plain'});document.body.insertAdjacentHTML('beforeend','<a id="blob-resource">blob</a><a id="data-resource">data</a>');document.querySelector('#blob-resource').href=URL.createObjectURL(blob);document.querySelector('#data-resource').href='data:text/plain;base64,c3ludGhldGljIGRhdGE=';return true})()`);
    for (const [selector, expected] of [['#blob-resource','synthetic blob'],['#data-resource','synthetic data']]) {
      const result=await call('browser_files_save_resource',{...own,selector,filename:selector.slice(1)+'.txt'});
      const output=readFileSync(result.original.download.filename);
      assert.equal(output.toString(),expected);
      assert.equal(result.original.sha256,createHash('sha256').update(output).digest('hex'));
    }
    const transformed=await call('browser_files_save_resource',{...own,selector:'#fixture-resource',filename:'original.svg',transform:'png',transformedFilename:'converted.png'});
    const png=readFileSync(transformed.transformed.download.filename);
    assert.deepEqual(png.subarray(0,8),Buffer.from('89504e470d0a1a0a','hex'));
    assert.equal(transformed.transformed.sha256,createHash('sha256').update(png).digest('hex'));
    assert.deepEqual([transformed.transformed.width,transformed.transformed.height],[2,2]);
    const rootNode=await call('browser_cdp',{...own,method:'DOM.getDocument',params:{}});
    const node=await call('browser_cdp',{...own,method:'DOM.querySelector',params:{nodeId:rootNode.root.nodeId,selector:'#data-resource'}});
    const described=await call('browser_cdp',{...own,method:'DOM.describeNode',params:{nodeId:node.nodeId}});
    const byElement=await call('browser_files_save_resource',{...own,backendNodeId:described.node.backendNodeId,filename:'element.txt'});
    assert.equal(readFileSync(byElement.original.download.filename,'utf8'),'synthetic data');
    const deniedSave=await rpc('browser_files_save_resource',{...own,selector:'#fixture-resource',filename:'denied.svg'},'other-agent');
    assert.equal(deniedSave.isError,true);
    assert.match(JSON.stringify(deniedSave),/LEASE_REQUIRED/);
    const audit = await call('browser_audit');
    assert.ok(audit.entries.some(entry => entry.operation === 'files.upload' && entry.status === 'completed'));
    assert.ok(audit.entries.some(entry => entry.operation === 'files.download' && entry.status === 'completed'));
    assert.doesNotMatch(JSON.stringify(audit), /feature-response|Inline UTF-8 upload/);
    const topSites = await call('browser_sessions', { action: 'topSites' });
    assert.ok(Array.isArray(topSites.value));
    t.diagnostic('Owned download completed and bytes read from the isolated profile download directory; top sites API returned successfully.');
  });

