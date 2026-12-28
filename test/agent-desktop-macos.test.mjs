import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { agentDesktopArguments, agentDesktopPlist, isAgentDesktopMissing, runAgentDesktopStep } from '../scripts/agent-desktop-macos.mjs';

test('builds a direct agent-desktop argv and Aqua LaunchAgent plist', () => {
  const executable = '/Users/user/.local/share/agent-desktop/node_modules/agent-desktop/bin/agent-desktop';
  const args = agentDesktopArguments('find', 'window-7', ['--role', 'button', '--first']);
  assert.deepEqual(args, ['find', '--window-id', 'window-7', '--headed', '--role', 'button', '--first']);
  assert.deepEqual(agentDesktopArguments('find', 'focused'), ['find', '--surface', 'focused', '--headed']);

  const plist = agentDesktopPlist({
    label: 'com.bezrabotnyi.bezbrowser.agent-desktop.test',
    executable,
    args,
    outputPath: '/private/tmp/agent-desktop-output.json',
    errorPath: '/private/tmp/agent-desktop-error.log',
  });
  assert.match(plist, /<key>ProgramArguments<\/key><array><string>\/Users\/user\/\.local\/share\/agent-desktop\/node_modules\/agent-desktop\/bin\/agent-desktop<\/string>/u);
  assert.match(plist, /<string>find<\/string><string>--window-id<\/string><string>window-7<\/string><string>--headed<\/string>/u);
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>/u);
  assert.match(plist, /<key>LimitLoadToSessionType<\/key><string>Aqua<\/string>/u);
  assert.match(plist, /<key>StandardOutPath<\/key><string>\/private\/tmp\/agent-desktop-output\.json<\/string>/u);
  assert.match(plist, /<key>StandardErrorPath<\/key><string>\/private\/tmp\/agent-desktop-error\.log<\/string>/u);
});


const installed = ['/opt/homebrew/bin/agent-desktop', '/usr/local/bin/agent-desktop'].some(existsSync);
test('a missing agent-desktop is reported at once as missing', { skip: installed && 'agent-desktop is installed here' }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'bezbrowser-no-agent-desktop-'));
  const before = { HOME: process.env.HOME, PATH: process.env.PATH, AGENT_DESKTOP_PATH: process.env.AGENT_DESKTOP_PATH };
  t.after(async () => {
    for (const [name, value] of Object.entries(before)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    await rm(home, { recursive: true, force: true });
  });
  process.env.HOME = home; process.env.PATH = home; delete process.env.AGENT_DESKTOP_PATH;
  const started = Date.now();
  await assert.rejects(runAgentDesktopStep('profile', { pid: 1 }), error => isAgentDesktopMissing(error));
  assert(Date.now() - started < 5000);
});
