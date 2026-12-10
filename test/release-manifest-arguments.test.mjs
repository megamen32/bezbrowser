import test from 'node:test';
import assert from 'node:assert/strict';
import * as publisher from '../scripts/release-manifest.mjs';

const entries = [
  ['--receipt', '/release/receipt.json'], ['--repository', 'owner/repo'], ['--tag', 'v0.4.4'],
  ['--commit', 'a'.repeat(40)], ['--output', '/release/stable.json'],
];
const usage = 'Usage: release-manifest.mjs --receipt FILE --repository OWNER/REPO --tag VERSION_TAG --commit SHA --output FILE';

test('release arguments accept each required literal value once in any order', () => {
  for (const ordered of [entries, [...entries].reverse(), [...entries.slice(2), ...entries.slice(0, 2)]]) {
    const argv = ordered.flat(), before = [...argv];
    assert.deepEqual(publisher.parseReleaseManifestArguments(argv), Object.fromEntries(ordered));
    assert.deepEqual(argv, before);
  }
});

test('release arguments preserve exact duplicate, unknown, missing and malformed errors', () => {
  for (const [argv, message] of [
    [[], 'All release arguments are required.'], [entries.slice(0, -1).flat(), 'All release arguments are required.'],
    [['--unknown', 'value'], usage], [['--receipt'], usage], [['--receipt', ''], usage],
    [['--receipt', '--output'], usage], [[...entries.flat(), '--receipt', '/other'], usage],
    [[...entries.flat(), '--unknown', 'value'], usage], [[...entries.flat(), 'extra'], usage],
  ]) assert.throws(() => publisher.parseReleaseManifestArguments(argv), { message });
});
