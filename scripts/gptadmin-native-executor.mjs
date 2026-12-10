#!/usr/bin/env node
// Optional central-side adapter. The MCP grant is for a narrow child tool, never a shell.
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { atomicWrite, extensionId, privateDirectory } from './lib/install-utils.mjs';
import { withConfirmationLock } from './lib/confirmation-lock.mjs';
import { createGptadminNativePolicy, GPTADMIN_NATIVE_MAX_REQUEST, GPTADMIN_NATIVE_MAX_REPLY } from './lib/gptadmin-native-policy.mjs';
import manifest from '../extension/manifest.json' with { type: 'json' };

const execute = promisify(execFile);
const MAX_REQUEST = GPTADMIN_NATIVE_MAX_REQUEST, MAX_REPLY = GPTADMIN_NATIVE_MAX_REPLY;
const policy = createGptadminNativePolicy({ ownExtensionId: extensionId(manifest) });

async function privateRead(filename, limit = MAX_REQUEST) {
  policy.assertAbsolute(filename);
  const stat = await fs.lstat(filename);
  policy.privateStat({ isFile: stat.isFile(), isSymbolicLink: stat.isSymbolicLink(), uid: stat.uid, mode: stat.mode, size: stat.size }, process.getuid(), limit);
  policy.privateRealpath(filename, await fs.realpath(filename));
  return fs.readFile(filename, 'utf8');
}
async function save(filename, value) {
  // Complete the file and directory fsync before executing a dispatch plan.
  await atomicWrite(filename, JSON.stringify(value) + '\n');
  const file = await fs.open(filename, 'r');
  try { await file.sync(); } finally { await file.close(); }
  const directory = await fs.open(path.dirname(filename), 'r');
  try { await directory.sync(); } catch (error) { if (!policy.ignoreDirectorySyncError(error)) throw error; }
  finally { await directory.close(); }
}
async function processIdentity(pid = process.pid) {
  const observed = await execute('ps', ['-ww', '-p', String(pid), '-o', 'uid=', '-o', 'lstart=', '-o', 'command='],
    { env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, timeout: 5000, maxBuffer: 128 * 1024 })
    .then(({ stdout }) => ({ stdout }), error => ({ error }));
  return policy.processIdentity(pid, observed);
}
async function ownerAlive(owner) {
  const pid = policy.ownerPid(owner);
  if (pid === null) return false;
  return policy.ownerMatches(owner, await processIdentity(pid));
}

export async function connectHub(config, token, { fetch: fetchImplementation } = {}) {
  const client = new Client({ name: 'bezbrowser-gptadmin-native-executor', version: manifest.version });
  client.onerror = () => {};
  const transport = new StreamableHTTPClientTransport(new URL(config.endpoint), {
    requestInit: { headers: { authorization: 'Bearer ' + token }, redirect: 'error' },
    ...(fetchImplementation ? { fetch: fetchImplementation } : {}),
    reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
  });
  try { await client.connect(transport, { timeout: config.timeoutMs }); return client; }
  catch { await client.close().catch(() => {}); throw new Error('NATIVE_EXECUTOR_UNAVAILABLE'); }
}

/** Injectable connection is solely a test seam; the CLI always uses the fixed private config. */
export async function executeNative(configFile, input, { connect = connectHub } = {}) {
  let client, dispatchReserved = false;
  try {
    const request = policy.parseInput(input);
    const config = policy.validateConfig(JSON.parse(await privateRead(configFile)));
    const { binding, wire } = policy.mapRequest(request, config);
    const token = policy.token(await privateRead(config.authFile, 8192));
    await privateDirectory(config.journalDir);
    policy.privateRealpath(config.journalDir, await fs.realpath(config.journalDir));
    const { key, filename, bindingHash } = policy.journalLocation(config, binding, request);
    return await withConfirmationLock(path.join(config.journalDir, key + '.sqlite'), await processIdentity(), ownerAlive, async () => {
      const observed = await privateRead(filename, 4 * MAX_REPLY).then(text => ({ text }), error => ({ error }));
      const plan = policy.plan({ request, wire, binding, bindingHash, journal: policy.parseJournal(observed) });
      let journal = plan.journal;
      const persist = () => save(filename, journal);
      const call = async payload => {
        dispatchReserved = true;
        client ??= await connect(config, token);
        const raw = await client.callTool({ name: 'exec', arguments: {
          call: { target: config.target, tool: 'native_extension', args: payload },
          max_calls: 1, max_output_bytes: MAX_REPLY, timeout_ms: config.timeoutMs,
        } }, { timeout: config.timeoutMs });
        return policy.validateResponse(raw, payload, { request, binding, token, endpoint: config.endpoint });
      };
      const effects = {
        return: () => plan.response,
        async reconcile() {
          const status = await call({ action: 'status', profileId: wire.profileId, requestId: wire.requestId });
          const next = policy.reconcile(journal, wire.action, status);
          journal = next.journal;
          if (next.persist) await persist();
          return next.response;
        },
        async dispatch() {
          try {
            const response = await call(wire);
            const next = policy.applyResponse(journal, wire.action, response);
            journal = next.journal;
            await persist();
            return next.response;
          } catch {
            journal = policy.markUnknown(journal, wire.action);
            await persist();
            return policy.failure();
          }
        },
      };
      if (plan.reserve) dispatchReserved = true;
      if (plan.persist) await persist();
      return effects[plan.kind]();
    });
  } catch (error) {
    return policy.errorResponse(error, dispatchReserved);
  } finally { await client?.close().catch(() => {}); }
}

if (process.argv[1] && await fs.realpath(process.argv[1]).catch(() => '') === fileURLToPath(import.meta.url)) {
  let response;
  try {
    const configPath = policy.cliConfigPath(process.argv);
    const chunks = []; let size = 0;
    for await (const chunk of process.stdin) { size += chunk.length; policy.inputSize(size); chunks.push(chunk); }
    response = await executeNative(configPath, Buffer.concat(chunks).toString('utf8'));
  } catch (error) { response = policy.cliFailure(error); }
  process.stdout.write(JSON.stringify(response) + '\n');
}
