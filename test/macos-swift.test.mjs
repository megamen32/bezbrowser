import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// The native step ran nowhere for a while: it did not compile, and no check compiled it.
const script = fileURLToPath(new URL('../scripts/macos-extension-reload.swift', import.meta.url));
const skip = process.platform !== 'darwin' && 'needs macOS';

test('the native Chrome step compiles without warnings', { skip }, () => {
  execFileSync('/usr/bin/swiftc', ['-typecheck', '-warnings-as-errors', script], { stdio: 'pipe' });
});

test('the native Chrome step starts and answers with a receipt', { skip }, () => {
  const receipt = JSON.parse(execFileSync('/usr/bin/swift', [script], { encoding: 'utf8' }));
  assert.equal(receipt.status, 'unavailable');
  assert.equal(receipt.dispatched, false);
});
