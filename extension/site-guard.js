import {ExecutorError} from './common.js';
import {repeatable,suggestionsSettled} from './foreign-frames.js';

// A guarded value may be typed only on the sites it belongs to. The field is held
// as an object of its document: the host is read from that document and the value
// is handed to that same field in one call. A tab that navigates at any moment
// destroys the object, so the value cannot reach the next page. The host is
// compared here, not in the page, whose own functions a hostile site can replace.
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

// The mark only lets a later submit find the field again; the value never goes by it.
export const GUARDED_FIELD = '[data-bezbrowser-guard]';
export const findFieldExpression = selector => `(() => {
  const field = document.querySelector(${JSON.stringify(selector)});
  for (const el of document.querySelectorAll('${GUARDED_FIELD}')) el.removeAttribute('data-bezbrowser-guard');
  field?.setAttribute('data-bezbrowser-guard', '');
  return field;
})()`;

export function assertSite(host, sites) {
  if (siteExpected(host, sites)) return;
  throw new ExecutorError('SITE_MISMATCH', `This tab shows ${typeof host === 'string' && host ? host : 'no site'}, but the value belongs to ${sites.join(', ')}. Nothing was typed. Open the right site first.`, { dispatched: false });
}

// Both run in the page with the field as this.
export function fieldHost() { return this.ownerDocument?.defaultView?.location.hostname ?? ''; }
export function writeField(text, clear) {
  const doc = this.ownerDocument;
  const page = doc.defaultView;
  if (!page || !this.isConnected) return 'The field is no longer on the page';
  if (this.matches(':disabled')) return 'Element is disabled';
  if (this.readOnly) return 'Element is not editable';
  this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  this.focus();
  const input = this instanceof page.HTMLInputElement || this instanceof page.HTMLTextAreaElement;
  if (!input && !this.isContentEditable) return 'Element is not editable';
  const before = input ? this.value : '';
  if (clear && input) this.select();
  else if (clear) page.getSelection().selectAllChildren(this);
  doc.execCommand('insertText', false, text);
  if (!input) return this.textContent.includes(text) ? '' : 'The page did not accept the text';
  if (this.value.includes(text)) return '';
  // Without focus the editing command does nothing: set the value as frameworks expect it.
  const proto = this instanceof page.HTMLTextAreaElement ? page.HTMLTextAreaElement.prototype : page.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(this, (clear ? '' : before) + text);
  this.dispatchEvent(new page.InputEvent('input', { bubbles: true, inputType: 'insertText' }));
  this.dispatchEvent(new page.Event('change', { bubbles: true }));
  return this.value.includes(text) ? '' : 'The page did not accept the text';
}

/** The value of a CDP Runtime answer, or an error that never repeats what the page said. */
export function pageAnswer(response) {
  if (!response?.result || response.exceptionDetails)
    throw new ExecutorError('EVALUATION_FAILED', 'The page failed while the field was checked or filled.');
  return response.result;
}

// Types text into the field that the expression find returns, on one of sites only.
// The answer does not tell the length: the text may be a password the caller must not know.
// With clear the same text may be written twice, so a password manager that cuts the debugger off does no harm.
export async function writeGuarded(step, options) {
  const written = await (options.clear === false ? writeOnce(step, options) : repeatable(() => writeOnce(step, options)));
  await suggestionsSettled(step);
  return written;
}
async function writeOnce(step, { find, sites, text, clear = true }) {
  const runtime = async (method, params) => pageAnswer(await step('cdp', { method: `Runtime.${method}`, params }));
  const { objectId } = await runtime('evaluate', { expression: find });
  if (!objectId) throw new ExecutorError('EVALUATION_FAILED', 'Selector did not match an element', { dispatched: false });
  const onField = (fn, values = []) => runtime('callFunctionOn', { objectId, functionDeclaration: fn.toString(),
    arguments: values.map(value => ({ value })), returnByValue: true, userGesture: true });
  assertSite((await onField(fieldHost)).value, sites);
  const refusal = (await onField(writeField, [text, clear])).value;
  if (refusal !== '') throw new ExecutorError('FIELD_NOT_WRITABLE', typeof refusal === 'string' ? refusal : 'The page did not accept the text');
  return { typed: true };
}
