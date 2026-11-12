import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const repository = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test('installer stages privately, omits packaged credentials, and fences activation', { timeout: 240_000 }, async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'bezbrowser-installer-test-'));
  const source = path.join(temporary, 'source checkout');
  const prefix = path.join(temporary, 'installed prefix');
  const invoke = (script, args = []) => spawnSync(process.execPath, [path.join(source, 'scripts', script), ...args], { encoding: 'utf8', timeout: 190_000, maxBuffer: 2 * 1024 * 1024 });
  try {
    await fs.mkdir(source);
    await fs.cp(path.join(repository, 'scripts'), path.join(source, 'scripts'), { recursive: true });
    await fs.mkdir(path.join(source, 'src'));
    await fs.mkdir(path.join(source, 'extension'));
    for (const file of ['package.json', 'package-lock.json']) await fs.copyFile(path.join(repository, file), path.join(source, file));
    await fs.copyFile(path.join(repository, 'extension/manifest.json'), path.join(source, 'extension/manifest.json'));
    await fs.writeFile(path.join(source, 'src/cli.mjs'), '// This fixture does not start a server.\n');
    await fs.writeFile(path.join(source, 'extension/bootstrap.json'), '{"deviceKey":"DO_NOT_PACKAGE_THIS_FIXTURE_SECRET"}\n');
    await fs.writeFile(path.join(source, '.env'), 'DO_NOT_PACKAGE_THIS_FIXTURE_SECRET=true\n');

    const first = invoke('install.mjs', ['--prefix', prefix, '--service', 'none', '--browser-label', 'installer-test']);
    assert.equal(first.status, 0, first.stderr);
    const staged = JSON.parse(first.stdout);
    assert.equal(staged.activated, false);
    await assert.rejects(fs.lstat(path.join(prefix, 'current')), { code: 'ENOENT' });
    const config = JSON.parse(await fs.readFile(staged.configPath, 'utf8'));
    assert.equal((await fs.stat(staged.configPath)).mode & 0o777, 0o600);
    assert.equal((await fs.stat(staged.stateDir)).mode & 0o777, 0o700);
    assert.equal(first.stdout.includes(config.deviceKey), false);
    assert.equal(first.stdout.includes(config.bearerToken), false);
    const bootstrap = JSON.parse(await fs.readFile(path.join(staged.release, 'extension/bootstrap.json'), 'utf8'));
    assert.equal(bootstrap.deviceKey, config.deviceKey);
    assert.equal(bootstrap.serverUrl, 'ws://127.0.0.1:17865/bridge');
    assert.match(await fs.readFile(path.join(source, 'extension/bootstrap.json'), 'utf8'), /DO_NOT_PACKAGE_THIS_FIXTURE_SECRET/u);

    const second = invoke('install.mjs', ['--prefix', prefix, '--service', 'none', '--browser-label', 'installer-test']);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(JSON.parse(second.stdout).reused, true);
    assert.equal(JSON.parse(await fs.readFile(staged.configPath, 'utf8')).deviceKey, config.deviceKey);
    const changedIngress = invoke('install.mjs', ['--prefix', prefix, '--service', 'none', '--server-url', 'wss://different.example/bridge']);
    assert.notEqual(changedIngress.status, 0);
    assert.match(changedIngress.stderr, /publicUrl does not match/u);
    assert.equal(JSON.parse(await fs.readFile(staged.configPath, 'utf8')).publicUrl, undefined);

    const activationArgs = ['activate', '--prefix', prefix, '--release', staged.release, '--expected-current', 'none', '--service', 'none'];
    const activated = invoke('service.mjs', activationArgs);
    assert.equal(activated.status, 0, activated.stderr);
    assert.equal(await fs.realpath(path.join(prefix, 'current')), staged.release);
    const symlinkInvocation = spawnSync(process.execPath, [path.join(prefix, 'current/scripts/service.mjs'), '--help'], { encoding: 'utf8' });
    assert.equal(symlinkInvocation.status, 0, symlinkInvocation.stderr);
    assert.match(symlinkInvocation.stdout, /Usage:/u);
    const stale = invoke('service.mjs', activationArgs);
    assert.notEqual(stale.status, 0);
    assert.match(stale.stderr, /Current release changed/u);
    assert.equal(await fs.realpath(path.join(prefix, 'current')), staged.release);

    await fs.mkdir(path.join(prefix, '.activation-lock'));
    const locked = invoke('service.mjs', ['activate', '--prefix', prefix, '--release', staged.release, '--expected-current', staged.release, '--service', 'none']);
    assert.notEqual(locked.status, 0);
    assert.match(locked.stderr, /Another activation owns/u);
    assert.equal((await fs.stat(path.join(prefix, '.activation-lock'))).isDirectory(), true);

    const packed = invoke('package.mjs', ['--output', path.join(temporary, 'release.tar.gz')]);
    assert.equal(packed.status, 0, packed.stderr);
    const names = spawnSync('tar', ['-tzf', JSON.parse(packed.stdout).artifact], { encoding: 'utf8' });
    assert.equal(names.status, 0, names.stderr);
    assert.match(names.stdout, /bezbrowser\/package-lock\.json/u);
    assert.doesNotMatch(names.stdout, /(?:bootstrap\.json|node_modules|\/\.env)(?:\n|\/|$)/u);
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
});
