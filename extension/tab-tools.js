import {definitions} from './browser-tools.mjs';
import {DOM_TOOL_OPERATIONS} from './dom-tools.mjs';
import {FEATURE_TOOL_OPERATIONS} from './feature-tools.mjs';
import {contentOperation} from './content-tools.mjs';
import {ExecutorError} from './common.js';
import {GUARDED_FIELD,findFieldExpression,siteGuardPlan,writeGuarded} from './site-guard.js';

export const tabTools = new Map();
export function registerTabTool(schema, execute, operation) {
  if (tabTools.has(schema.name)) throw new Error(`Duplicate tool ${schema.name}`);
  tabTools.set(schema.name,{schema,execute,operation});
}

export const focusExpression = selector => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) throw new Error('Selector did not match an element');
  el.scrollIntoView({block:'center',inline:'center',behavior:'instant'}); el.focus();
  return true;
})()`;
const evaluated = response => response?.result?.value;
export function submissionConfirmationPlan(selector, text, before, timeoutMs = 3000) {
  if (!selector) return null;
  if (!Number.isSafeInteger(before) || before < 0)
    throw new ExecutorError('CONFIRMATION_BASELINE_UNAVAILABLE', 'Cannot establish the page confirmation baseline; submission was not attempted.', { dispatched: false });
  return `new Promise(resolve => { const end=Date.now()+${timeoutMs}; const check=()=>{ const items=[...document.querySelectorAll(${JSON.stringify(selector)})]; if(items.length>${before} && items.slice(${before}).some(el=>el.textContent.includes(${JSON.stringify(text)}))) return resolve(true); if(Date.now()>=end)return resolve(false); setTimeout(check,50); }; check(); })`;
}
// A CDP Enter without text does not implicitly submit Chrome forms.
const submitLocateExpression = fieldSelector => `(() => {
  for (const el of document.querySelectorAll('[data-bezbrowser-submit]')) el.removeAttribute('data-bezbrowser-submit');
  const field = ${fieldSelector === null ? 'document.activeElement' : `document.querySelector(${JSON.stringify(fieldSelector)})`};
  const form = field?.form ?? field?.closest?.('form');
  if (!form) return 'key';
  const button = [...form.querySelectorAll('button:not([type]), button[type=submit], input[type=submit], input[type=image]')]
    .find(el => !el.disabled && el.getClientRects().length > 0);
  // Leave the field first, as a click does: a press gives a background page the focus, and a field that still
  // is the active one would get it and open a password manager's suggestions.
  if (button) { button.setAttribute('data-bezbrowser-submit', ''); field.blur(); return 'click'; }
  form.requestSubmit();
  return 'form';
})()`;
export async function submit(step, fieldSelector = null) {
  const how = evaluated(await step('evaluate', { expression: submitLocateExpression(fieldSelector), awaitPromise: false }));
  if (how === 'click') await step('click', { selector: '[data-bezbrowser-submit]' });
  else if (how === 'key') {
    if (fieldSelector !== null) await step('evaluate', { expression: focusExpression(fieldSelector), awaitPromise: false });
    await step('key', { key: 'Enter' });
  }
  return how;
}
export async function typeAndSubmit(step,args,type=fields=>step('type',fields)) {
  const count = args.confirmationSelector ? `document.querySelectorAll(${JSON.stringify(args.confirmationSelector)}).length` : null;
  const before = count ? evaluated(await step('evaluate', { expression: count, awaitPromise: false })) : null;
  const expression = submissionConfirmationPlan(args.confirmationSelector, args.text, before);
  const typed = await type({ text: args.text, ...(args.selector !== undefined ? { selector: args.selector } : {}), ...(args.clear ? { clear: true } : {}) });
  const submitMethod = await submit(step, args.selector ?? null);
  const submitted = expression ? evaluated(await step('evaluate', { expression, awaitPromise: true })) === true : false;
  return { ...typed, submitAttempted: true, submitted, submitMethod };
}
export function typePlan({ text, selector, clear, submit: submits, confirmationSelector }) {
  const field = { text, ...(selector !== undefined ? { selector } : {}), ...(clear !== undefined ? { clear } : {}) };
  return submits ? { run: 'submit', args: { ...field, ...(confirmationSelector !== undefined ? { confirmationSelector } : {}) } }
    : { run: 'type', args: field };
}
// With expectedHosts the text goes only into the checked field on one of those sites.
const typeRuns = { submit: typeAndSubmit, type: (_step, args, type) => type(args) };
export async function typeText(step, args) {
  const guard = siteGuardPlan(args);
  const plan = typePlan(guard ? { ...args, selector: GUARDED_FIELD } : args);
  const type = guard ? ({ text, clear }) => writeGuarded(step, { find: findFieldExpression(guard.selector), sites: guard.sites, text, clear })
    : fields => step('type', fields);
  return typeRuns[plan.run](step, plan.args, type);
}

export function attentionExpression(name,args){
  if(name==='browser_selection')return `(() => {
    const el = document.activeElement;
    const isInput = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
    if (isInput && el.type === 'password') return { text: '', source: 'none', truncated: false };
    const input = isInput && typeof el.selectionStart === 'number' && typeof el.selectionEnd === 'number';
    const text = input ? el.value.slice(el.selectionStart, el.selectionEnd) : (getSelection()?.toString() ?? '');
    return { text: text.slice(0, 16384), source: text ? (input ? 'input' : 'document') : 'none', truncated: text.length > 16384 };
  })()`;
  if (typeof args.selector !== 'string' || !args.selector.trim()) throw new ExecutorError('INVALID_SELECTOR', 'Supply a CSS selector.');
  const duration = args.durationMs ?? 3000;
  if (name === 'browser_highlight' && (!Number.isInteger(duration) || duration < 100 || duration > 10000))
    throw new ExecutorError('INVALID_DURATION', 'durationMs must be an integer between 100 and 10000.');
  const action = name === 'browser_scroll'
    ? "el.scrollIntoView({block:'center',inline:'center',behavior:'instant'});"
    : `el.animate([{outline:'3px solid #a855f7',outlineOffset:'3px'},{outline:'3px solid #a855f7',outlineOffset:'3px'}], {duration:${duration},fill:'none'});`;
  return `(() => {
    const el = document.querySelector(${JSON.stringify(args.selector)});
    if (!el) throw new Error('Selector did not match an element');
    if (!el.getClientRects().length) throw new Error('Element has no rendered box');
    ${action}
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height,
      inViewport: r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight };
  })()`;
}

const operations={...DOM_TOOL_OPERATIONS,...FEATURE_TOOL_OPERATIONS,browser_navigation:'navigation.go',
  browser_snapshot:'snapshot',browser_screenshot:'screenshot',browser_navigate:'navigate',browser_evaluate:'evaluate',
  browser_click:'click',browser_type:'type',browser_key:'key',browser_cdp:'cdp'};
for(const {taskSupport,...schema} of definitions){
  const {name,inputSchema}=schema;
  if(['browser_highlight','browser_scroll','browser_selection'].includes(name)){
    registerTabTool(schema,async(step,args)=>evaluated(await step('evaluate',{expression:attentionExpression(name,args),awaitPromise:false})));
    continue;
  }
  if(!inputSchema.required?.includes('tabId') || !(operations[name] || contentOperation(name))) continue;
  registerTabTool(schema,async(step,args)=>{
    if(name==='browser_type' && args.submit){
      if(typeof args.requestId!=='string'||!args.requestId.trim())throw new ExecutorError('REQUEST_ID_REQUIRED','Supply a stable requestId for submit.',{dispatched:false});
      return typeText(step,args);
    }
    if(name==='browser_type' && args.expectedHosts!==undefined)return typeText(step,args);
    if(name==='browser_key' && args.selector!==undefined)await step('evaluate',{expression:focusExpression(args.selector),awaitPromise:false});
    const result=await step(operations[name]??contentOperation(name,args),args);
    if(name!=='browser_screenshot'||result.image)return result;
    return {image:{data:result.data??result,mimeType:`image/${args.format??'png'}`}};
  },operations[name]);
}
