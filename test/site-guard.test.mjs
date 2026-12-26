import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { siteExpected, siteGuardPlan, findFieldExpression, pageAnswer } from '../extension/site-guard.js';
import { typePlan } from '../extension/tab-tools.js';

test('a site matches itself and its subdomains only', () => {
  for (const [host, sites, want] of [
    ['router.example', ['router.example'], true],
    ['admin.Router.example', ['router.example'], true],
    ['router.example', ['ROUTER.example.'], true],
    ['evilrouter.example', ['router.example'], false],
    ['router.example.evil', ['router.example'], false],
    ['example', ['router.example'], false],
    ['b.example', ['a.example', 'b.example'], true],
    ['127.0.0.1', ['127.0.0.1'], true],
    ['', ['router.example'], false],
    [undefined, ['router.example'], false],
    ['router.example', [''], false],
    ['router.example', [], false],
  ]) assert.equal(siteExpected(host, sites), want, `${host} for ${sites}`);
});

test('a guarded call needs sites, a field, and no confirmation that repeats the text', () => {
  const sites = ['router.example'];
  assert.equal(siteGuardPlan({ selector: '#p' }), null);
  assert.deepEqual(siteGuardPlan({ expectedHosts: sites, selector: '#p' }), { sites, selector: '#p' });
  for (const args of [{ expectedHosts: [], selector: '#p' }, { expectedHosts: 'router.example', selector: '#p' }, { expectedHosts: [1], selector: '#p' }])
    assert.throws(() => siteGuardPlan(args), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => siteGuardPlan({ expectedHosts: sites }), { code: 'SELECTOR_REQUIRED' });
  assert.throws(() => siteGuardPlan({ expectedHosts: sites, selector: '#p', confirmationSelector: '.m' }), { code: 'INVALID_ARGUMENT' });
});

test('the found field alone is marked and returned, or nothing is', () => {
  const element = (...marks) => { const own = new Set(marks); return { own, setAttribute: name => own.add(name), removeAttribute: name => own.delete(name) }; };
  const field = element(); const old = element('data-bezbrowser-guard');
  const context = { document: { querySelector: selector => selector === '#p' ? field : null, querySelectorAll: () => [old] } };
  assert.equal(vm.runInNewContext(findFieldExpression('#p'), context), field);
  assert.deepEqual([[...field.own], [...old.own]], [['data-bezbrowser-guard'], []]);
  assert.equal(vm.runInNewContext(findFieldExpression('#none'), context), null);
});

test('an error of the page is reported without its words', () => {
  assert.deepEqual(pageAnswer({ result: { value: 1 } }), { value: 1 });
  for (const answer of [undefined, {}, { result: {}, exceptionDetails: { text: 'synthetic-guarded' } }])
    assert.throws(() => pageAnswer(answer), error => error.code === 'EVALUATION_FAILED' && !error.message.includes('synthetic'));
});

test('typing is planned as a plain insert or a submission', () => {
  for (const [args, want] of [
    [{ tabId: 1, text: 'a' }, { run: 'type', args: { text: 'a' } }],
    [{ text: 'a', selector: '#p', clear: false, submit: false }, { run: 'type', args: { text: 'a', selector: '#p', clear: false } }],
    [{ text: 'a', selector: '#p', submit: true, requestId: 'r' }, { run: 'submit', args: { text: 'a', selector: '#p' } }],
    [{ text: 'a', submit: true, confirmationSelector: '.m' }, { run: 'submit', args: { text: 'a', confirmationSelector: '.m' } }],
  ]) assert.deepEqual(typePlan(args), want);
});
