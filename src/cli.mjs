#!/usr/bin/env node
import './ws-runtime.mjs';
import { parseArgs } from 'node:util';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig, startServer } from './server.mjs';
import { runStdio } from './mcp-stdio.mjs';

function localUrl(config) {
  const hostname = ['0.0.0.0', '::', '[::]'].includes(config.host) ? '127.0.0.1' : config.host;
  const host = hostname.includes(':') && !hostname.startsWith('[') ? `[${hostname}]` : hostname;
  return `http://${host}:${config.port}${config.mcpPath}`;
}

export async function main(argv = process.argv.slice(2)) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    config: { type: 'string' }, url: { type: 'string' }, 'client-id': { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  } });
  const command = positionals[0] ?? 'stdio';
  if (values.help || command === 'help') {
    process.stdout.write('bezbrowser-server-mcp\n\n'
      + '  serve --config /absolute/config.json\n'
      + '  stdio --config /absolute/config.json [--client-id stable-agent-id] [--url http://127.0.0.1:17865/mcp]\n'
      + '  status --config /absolute/config.json\n\n'
      + 'The standalone daemon owns browser connections, leases and durable Tasks.\n'
      + 'Stdio connects to that daemon. A stable client-id retains its task namespace across restarts.\n'
      + 'BEZBROWSER_CONFIG can supply the config path.\n');
    return;
  }
  if (!['serve', 'stdio', 'status'].includes(command) || positionals.length > 1) throw new Error('Expected serve, stdio, or status; see --help');
  const configPath = values.config ?? process.env.BEZBROWSER_CONFIG
    ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'bezbrowser', 'config.json');
  const config = loadConfig(configPath);
  if (command === 'serve') {
    const running = await startServer(config);
    const address = running.address;
    process.stderr.write(`[bezbrowser] Listening on ${config.host}:${address.port}; MCP ${config.mcpPath}, extension ${config.bridgePath}\n`);
    await new Promise((resolveDone, reject) => {
      let stopping = false;
      const stop = () => {
        if (stopping) return;
        stopping = true;
        running.close().then(resolveDone, reject);
      };
      process.once('SIGTERM', stop);
      process.once('SIGINT', stop);
    });
    return;
  }
  const url = values.url ?? config.serverUrl ?? localUrl(config);
  if (command === 'status') {
    const health = new URL('/health', url);
    const response = await fetch(health, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error(`bezbrowser daemon health returned HTTP ${response.status}`);
    process.stdout.write(`${JSON.stringify(await response.json())}\n`);
    return;
  }
  if (values['client-id'] !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(values['client-id'])) throw new Error('Invalid --client-id');
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try {
    await runStdio({ url, token: config.bearerToken, clientId: values['client-id'], signal: controller.signal });
  } finally {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
  }
}

// Installed services and MCP children use PREFIX/current, which is a symlink.
// Node resolves the module URL to its release path, but keeps argv[1] as invoked.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href) {
  main().catch(error => {
    process.stderr.write(`[bezbrowser] ${error.message}\n`);
    process.exitCode = 1;
  });
}
