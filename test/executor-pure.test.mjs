import test from 'node:test';
import assert from 'node:assert/strict';
import { keyDescription, tabId, text, finite, metadata, short, snapshotNodes, snapshotResult, screenshotParams, clickTargetExpression, typeTargetExpression } from '../extension/executor-pure.js';

const code = fn => { try { fn(); return 'ok'; } catch (error) { return error.code; } };

test('argument checks are table-driven and raise INVALID_ARGUMENT', () => {
  assert.deepEqual([0, 7, -1, 1.5, '3'].map(value => code(() => tabId(value))), ['ok', 'ok', 'INVALID_ARGUMENT', 'INVALID_ARGUMENT', 'INVALID_ARGUMENT']);
  assert.deepEqual(['', 'a', 1].map(value => code(() => text(value, 'x'))), ['ok', 'ok', 'INVALID_ARGUMENT']);
  assert.deepEqual([0, -2.5, NaN, Infinity].map(value => code(() => finite(value, 'x'))), ['ok', 'ok', 'INVALID_ARGUMENT', 'INVALID_ARGUMENT']);
  assert.deepEqual([undefined, null, 12, 'abc'].map(value => short(value, 2)), [undefined, undefined, '12', 'ab']);
});

test('metadata keeps the tab fields agents see and a group only when Chrome has one', () => {
  assert.deepEqual(metadata({ id: 1, windowId: 2, title: 't', url: 'u', active: 1, incognito: 0, groupId: -1 }),
    { tabId: 1, windowId: 2, title: 't', url: 'u', active: true, incognito: false, groupId: -1 });
  assert.equal('groupId' in metadata({ id: 1 }), false);
});

test('keyDescription table', () => {
  const rows = [['Enter'], ['ctrl+a'], ['Shift+Tab'], ['+'], ['ctrl++'], ['F12'], ['5'], ['space'], ['x', 'KeyQ', 8]];
  assert.deepEqual(rows.map(row => keyDescription(...row)), [
    { key: 'Enter', code: 'Enter', modifiers: 0, windowsVirtualKeyCode: 13 },
    { key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 },
    { key: 'Tab', code: 'Tab', modifiers: 8, windowsVirtualKeyCode: 9 },
    { key: '+', code: '+', modifiers: 0, text: '+', unmodifiedText: '+' },
    { key: '+', code: '+', modifiers: 2 },
    { key: 'F12', code: 'F12', modifiers: 0, windowsVirtualKeyCode: 123 },
    { key: '5', code: 'Digit5', modifiers: 0, windowsVirtualKeyCode: 53, text: '5', unmodifiedText: '5' },
    { key: ' ', code: 'Space', modifiers: 0, windowsVirtualKeyCode: 32, text: ' ', unmodifiedText: ' ' },
    { key: 'x', code: 'KeyQ', modifiers: 8, windowsVirtualKeyCode: 88, text: 'x', unmodifiedText: 'x' },
  ]);
  assert.deepEqual([['hyper+a'], ['a', undefined, 16], [1]].map(row => code(() => keyDescription(...row))), ['INVALID_ARGUMENT', 'INVALID_ARGUMENT', 'INVALID_ARGUMENT']);
});

test('snapshotNodes drops ignored nodes, trims fields and stops at 400 nodes', () => {
  const node = i => ({ nodeId: String(i), role: { value: 'button' }, name: { value: i === 0 ? "n".repeat(3000) : "n" }, childIds: [], properties: [{ name: 'focusable', value: { value: true } }] });
  const nodes = snapshotNodes([{ nodeId: 'x', ignored: true }, ...Array.from({ length: 450 }, (_, i) => node(i))]);
  assert.equal(nodes.length, 400);
  assert.deepEqual([nodes[0].nodeId, nodes[0].role, nodes[0].name.length, nodes[0].properties], ['0', 'button', 2000, [{ name: 'focusable', value: 'true' }]]);
});

test('screenshotParams validates the clip and marks when page metrics are needed', () => {
  assert.deepEqual(screenshotParams({}), { params: { format: 'png', fromSurface: true, captureBeyondViewport: false }, needsMetrics: false });
  assert.deepEqual(screenshotParams({ format: 'jpeg', quality: 60, fullPage: true }),
    { params: { format: 'jpeg', fromSurface: true, captureBeyondViewport: true, quality: 60 }, needsMetrics: true });
  assert.deepEqual(screenshotParams({ clip: { x: 1, y: 2, width: 3, height: 4 } }).params.clip, { x: 1, y: 2, width: 3, height: 4, scale: 1 });
  assert.deepEqual([{ x: -1, y: 0, width: 1, height: 1 }, { x: 0, y: 0, width: 0, height: 1 }, { x: 0, y: 0, width: 1, height: 1, scale: 5 }]
    .map(clip => code(() => screenshotParams({ clip }))), ['INVALID_CLIP', 'INVALID_CLIP', 'INVALID_CLIP']);
});

test('target expressions embed the selector as a JSON literal and run the target check', () => {
  const check = '(()=>{})';
  const click = clickTargetExpression('a[title="x\'y"]', check);
  assert.ok(click.includes(JSON.stringify('a[title="x\'y"]')) && click.includes(`(${check})('click'`));
  assert.ok(typeTargetExpression(null, false, check).includes('const selector = null;'));
  assert.ok(typeTargetExpression('#q', true, check).includes('if (true)'));
  assert.ok(typeTargetExpression('#q', undefined, check).includes('if (false)'));
});

test('snapshotResult trims page facts and passes node counts to the summarizer', () => {
  const all = [{ nodeId: 'a' }, { nodeId: 'b', ignored: true }];
  assert.deepEqual(snapshotResult(3, { url: 'u'.repeat(9000), title: 't', readyState: 'complete' }, all, (nodes, total, visible) => ({ n: nodes.length, total, visible })),
    { tabId: 3, url: 'u'.repeat(8192), title: 't', readyState: 'complete', n: 1, total: 2, visible: 1 });
  assert.deepEqual(snapshotResult(3, undefined, [], () => ({})), { tabId: 3, url: undefined, title: undefined, readyState: undefined });
});
