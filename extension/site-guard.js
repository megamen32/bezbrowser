import {ExecutorError} from './common.js';

// A guarded value may be typed only on the sites it belongs to. The page marks
// the field with an unguessable tag and reports its host from the same document.
// The value is then typed by that tag, so a tab that navigated in between has no
// such field. The host is compared here, not in the page, whose own functions a
// hostile site can replace.
export function siteExpected(host, sites) {
  const plain = value => typeof value === 'string' ? value.toLowerCase().replace(/\.$/, '') : '';
  const current = plain(host);
  return current !== '' && sites.map(plain).some(site => site !== '' && (current === site || current.endsWith(`.${site}`)));
}

export function checkedSites(sites) {
  if (sites === undefined) return null;
  if (!Array.isArray(sites) || !sites.length || sites.some(site => typeof site !== 'string' || !site.trim()))
    throw new ExecutorError('INVALID_ARGUMENT', 'expectedHosts must list at least one host name.', { dispatched: false });
  return sites;
}

export function siteGuardPlan(args) {
  const sites = checkedSites(args.expectedHosts);
  if (!sites) return null;
  if (typeof args.selector !== 'string' || !args.selector.trim())
    throw new ExecutorError('SELECTOR_REQUIRED', 'Name the field with selector: with expectedHosts the text is typed into one exact field.', { dispatched: false });
  if (args.confirmationSelector !== undefined)
    throw new ExecutorError('INVALID_ARGUMENT', 'confirmationSelector cannot be used with expectedHosts: it would send the text to the next page.', { dispatched: false });
  return { sites, selector: args.selector };
}

export const siteGuardExpression = (selector, tag) => `(() => {
  const field = document.querySelector(${JSON.stringify(selector)});
  if (!field) throw new Error('Selector did not match an element');
  field.setAttribute('data-bezbrowser-guard', ${JSON.stringify(tag)});
  return location.hostname;
})()`;

export function assertSite(host, sites) {
  if (siteExpected(host, sites)) return;
  throw new ExecutorError('SITE_MISMATCH', `This tab shows ${typeof host === 'string' && host ? host : 'no site'}, but the value belongs to ${sites.join(', ')}. Nothing was typed. Open the right site first.`, { dispatched: false });
}

// Returns the arguments to type with: unchanged without expectedHosts.
export async function guardSite(step, args, tag) {
  const plan = siteGuardPlan(args);
  if (!plan) return args;
  const response = await step('evaluate', { expression: siteGuardExpression(plan.selector, tag), awaitPromise: false });
  assertSite(response?.result?.value, plan.sites);
  const { expectedHosts: _sites, ...rest } = args;
  return { ...rest, selector: `[data-bezbrowser-guard="${tag}"]` };
}
