import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { serviceDefinition } from '../scripts/service.mjs';

const supported = process.platform === 'linux' &&
  spawnSync('systemd-analyze', ['--version'], { encoding: 'utf8' }).status === 0;

test('generated systemd units accept scalar WorkingDirectory paths', { skip: !supported }, async t => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'bezbrowser-systemd-'));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  const runtimeDirectory = path.join(temporary, 'runtime');
  await fs.mkdir(runtimeDirectory, { mode: 0o700 });
  for (const name of ['plain', 'space and %h literal']) {
    await t.test(name, async () => {
      const prefix = path.join(temporary, name);
      await fs.mkdir(path.join(prefix, 'current'), { recursive: true });
      const service = serviceDefinition({
        prefix, nodePath: process.execPath,
        configPath: path.join(prefix, 'config/server.json'),
      }, 'systemd');
      const file = path.join(temporary, service.label);
      await fs.writeFile(file, service.text);
      const verified = spawnSync('systemd-analyze', ['--user', 'verify', file], {
        encoding: 'utf8', timeout: 15_000,
        env: { ...process.env, XDG_RUNTIME_DIR: runtimeDirectory },
      });
      assert.equal(verified.error, undefined);
      assert.equal(verified.status, 0, verified.stderr);
    });
  }
});
