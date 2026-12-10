/**
 * Original, dependency-free document automation helpers. This function is
 * serialized into a CDP isolated world; it must not capture module bindings.
 */
export async function domPageRuntime(request) {
  const key = '__bezbrowserDocumentAutomationV1';
  let state = globalThis[key];
  if (!state || state.document !== document || state.root !== document.documentElement) {
    const bytes = new Uint32Array(3);
    globalThis.crypto?.getRandomValues?.(bytes);
    state = { document, root: document.documentElement,
      id: `d${Date.now().toString(36)}${Array.from(bytes).map(n => n.toString(36)).join('')}`,
      sequence: 0, refs: new Map(), reverse: new WeakMap() };
    Object.defineProperty(globalThis, key, { configurable: true, value: state });
  }
  const args = request.args ?? {};
  const fail = (code, message, details = {}) => { throw Object.assign(new Error(message), { code, details }); };
  const normalize = value => String(value ?? '').replace(/\s+/gu, ' ').trim();
  const short = (value, limit = args.maxText ?? 240) => normalize(value).slice(0, limit);
  const matches = (value, expected, exact = false) => exact ? normalize(value) === normalize(expected)
    : normalize(value).toLocaleLowerCase().includes(normalize(expected).toLocaleLowerCase());
  const parent = node => node?.assignedSlot ?? node?.parentElement ?? (node?.getRootNode?.() instanceof ShadowRoot ? node.getRootNode().host : null);
  const contains = (container, node) => {
    if (container === document) return node?.ownerDocument === document;
    for (let item = node; item; item = parent(item)) if (item === container) return true;
    return false;
  };
  const descendants = root => {
    const result = []; const seen = new Set();
    const walk = node => {
      const children = node instanceof HTMLSlotElement ? node.assignedElements({ flatten: true }) : [];
      for (const child of children.length ? children : Array.from(node.children ?? [])) {
        if (seen.has(child)) continue;
        seen.add(child); result.push(child);
        if (result.length > 50000) fail('DOM_TOO_LARGE', 'The scope contains over 50,000 elements. Narrow the locator scope.');
        walk(child.shadowRoot ?? child);
        // Light DOM children still matter when a host does not slot all of them.
        if (child.shadowRoot) walk(child);
      }
    };
    walk(root); return result;
  };
  function content(element, max = 12000) {
    let value = '';
    const seen = new Set();
    const visit = node => {
      if (!node || seen.has(node) || value.length >= max) return;
      seen.add(node);
      if (node.nodeType === Node.TEXT_NODE) {
        const text=normalize(node.nodeValue);
        if (text) {if(value)value+=' ';value+=text.slice(0,Math.max(0,max-value.length));}
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return;
      if (node.nodeType === Node.ELEMENT_NODE && /^(script|style|template|noscript)$/i.test(node.localName)) return;
      if (node instanceof HTMLSlotElement) {
        const assigned = node.assignedNodes({ flatten: true });
        if (assigned.length) { for (const child of assigned) visit(child); return; }
      }
      for (const child of (node.shadowRoot ?? node).childNodes) visit(child);
    };
    visit(element); return normalize(value).slice(0, max);
  }
  function role(element) {
    const explicit = element.getAttribute('role')?.trim().split(/\s+/)[0];
    if (explicit) return explicit;
    const tag = element.localName;
    if (tag === 'a' || tag === 'area') return element.hasAttribute('href') ? 'link' : 'generic';
    if (tag === 'input') {
      const type = element.type;
      if (type === 'hidden') return 'none';
      if (['button','submit','reset','image'].includes(type)) return 'button';
      if (type === 'checkbox' || type === 'radio') return type;
      if (type === 'range') return 'slider';
      if (type === 'number') return 'spinbutton';
      if (type === 'search') return 'searchbox';
      if (type === 'file') return 'button';
      return 'textbox';
    }
    if (tag === 'select') return element.multiple || element.size > 1 ? 'listbox' : 'combobox';
    if (/^h[1-6]$/.test(tag)) return 'heading';
    const roles = { button:'button',textarea:'textbox',img:'img',nav:'navigation',main:'main',header:'banner',
      footer:'contentinfo',aside:'complementary',article:'article',section:'region',form:'form',ul:'list',ol:'list',
      li:'listitem',table:'table',thead:'rowgroup',tbody:'rowgroup',tfoot:'rowgroup',tr:'row',td:'cell',
      th:element.getAttribute('scope') === 'row' ? 'rowheader' : 'columnheader',dialog:'dialog',summary:'button',
      progress:'progressbar',meter:'meter',option:'option',optgroup:'group',fieldset:'group',p:'paragraph',
      blockquote:'blockquote',pre:'code',hr:'separator',output:'status',details:'group' };
    return roles[tag] ?? (element.isContentEditable ? 'textbox' : 'generic');
  }
  function label(element,max=12000) {
    if (element.labels?.length) return normalize(Array.from(element.labels).map(item => content(item,max)).join(' '));
    for (let item = parent(element); item; item = parent(item)) if (item.localName === 'label') return content(item,max);
    return '';
  }
  function name(element,max=12000) {
    const labelled = element.getAttribute('aria-labelledby');
    if (labelled) {
      const root = element.getRootNode();
      const value = labelled.trim().split(/\s+/).map(id => {
        const target = root.getElementById?.(id) ?? document.getElementById(id);
        return target ? content(target,max) : '';
      }).join(' ');
      if (normalize(value)) return normalize(value);
    }
    const aria = element.getAttribute('aria-label');
    if (aria !== null) return normalize(aria);
    const associated = label(element,max);
    if (associated) return associated;
    if (element.localName === 'img' || element.localName === 'area' || element.type === 'image') return element.getAttribute('alt') ?? '';
    if (element.localName === 'input' && ['button','submit','reset'].includes(element.type)) return element.value || (element.type === 'submit' ? 'Submit' : '');
    if (['button','link','heading','option','tab','menuitem','checkbox','radio','switch','treeitem','cell','columnheader','rowheader'].includes(role(element))) return content(element,max) || element.getAttribute('title') || '';
    return element.getAttribute('title') || '';
  }
  function visible(element) {
    if (!element?.isConnected || element.ownerDocument !== document) return false;
    for (let node = element; node; node = parent(node)) {
      const style = getComputedStyle(node);
      if (node.hidden || style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || style.contentVisibility === 'hidden') return false;
    }
    return Array.from(element.getClientRects()).some(rect => rect.width > 0 && rect.height > 0);
  }
  function enabled(element) {
    for (let node = element; node; node = parent(node)) if (node.hasAttribute('inert') || node.getAttribute('aria-disabled') === 'true' || node.matches(':disabled')) return false;
    return true;
  }
  function editable(element) {
    if (!enabled(element) || element.readOnly || element.getAttribute('aria-readonly') === 'true') return false;
    if (element.isContentEditable) return true;
    return element.localName === 'textarea' || element.localName === 'input' && !['hidden','checkbox','radio','button','submit','reset','image','file','range'].includes(element.type);
  }
  function nodeRef(element) {
    let ref = state.reverse.get(element);
    if (ref && state.refs.has(ref)) return ref;
    ref = `${state.id}:${++state.sequence}`;
    state.reverse.set(element, ref); state.refs.set(ref, typeof WeakRef === 'function' ? new WeakRef(element) : element);
    if (state.refs.size > 20000) state.refs.delete(state.refs.keys().next().value);
    return ref;
  }
  function getRef(ref) {
    if (typeof ref !== 'string' || !ref.startsWith(`${state.id}:`)) fail('STALE_REF', 'This element ref belongs to an earlier document. Take a new snapshot.');
    const stored = state.refs.get(ref); const node = stored?.deref ? stored.deref() : stored;
    if (!node?.isConnected || node.ownerDocument !== document) fail('STALE_REF', 'The referenced element was removed. Take a new snapshot.');
    return node;
  }
  function queryCss(root, selector) {
    const found = []; const seen = new Set();
    const add = node => { if (!seen.has(node)) { seen.add(node); found.push(node); } };
    try {
      for (const node of root.querySelectorAll(selector)) add(node);
      for (const host of descendants(root)) if (host.shadowRoot) for (const node of host.shadowRoot.querySelectorAll(selector)) add(node);
    } catch (error) {
      if (error.code) throw error;
      fail('INVALID_SELECTOR', `Invalid CSS selector: ${error.message}`);
    }
    return found;
  }
  function query(raw, root = document, depth = 0) {
    if (depth > 20) fail('INVALID_LOCATOR', 'Locator nesting is limited to 20 levels.');
    const locator = typeof raw === 'string' ? { css: raw } : raw;
    if (!locator || typeof locator !== 'object' || Array.isArray(locator)) fail('INVALID_LOCATOR', 'A locator must be a CSS string or object.');
    const hasBase = ['ref','css','role','name','text','label','placeholder','testId'].some(field => locator[field] !== undefined);
    if (!hasBase && !locator.chain?.length && !locator.or?.length && !locator.and?.length) fail('INVALID_LOCATOR', 'Supply a CSS, role, text, label, placeholder, testId, ref or chained locator.');
    let nodes;
    if (locator.ref !== undefined) {
      const node = getRef(locator.ref); nodes = contains(root, node) ? [node] : [];
    } else if (locator.css !== undefined) nodes = queryCss(root, locator.css);
    else nodes = hasBase ? descendants(root) : [root];
    if (hasBase) nodes = nodes.filter(node => {
      if (node.nodeType !== Node.ELEMENT_NODE) return false;
      if (locator.css !== undefined && locator.ref !== undefined && !node.matches(locator.css)) return false;
      if (locator.role !== undefined && role(node) !== locator.role) return false;
      if (locator.name !== undefined && !matches(name(node), locator.name, locator.exact)) return false;
      if (locator.label !== undefined && !matches(label(node) || name(node), locator.label, locator.exact)) return false;
      if (locator.placeholder !== undefined && !matches(node.getAttribute('placeholder'), locator.placeholder, locator.exact)) return false;
      if (locator.testId !== undefined && node.getAttribute('data-testid') !== locator.testId && node.getAttribute('data-test-id') !== locator.testId) return false;
      if (locator.text !== undefined) {
        if (!matches(content(node), locator.text, locator.exact)) return false;
        if (!locator.role && !locator.css && !locator.name && !locator.ref && descendants(node).some(child => matches(content(child), locator.text, locator.exact))) return false;
      }
      return true;
    });
    if (locator.chain !== undefined) {
      if (!Array.isArray(locator.chain) || locator.chain.length > 16) fail('INVALID_LOCATOR', 'chain must contain at most 16 locators.');
      for (const step of locator.chain) nodes = [...new Set(nodes.flatMap(node => query(step, node, depth + 1)))];
    }
    if (locator.and?.length) {
      if (!hasBase && !locator.chain?.length) nodes = query(locator.and[0], root, depth + 1);
      for (const step of locator.and) { const other = new Set(query(step, root, depth + 1)); nodes = nodes.filter(node => other.has(node)); }
    }
    if (locator.or?.length) {
      if (!hasBase && !locator.chain?.length && !locator.and?.length) nodes = [];
      nodes = [...new Set([...nodes, ...locator.or.flatMap(step => query(step, root, depth + 1))])];
    }
    if (locator.filter) {
      const filter = locator.filter;
      nodes = nodes.filter(node => (filter.text === undefined || matches(content(node), filter.text, locator.exact))
        && (filter.visible === undefined || visible(node) === filter.visible)
        && (filter.enabled === undefined || enabled(node) === filter.enabled)
        && (filter.has === undefined || query(filter.has, node, depth + 1).length > 0)
        && (filter.hasNot === undefined || query(filter.hasNot, node, depth + 1).length === 0));
    }
    if (locator.nth !== undefined) {
      if (!Number.isInteger(locator.nth)) fail('INVALID_LOCATOR', 'nth must be an integer.');
      const node = nodes.at(locator.nth); nodes = node ? [node] : [];
    }
    return nodes;
  }
  function checked(element) {
    if (element instanceof HTMLInputElement && ['checkbox','radio'].includes(element.type)) return element.indeterminate ? 'mixed' : element.checked;
    const value = element.getAttribute('aria-checked');
    return value === 'true' ? true : value === 'false' ? false : value === 'mixed' ? 'mixed' : null;
  }
  function info(element, maxText = args.maxText ?? 240) {
    const box = element.getBoundingClientRect();
    const fullName=normalize(name(element,maxText+1)),fullText=content(element,maxText+1);
    const result = { ref: nodeRef(element), tag: element.localName, role: role(element), name: fullName.slice(0,maxText),nameTruncated:fullName.length>maxText,
      text: fullText.slice(0,maxText),textTruncated:fullText.length>maxText, visible: visible(element), enabled: enabled(element), editable: editable(element),
      box: { x: box.x, y: box.y, width: box.width, height: box.height } };
    const status = checked(element); if (status !== null) result.checked = status;
    for (const attr of ['href','placeholder','aria-expanded','aria-selected','aria-level']) {
      const value = element.getAttribute(attr); if (value !== null) result[attr] = value.slice(0, 2048);
    }
    if ('value' in element && element.type !== 'password' && element.type !== 'file') {
      const value=String(element.value??'');result.value=value.slice(0,maxText);result.valueTruncated=value.length>maxText;
    }
    if (element.type === 'password') result.valueRedacted = true;
    return result;
  }
  function one(locator) {
    const nodes = query(locator);
    if (!nodes.length) fail('NO_MATCH', 'No element matched this locator.', { retryable: true });
    if (nodes.length !== 1) fail('STRICT_MODE_VIOLATION', `The locator matched ${nodes.length} elements. Add a scope/filter or nth.`, {
      count: nodes.length, matches: nodes.slice(0, 5).map(node => ({ tag: node.localName, role: role(node), name: short(name(node), 120) })),
    });
    return nodes[0];
  }
  function hitAt(element, x, y) {
    let hit = document.elementFromPoint(x, y); const seen = new Set();
    while (hit?.shadowRoot && !seen.has(hit)) {
      seen.add(hit); const next = hit.shadowRoot.elementFromPoint?.(x, y);
      if (!next || next === hit) break; hit = next;
    }
    return contains(element, hit) || contains(hit, element) && hit === element.getRootNode()?.host;
  }
  function actionable(element, requirements = {}) {
    if (!visible(element)) fail('NOT_VISIBLE', 'The element is not visible.', { retryable: true });
    if (requirements.enabled && !enabled(element)) fail('NOT_ENABLED', 'The element is disabled or inert.', { retryable: true });
    if (requirements.editable && !editable(element)) fail('NOT_EDITABLE', 'The element is not editable.', { retryable: true });
  }
  function choosePoint(element) {
    for (const rect of element.getClientRects()) {
      const left = Math.max(0, rect.left), right = Math.min(innerWidth, rect.right);
      const top = Math.max(0, rect.top), bottom = Math.min(innerHeight, rect.bottom);
      if (right <= left || bottom <= top) continue;
      const cx = (left + right) / 2, cy = (top + bottom) / 2;
      const candidates = [[cx,cy],[left+(right-left)*.2,cy],[right-(right-left)*.2,cy],[cx,top+(bottom-top)*.2],[cx,bottom-(bottom-top)*.2]];
      for (const [x,y] of candidates) if (hitAt(element,x,y)) return { x,y };
    }
    fail('OBSCURED', 'The element has no visible point receiving pointer events (it may be covered).', { retryable: true });
  }
  async function frameTick() {
    await new Promise(resolve => {
      let done = false; const finish = () => { if (!done) { done = true; resolve(); } };
      requestAnimationFrame(finish); setTimeout(finish, 50);
    });
  }
  try {
    if (args.documentId && args.documentId !== state.id) fail('STALE_REF', 'The document changed. Take a new snapshot.');
    let value;
    switch (request.operation) {
      case 'document': value = { documentId: state.id, url: location.href, title: document.title, readyState: document.readyState,
        viewport: { width: innerWidth, height: innerHeight }, timeOrigin: performance.timeOrigin }; break;
      case 'element': value = one(args.locator); break;
      case 'read': {
        const nodes = query(args.locator);
        if (args.count) { value = { count: nodes.length }; break; }
        if (!args.all) one(args.locator);
        const limit = Math.max(1, Math.min(1000, args.limit ?? 100));
        const result=[],byteLimit=4*1024*1024,encoder=new TextEncoder();
        let bytes=1024,budgetReached=false;
        for (const node of nodes.slice(0,limit)) {
          let record;
          if (args.attribute !== undefined) {
            if (node.type === 'password' && args.attribute.toLowerCase() === 'value') record={ref:nodeRef(node),attribute:args.attribute,value:null,valueRedacted:true};
            else {
              const value=node.getAttribute(args.attribute),limit=args.maxText??240;
              record={ref:nodeRef(node),attribute:args.attribute,value:value===null?null:value.slice(0,limit),valueTruncated:value!==null&&value.length>limit};
            }
          } else record=info(node);
          const size=encoder.encode(JSON.stringify(record)).byteLength+1;
          if (bytes+size>byteLimit) {budgetReached=true;break;}
          result.push(record);bytes+=size;
        }
        value = { documentId: state.id, url:location.href, baseUrl:document.baseURI, count: nodes.length, nodes: result, truncated: nodes.length > result.length,
          ...(nodes.length>result.length?{truncationReason:budgetReached?'response_budget':'limit'}:{}),byteLimit }; break;
      }
      case 'wait': {
        const nodes = query(args.locator);
        if (nodes.length > 1 && !['attached','detached','hidden'].includes(args.state)) one(args.locator);
        const first = nodes[0];
        const reached = args.state === 'attached' ? nodes.length > 0 : args.state === 'detached' ? nodes.length === 0
          : args.state === 'hidden' ? nodes.every(node => !visible(node)) : args.state === 'enabled' ? Boolean(first && visible(first) && enabled(first))
          : args.state === 'editable' ? Boolean(first && visible(first) && editable(first)) : Boolean(first && visible(first));
        value = { reached, count: nodes.length, documentId: state.id, ...(first ? { ref: nodeRef(first) } : {}) }; break;
      }
      case 'snapshot': {
        const scope = args.locator ? one(args.locator) : document.documentElement;
        const rows = []; let totalNodes = 0;
        const maxNodes = Math.max(1, Math.min(10000, args.maxNodes ?? 3000));
        const selected = new Set();
        const all = scope ? [scope, ...descendants(scope)] : [];
        for (const node of all) {
          if (/^(script|style|template|noscript|head|meta|link)$/i.test(node.localName)) continue;
          const r = role(node), isVisible = visible(node);
          let hiddenAria = false;
          for (let p = node; p; p = parent(p)) if (p.getAttribute('aria-hidden') === 'true') { hiddenAria = true; break; }
          if (!args.includeHidden && (!isVisible || hiddenAria)) continue;
          const interactive = ['button','link','textbox','searchbox','combobox','listbox','checkbox','radio','switch','slider','spinbutton','tab','menuitem','treeitem'].includes(r) || node.tabIndex >= 0 || node.isContentEditable;
          if (args.interactiveOnly && !interactive) continue;
          const ownText = Array.from(node.childNodes).some(child => child.nodeType === Node.TEXT_NODE && normalize(child.nodeValue));
          if (!interactive && r === 'generic' && !ownText && !['iframe','frame'].includes(node.localName)) continue;
          totalNodes++;
          if (rows.length >= maxNodes) continue;
          const record = info(node); record.interactive = interactive;
          let depth = 0, parentNode;
          for (let p = parent(node); p && contains(scope, p); p = parent(p)) { depth++; if (!parentNode && selected.has(p)) parentNode = p; }
          record.depth = depth; if (parentNode) record.parentRef = nodeRef(parentNode);
          rows.push(record); selected.add(node);
        }
        value = { documentId: state.id, url: location.href, title: document.title, readyState: document.readyState,
          nodes: rows, totalNodes, truncated: totalNodes > rows.length }; break;
      }
      case 'prepare': {
        const element = one(args.locator);
        actionable(element, args.requirements);
        element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
        await frameTick();
        const before = element.getBoundingClientRect(); await frameTick();
        const after = element.getBoundingClientRect();
        if (!element.isConnected) fail('NO_MATCH', 'The element detached while preparing input.', { retryable: true });
        if (['x','y','width','height'].some(field => Math.abs(before[field] - after[field]) > 1)) fail('NOT_STABLE', 'The element is moving.', { retryable: true });
        actionable(element, args.requirements);
        value = { ...info(element), documentId: state.id, point: args.requirements?.pointer === false ? null : choosePoint(element) }; break;
      }
      case 'verify': {
        const element = getRef(args.ref); actionable(element, args.requirements);
        if (args.box) {
          const box = element.getBoundingClientRect();
          if (['x','y','width','height'].some(field => Math.abs(box[field] - args.box[field]) > 1)) fail('TARGET_CHANGED', 'The prepared element moved before input. No action was replayed.');
        }
        if (args.point && !hitAt(element, args.point.x, args.point.y)) fail('TARGET_CHANGED', 'The prepared element became covered before input.');
        value = { ref: args.ref, checked: checked(element), documentId: state.id }; break;
      }
      case 'focus': {
        const element = getRef(args.ref); actionable(element, args.requirements);
        element.focus({ preventScroll: true });
        if (!element.matches(':focus') && !element.contains(document.activeElement)) fail('FOCUS_FAILED', 'The element did not take focus.');
        if (args.selectAll) {
          if (typeof element.select === 'function') element.select();
          else { const range = document.createRange(); range.selectNodeContents(element); const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range); }
        }
        value = { focused: true, documentId: state.id }; break;
      }
      case 'focused': {
        const element = getRef(args.ref);
        value = { focused: element.matches(':focus') || element.isContentEditable && contains(element, document.activeElement), documentId: state.id }; break;
      }
      case 'checked': value = { checked: checked(getRef(args.ref)), documentId: state.id }; break;
      case 'select': {
        const element = getRef(args.ref);
        actionable(element, { enabled: true });
        if (!(element instanceof HTMLSelectElement)) fail('INVALID_ELEMENT', 'select requires a native <select>.');
        const wanted = args.values;
        if (!Array.isArray(wanted) || !wanted.length) fail('INVALID_ARGUMENT', 'values must contain one or more options.');
        if (!element.multiple && wanted.length > 1) fail('INVALID_ARGUMENT', 'This select does not accept multiple options.');
        const chosen = wanted.map(item => {
          const selection = typeof item === 'string' ? { value: item } : item;
          const options = Array.from(element.options).filter((option,index) => (selection.value === undefined || option.value === selection.value)
            && (selection.label === undefined || normalize(option.label) === normalize(selection.label)) && (selection.index === undefined || index === selection.index));
          if (options.length !== 1) fail('OPTION_NOT_FOUND', 'Each selection must identify exactly one option.', { count: options.length });
          if (options[0].disabled || options[0].parentElement?.disabled) fail('NOT_ENABLED', 'The selected option is disabled.');
          return options[0];
        });
        for (const option of element.options) option.selected = chosen.includes(option);
        element.dispatchEvent(new Event('input',{ bubbles:true, composed:true }));
        element.dispatchEvent(new Event('change',{ bubbles:true }));
        value = { selected: Array.from(element.selectedOptions).map(option => ({ value:option.value,label:option.label,index:option.index })), documentId:state.id }; break;
      }
      default: fail('UNKNOWN_OPERATION', `Unknown document helper operation: ${request.operation}`);
    }
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error: { code: error.code ?? 'DOM_ERROR', message: error.message ?? String(error), details: error.details ?? {} } };
  }
}

export function domPageExpression(operation, args = {}, { element = false } = {}) {
  const expression = `(${domPageRuntime.toString()})(${JSON.stringify({ operation, args })})`;
  return element ? `(async()=>{const r=await ${expression};if(!r.ok)throw new Error(r.error.code+': '+r.error.message);return r.value;})()` : expression;
}
