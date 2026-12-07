import test from 'node:test';
import assert from 'node:assert/strict';
import { agentDesktopArguments, agentDesktopPlist, developerModeState } from '../scripts/agent-desktop-macos.mjs';

test('uses documented agent-desktop checkbox state filters', () => {
  assert.equal(developerModeState(false), 'checked=false');
  assert.equal(developerModeState(true), 'checked=true');
});

test('builds a direct agent-desktop argv and Aqua LaunchAgent plist', () => {
  const executable = '/Users/user/.local/share/agent-desktop/node_modules/agent-desktop/bin/agent-desktop';
  const args = agentDesktopArguments('find', 'window-7', ['--role', 'button', '--first']);
  assert.deepEqual(args, ['find', '--window-id', 'window-7', '--headed', '--role', 'button', '--first']);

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

