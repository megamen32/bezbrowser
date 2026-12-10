#!/usr/bin/env node
import { runNativeExtensionStdio } from '../src/native-extension-mcp.mjs';

try {
  if (process.argv.length !== 4 || process.argv[2] !== '--config') throw new Error('configuration required');
  const server = await runNativeExtensionStdio({ configPath: process.argv[3] });
  // Closing the RPC transport stops admission, while accepted native writes
  // retain their own process/journal and are allowed to finish normally.
  const close = () => { void server.close().catch(() => { process.exitCode = 1; }); };
  process.on('SIGTERM', close);
  process.on('SIGINT', close);
  process.on('SIGHUP', close);
} catch {
  process.stderr.write('Native extension child could not load its protected configuration.\n');
  process.exitCode = 1;
}
