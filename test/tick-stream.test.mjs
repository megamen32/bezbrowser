import test from 'node:test';
import assert from 'node:assert/strict';
import { tickProblems } from './page-scripts-chrome-fixture.mjs';

const tick = n => ({ name: 'tick', data: { n } });
const dropped = count => ({ name: 'bezbrowser.dropped', data: { count } });

test('tickProblems accepts ordered ticks and gaps covered by dropped counts, and reports the rest', () => {
  const cases = [
    { events: [], problems: [] },
    { events: [tick(0), tick(1), tick(2)], problems: [] },
    { events: [tick(0), tick(3)], problems: ['numbers 1..2 missing without a dropped count'] },
    { events: [tick(0), dropped(2), tick(3)], problems: [] },
    { events: [tick(0), dropped(1), tick(3)], problems: ['numbers 1..2 missing without a dropped count'] },
    { events: [tick(0), tick(1), tick(0)], problems: ['number 0 after 1 (restart)'] },
    { events: [{ name: 'other', data: { n: 9 } }, tick(0), tick(1)], problems: [] },
  ];
  for (const { events, problems } of cases) assert.deepEqual(tickProblems(events), problems, JSON.stringify(events));
});
