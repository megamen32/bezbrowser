import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// The native step ran nowhere for a while: it did not compile, and no check compiled it.
const script = fileURLToPath(new URL('../scripts/macos-extension-reload.swift', import.meta.url));
const skip = process.platform !== 'darwin' && 'needs macOS';

test('the native Chrome step compiles without warnings', { skip }, () => {
  const permissions = fileURLToPath(new URL('../scripts/macos-extension-permissions.swift', import.meta.url));
  for (const source of [script, permissions]) execFileSync('/usr/bin/swiftc', ['-typecheck', '-warnings-as-errors', source], { stdio: 'pipe' });
});

test('Store focus accepts the owned window or its native dialog, not another window', { skip }, () => {
  const source = readFileSync(script, 'utf8');
  const policy = source.match(/func isStoreDialog[\s\S]+?(?=\/\/ End Store focus policy\.)/)?.[0];
  assert.ok(policy);
  execFileSync('/usr/bin/swift', ['-'], { input: policy + `
    let cases: [(Bool, Bool, String?, String?, Bool)] = [
        (true, false, "AXWindow", nil, true),
        (false, true, "AXSheet", nil, true),
        (false, true, "AXDialog", nil, true),
        (false, true, "AXWindow", "AXDialog", true),
        (false, true, "AXWindow", "AXSystemDialog", true),
        (false, true, "AXWindow", "AXApplicationAlertDialog", true),
        (false, false, "AXSheet", nil, false),
        (false, false, "AXWindow", "AXDialog", false),
        (false, true, "AXWindow", "AXStandardWindow", false),
        (false, true, nil, nil, false),
    ]
    for (window, ancestor, role, subrole, expected) in cases {
        precondition(storeFocusMatches(ownedWindow: window, ownedAncestor: ancestor, role: role, subrole: subrole) == expected)
    }
  `, stdio: ['pipe', 'pipe', 'pipe'] });
});

test('the native Chrome step starts and answers with a receipt', { skip }, () => {
  const receipt = JSON.parse(execFileSync('/usr/bin/swift', [script], { encoding: 'utf8' }));
  assert.equal(receipt.status, 'unavailable');
  assert.equal(receipt.dispatched, false);
});

test('the native Chrome step finds its own arguments after those of the Swift interpreter', { skip }, () => {
  const own = ['profile', '1', '2', '3', '/profile', '/package', 'a'.repeat(32), 'chrome://version/#bezbrowser-0a',
    'chrome://version/#bezbrowser-0a', '-', '/Google Chrome'];
  for (const interpreter of [[], ['-interpret', script, '--']]) {
    const receipt = JSON.parse(execFileSync('/usr/bin/swift', [script, ...interpreter, ...own], { encoding: 'utf8' }));
    assert.doesNotMatch(receipt.reason, /invalid arguments/);
    assert.equal(receipt.dispatched, false);
  }
});
