import test from 'node:test';
import assert from 'node:assert/strict';
import {serverTools} from '../scripts/lib/rust-catalog-policy.mjs';

test('Rust build includes only MCP schemas owned by the server', () => {
  const definitions = [
    {name: 'browser_status', inputSchema: {type: 'object'}, taskSupport: 'forbidden'},
    {name: 'browser_new', inputSchema: {type: 'object'}, taskSupport: 'optional'},
  ];
  for (const [tabNames, expected] of [
    [[], definitions.map(({taskSupport, ...schema}) => schema)],
    [['browser_new'], [{name: 'browser_status', inputSchema: {type: 'object'}}]],
    [['browser_new', 'browser_status'], []],
  ]) {
    assert.deepEqual(serverTools(definitions, new Set(tabNames)), expected);
  }
});
