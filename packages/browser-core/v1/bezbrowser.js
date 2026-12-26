globalThis.BezBrowserWebMCP=(function pageRuntime(specs, actions = actionCore(), embedded = embeddedRuntime, paint = paintCursor, project = cursorPoint) {
    function fail(message) {
        throw new Error(message);
    }
    const clean = (s, n = 500) => String(s ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, n);
    function selectorFor(el) {
        const d = el.ownerDocument, escape = d.defaultView?.CSS.escape ?? CSS.escape;
        if (el.id && d.querySelectorAll('#' + escape(el.id)).length === 1)
            return '#' + escape(el.id);
        const parts = [];
        for (let n = el; n && n.nodeType === 1 && parts.length < 40; n = n.parentElement) {
            const tag = n.localName;
            let i = 1;
            for (let p = n.previousElementSibling; p; p = p.previousElementSibling)
                if (p.localName === tag)
                    i++;
            parts.unshift(escape(tag) + ':nth-of-type(' + i + ')');
            if (n === d.documentElement)
                break;
        }
        return parts.join(' > ');
    }
    function visible(el) {
        const r = el.getBoundingClientRect(), style = el.ownerDocument.defaultView?.getComputedStyle(el);
        return r.width > 0 && r.height > 0 && style?.visibility !== 'hidden' && style?.display !== 'none';
    }
    function element(d, args) {
        const el = typeof args.selector === 'string'
            ? d.querySelector(args.selector)
            : typeof args.x === 'number' && typeof args.y === 'number'
                ? d.elementFromPoint(args.x, args.y)
                : d.activeElement;
        if (!d.defaultView || !(el instanceof d.defaultView.HTMLElement) || !el.isConnected || !visible(el))
            fail('Element is missing or not visible. Take a new snapshot.');
        return el;
    }
    function snapshot(d) {
        const nodes = [];
        let total = 0;
        for (const el of d.querySelectorAll('a[href],button,input:not([type=hidden]),textarea,select,summary,[role=button],[role=link],[contenteditable=true],h1,h2,h3')) {
            if (!d.defaultView ||
                !(el instanceof d.defaultView.HTMLElement) ||
                !visible(el) ||
                el.closest('[data-dom-mirror-pixel]'))
                continue;
            total++;
            if (nodes.length >= 200)
                continue;
            const labels = el instanceof d.defaultView.HTMLInputElement ||
                el instanceof d.defaultView.HTMLTextAreaElement ||
                el instanceof d.defaultView.HTMLSelectElement
                ? el.labels
                : null;
            const label = el.getAttribute('aria-label') ||
                Array.from(labels || [])
                    .map((l) => l.textContent)
                    .join(' ') ||
                el.getAttribute('title') ||
                el.innerText ||
                el.getAttribute('placeholder') ||
                el.getAttribute('alt');
            nodes.push({
                selector: selectorFor(el),
                role: el.getAttribute('role') || el.localName,
                name: clean(label),
                disabled: el.matches(':disabled'),
            });
        }
        return {
            title: clean(d.title),
            text: clean(d.body?.innerText, 12000),
            ...actions.snapshot(nodes, total),
        };
    }
    async function localAction(d, operation, args, el = element(d, args)) {
        const w = d.defaultView;
        if (!w)
            fail('Document unavailable');
        if (operation === 'scroll') {
            el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
            return;
        }
        if (operation === 'click') {
            actions.plan('page', operation, args);
            actions.checkTarget(operation, { disabled: el.matches(':disabled') });
            el.click();
            return;
        }
        if (operation === 'type') {
            const { text, clear } = actions.plan('page', operation, args);
            if (el instanceof w.HTMLSelectElement) {
                actions.checkTarget(operation, { disabled: el.matches(':disabled'), editable: !el.multiple });
                const index = actions.optionIndex(Array.from(el.options, (o) => ({
                    value: o.value,
                    label: o.label,
                    disabled: o.matches(':disabled'),
                })), text);
                if (index < 0)
                    fail('No unique enabled option');
                el.selectedIndex = index;
                for (const type of ['input', 'change'])
                    el.dispatchEvent(new w.Event(type, { bubbles: true }));
                return;
            }
            actions.checkTarget(operation, {
                disabled: el.matches(':disabled'),
                readOnly: el.hasAttribute('readonly'),
                editable: el.matches('input:not([type=hidden]):not([type=button]):not([type=submit]):not([type=reset]):not([type=file]):not([type=checkbox]):not([type=radio]),textarea,[contenteditable=true]'),
            });
            el.focus();
            if (el.isContentEditable) {
                el.textContent = (clear ? '' : el.textContent) + text;
            }
            else {
                const proto = el.localName === 'textarea' ? w.HTMLTextAreaElement.prototype : w.HTMLInputElement.prototype;
                const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
                if (!setter || !(el instanceof w.HTMLInputElement || el instanceof w.HTMLTextAreaElement))
                    fail('Not a text field');
                const value = el.value || '', a = clear ? 0 : (el.selectionStart ?? value.length), b = clear ? value.length : (el.selectionEnd ?? value.length);
                setter.call(el, value.slice(0, a) + text + value.slice(b));
                try {
                    el.setSelectionRange(a + text.length, a + text.length);
                }
                catch { }
            }
            el.dispatchEvent(new w.InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
            el.dispatchEvent(new w.Event('change', { bubbles: true }));
            if (args.submit)
                await localAction(d, 'key', { key: 'Enter' }, el);
            return;
        }
        if (operation === 'key') {
            if (typeof args.key !== 'string' || !args.key)
                fail('Missing key');
            el.focus();
            const allowed = el.dispatchEvent(new w.KeyboardEvent('keydown', { key: args.key, bubbles: true, cancelable: true }));
            if (allowed &&
                args.key === 'Enter' &&
                el instanceof w.HTMLInputElement &&
                el.form &&
                el.matches('input:not([type=button]):not([type=reset])'))
                el.form.requestSubmit();
            el.dispatchEvent(new w.KeyboardEvent('keyup', { key: args.key, bubbles: true }));
            return;
        }
        fail('Unsupported action');
    }
    async function dispatch(driver, name, args) {
        const tabs = await driver.tabs();
        if (name === 'browser_tabs')
            return driver.tabAction(args, tabs);
        const tabId = args.tabId ?? tabs.find((t) => t.active)?.tabId;
        if (tabId === undefined || !tabs.some((t) => t.tabId === tabId))
            fail('Tab no longer exists');
        if (name === 'browser_navigate') {
            const u = new URL(args.url ?? '');
            if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password)
                fail('Expected HTTP(S) URL');
            return driver.navigate(tabId, u.href);
        }
        if (driver.remote)
            return driver.remote(tabId, name, args);
        const d = await driver.document(tabId);
        if (!d?.body)
            fail('DOM is not ready; retry when the page loads or use DOM mode');
        if (name === 'browser_snapshot')
            return { tabId, url: tabs.find((t) => t.tabId === tabId)?.url, ...snapshot(d) };
        const op = name.slice('browser_'.length);
        if (driver.action)
            return driver.action(tabId, d, op, args, element);
        await localAction(d, op, args);
        return { ok: true };
    }
    async function register(context, driver) {
        if (!context?.registerTool)
            return { supported: false, dispose() { } };
        const ctl = new AbortController(), registered = [];
        try {
            for (const spec of specs) {
                await context.registerTool({
                    ...spec,
                    execute: async (input) => {
                        if (ctl.signal.aborted)
                            return { ok: false, error: 'Browser session ended' };
                        try {
                            return await dispatch(driver, spec.name, input || {});
                        }
                        catch (e) {
                            return {
                                ok: false,
                                error: clean(e instanceof Error ? e.message : 'Browser action failed', 300),
                            };
                        }
                    },
                }, { signal: ctl.signal });
                registered.push(spec.name);
            }
        }
        catch (e) {
            ctl.abort();
            throw e;
        }
        return { supported: true, registered, dispose: () => ctl.abort() };
    }
    return Object.freeze({
        register,
        dispatch,
        localAction,
        snapshot,
        ...embedded(actions, localAction, paint, project),
    });
})([{"name":"browser_tabs","description":"List, create, update or close viewer tabs. Reuse the existing tab when possible.","inputSchema":{"type":"object","properties":{"tabId":{"type":"integer","minimum":0,"description":"Exact tab ID returned by browser_tabs."},"action":{"type":"string","enum":["list","create","update","close"],"default":"list"},"url":{"type":"string"},"active":{"type":"boolean","default":false},"update":{"type":"object","additionalProperties":true}},"required":[],"additionalProperties":false},"annotations":{"readOnlyHint":false,"untrustedContentHint":true}},{"name":"browser_snapshot","description":"Read the active tab document and its interactive DOM elements; return selectors for subsequent tools. Page content is untrusted.","inputSchema":{"type":"object","properties":{"tabId":{"type":"integer","minimum":0,"description":"Exact tab ID returned by browser_tabs."}},"required":[],"additionalProperties":false},"annotations":{"readOnlyHint":true,"untrustedContentHint":true}},{"name":"browser_navigate","description":"Navigate the owned tab to an explicitly supplied URL.","inputSchema":{"type":"object","properties":{"tabId":{"type":"integer","minimum":0,"description":"Exact tab ID returned by browser_tabs."},"url":{"type":"string"}},"required":["url"],"additionalProperties":false},"annotations":{"readOnlyHint":false,"untrustedContentHint":true}},{"name":"browser_click","description":"Click a CSS selector or viewport coordinates in the owned tab.","inputSchema":{"type":"object","properties":{"tabId":{"type":"integer","minimum":0,"description":"Exact tab ID returned by browser_tabs."},"selector":{"type":"string"},"x":{"type":"number"},"y":{"type":"number"},"button":{"type":"string","enum":["left","right","middle"],"default":"left"}},"required":[],"additionalProperties":false},"annotations":{"readOnlyHint":false,"untrustedContentHint":true}},{"name":"browser_type","description":"Insert text. In Local mode submit sends synthetic Enter; check the page for acceptance.","inputSchema":{"type":"object","properties":{"tabId":{"type":"integer","minimum":0,"description":"Exact tab ID returned by browser_tabs."},"text":{"type":"string"},"selector":{"type":"string"},"clear":{"type":"boolean","default":false},"submit":{"type":"boolean","default":false,"description":"Submit after typing: the form's submit button, else Enter."},"confirmationSelector":{"type":"string","minLength":1,"description":"Page elements representing accepted messages. A new matching element containing the submitted text confirms acceptance."},"expectedHosts":{"type":"array","minItems":1,"items":{"type":"string","minLength":1},"description":"Type only while the tab shows one of these hosts or a subdomain; otherwise SITE_MISMATCH and nothing is typed. The gptadmin hub sets it for a saved password."}},"required":["text"],"additionalProperties":false},"annotations":{"readOnlyHint":false,"untrustedContentHint":true}},{"name":"browser_scroll","description":"Scroll a CSS selector in the owned tab main document into view without clicking or focusing it.","inputSchema":{"type":"object","properties":{"tabId":{"type":"integer","minimum":0,"description":"Exact tab ID returned by browser_tabs."},"selector":{"type":"string","minLength":1}},"required":["selector"],"additionalProperties":false},"annotations":{"readOnlyHint":false,"untrustedContentHint":true}},{"name":"browser_key","description":"Dispatch a keyboard key (Enter, Tab, Escape, ctrl+a, ...) to the owned tab, optionally focusing a CSS selector first.","inputSchema":{"type":"object","properties":{"tabId":{"type":"integer","minimum":0,"description":"Exact tab ID returned by browser_tabs."},"key":{"type":"string"},"selector":{"type":"string","description":"Focus this element before the key."},"code":{"type":"string"},"modifiers":{"type":"integer","minimum":0}},"required":["key"],"additionalProperties":false},"annotations":{"readOnlyHint":false,"untrustedContentHint":true}}],(function actionCore() {
    function checkTarget(operation, { disabled, readOnly, editable }) {
        if (disabled)
            throw Error('Element is disabled');
        if (operation === 'type' && (readOnly || editable === false))
            throw Error('Element is not editable');
    }
    function plan(driver, operation, args) {
        if (operation === 'type') {
            if (typeof args.text !== 'string' ||
                args.text.length > 8192 ||
                [...args.text].length > 4096 ||
                [args.clear, args.submit].some((v) => v !== undefined && typeof v !== 'boolean'))
                throw Error('Invalid text or flags');
            return { text: args.text, clear: args.clear !== false };
        }
        const masks = { left: 1, right: 2, middle: 4, back: 8, forward: 16 };
        const button = args.button ?? 'left';
        if (operation !== 'click' || typeof button !== 'string' || !Object.hasOwn(masks, button))
            throw Error('Unsupported mouse button.');
        if (driver === 'page' && button !== 'left')
            throw Error('Only left clicks are supported by the page driver');
        return { button, buttons: masks[button] };
    }
    function snapshot(nodes, totalNodes, eligible = totalNodes) {
        return { nodes, totalNodes, truncated: nodes.length < eligible };
    }
    function decide(expected, observed) {
        if (expected.tabId !== observed.tabId ||
            expected.documentId !== observed.documentId ||
            expected.revision !== observed.revision)
            return 'stale';
        if (observed.hits > 1)
            return 'needs_user';
        if (!observed.hits || !observed.same)
            return 'stale';
        return observed.blocked ? 'blocked' : 'applied';
    }
    function optionIndex(options, text) {
        const indices = options.map((o, i) => (o.disabled ? -1 : i)).filter((i) => i >= 0);
        for (const key of ['value', 'label']) {
            const hits = indices.filter((i) => options[i]?.[key] === text);
            if (hits.length)
                return hits.length === 1 ? (hits[0] ?? -1) : -1;
        }
        return -1;
    }
    return { checkTarget, plan, snapshot, decide, optionIndex };
})(),(function embeddedRuntime(actions, localAction, paintCursor, cursorPoint) {
    const documents = new WeakMap();
    const clean = (s) => String(s ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 500);
    const ignore = '[data-bezbrowser-ignore],[data-bezbrowser-cursor],[data-dom-mirror-pixel],[aria-hidden=true],[inert],dialog:not([open])';
    const fields = 'input,textarea,select,[contenteditable]:not([contenteditable=false])';
    const controls = fields +
        ',a[href],button,summary,[role],[aria-checked],[aria-pressed],[onclick],[tabindex],label,div,span,li,h1,h2,h3';
    const clickable = new Set('button link tab menuitem menuitemcheckbox menuitemradio checkbox radio switch combobox listbox option treeitem'.split(' '));
    const capabilities = Object.freeze({
        version: 1,
        typedTextLimit: 4096,
        trustedInput: false,
        tabs: false,
        frames: 'same-origin',
        select: true,
    });
    function observe(el) {
        const d = el.ownerDocument, w = d.defaultView;
        if (!w)
            return;
        if (el.closest(ignore) ||
            el.matches('input[type=hidden],input[type=password],input[type=file],[autocomplete=one-time-code],[autocomplete^=cc-]'))
            return;
        const linked = el instanceof w.HTMLLabelElement ? el.control : null;
        if (linked && !linked.matches('input[type=checkbox],input[type=radio]'))
            return;
        if (linked && linked.getClientRects().length)
            return;
        const control = linked || el;
        let role = el.getAttribute('role') ||
            {
                a: 'link',
                summary: 'button',
                button: 'button',
                textarea: 'textarea',
                select: 'combobox',
                h1: 'heading',
                h2: 'heading',
                h3: 'heading',
            }[el.localName];
        if (!role && control instanceof w.HTMLInputElement)
            role =
                {
                    checkbox: 'checkbox',
                    radio: 'radio',
                    number: 'spinbutton',
                    search: 'searchbox',
                    button: 'button',
                    submit: 'button',
                    reset: 'button',
                }[control.type] || 'textbox';
        if (el.isContentEditable && el.matches('[contenteditable]'))
            role = 'textbox';
        if (!role && el.hasAttribute('aria-checked'))
            role = 'checkbox';
        if (!role) {
            if (el.closest('button,a[href],[role=button],[contenteditable]'))
                return;
            if (!el.matches('[onclick],[aria-pressed]') &&
                (w.getComputedStyle(el).cursor !== 'pointer' ||
                    (el.parentElement && w.getComputedStyle(el.parentElement).cursor === 'pointer')))
                return;
            role = 'button';
        }
        if (!el.getClientRects().length || !el.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true }))
            return;
        const editable = el.matches(fields) && !['checkbox', 'radio', 'button'].includes(role);
        const labelled = el
            .getAttribute('aria-labelledby')
            ?.split(/\s+/)
            .map((id) => d.getElementById(id)?.innerText)
            .join(' ')
            .trim();
        const labels = el instanceof w.HTMLInputElement ||
            el instanceof w.HTMLTextAreaElement ||
            el instanceof w.HTMLSelectElement
            ? el.labels
            : null;
        const name = clean(labelled ||
            el.getAttribute('aria-label') ||
            Array.from(labels || [], (n) => n.innerText).join(' ') ||
            el.getAttribute('placeholder') ||
            el.title ||
            (editable ? el.getAttribute('name') || 'Поле ввода' : el.innerText));
        if (!name && !editable)
            return;
        const group = el.parentElement?.closest('[role=group],fieldset,[role=dialog],form,section,li');
        const container = clean(group?.getAttribute('aria-label') || group?.querySelector('legend,h1,h2,h3')?.innerText);
        const flags = ['checked', 'selected', 'pressed', 'expanded'].filter((k) => Reflect.get(control, k) === true ||
            control.getAttribute('aria-' + k) === 'true' ||
            control.getAttribute('data-state') === k);
        const disabled = control.matches(':disabled') || !!el.closest('[aria-disabled=true]');
        const readonly = control.hasAttribute('readonly') || el.getAttribute('aria-readonly') === 'true';
        if (disabled)
            flags.push('disabled');
        if (readonly)
            flags.push('readonly');
        const ops = disabled || readonly || (!editable && !clickable.has(role)) ? [] : ['click', 'key', 'scroll'];
        if (editable && ops.length)
            ops.push('type');
        return { name, role, container, flags, actions: ops };
    }
    function position(el, root) {
        let node = el, d = el.ownerDocument;
        if (!d.defaultView)
            return null;
        const r = el.getBoundingClientRect();
        let x = (Math.max(0, r.left) + Math.min(d.defaultView.innerWidth, r.right)) / 2;
        let y = (Math.max(0, r.top) + Math.min(d.defaultView.innerHeight, r.bottom)) / 2;
        for (;;) {
            const hit = d.elementFromPoint(x, y);
            if (!hit || !node.contains(hit))
                return null;
            if (!d.defaultView)
                return null;
            if (d === root)
                return { x, y, width: d.defaultView.innerWidth, height: d.defaultView.innerHeight };
            const frame = d.defaultView.frameElement;
            if (!frame || !('offsetWidth' in frame))
                return null;
            node = frame;
            const box = node.getBoundingClientRect();
            x = box.left + ((x + node.clientLeft) * box.width) / node.offsetWidth;
            y = box.top + ((y + node.clientTop) * box.height) / node.offsetHeight;
            d = node.ownerDocument;
        }
    }
    function connect({ document: d, sessionId, tabId, version = 1, onCursor, storage, exclude, getURL, nativeInput, }) {
        if (version !== 1 ||
            !d?.defaultView ||
            typeof sessionId !== 'string' ||
            !sessionId ||
            !((typeof tabId === 'string' && tabId) || Number.isSafeInteger(tabId)))
            throw Error('Expected v1 document, sessionId and tabId');
        const id = () => crypto.randomUUID();
        const scope = JSON.stringify([sessionId, tabId]);
        const w = d.defaultView;
        const sessions = documents.get(d) ?? new Map();
        documents.set(d, sessions);
        const state = sessions.get(scope) ?? {
            documentId: id(),
            revision: 0,
            refs: new WeakMap(),
            receipts: new Map(),
            seq: 0,
        };
        sessions.set(scope, state);
        const { documentId } = state;
        if (storage === undefined)
            try {
                storage = d.defaultView.sessionStorage;
            }
            catch { }
        function scan() {
            const targets = new Map();
            function visit(doc) {
                if (!doc.defaultView)
                    return;
                for (const el of doc.querySelectorAll(controls + ',iframe')) {
                    if (!(el instanceof doc.defaultView.HTMLElement))
                        continue;
                    if (exclude?.contains(el))
                        continue;
                    if (el instanceof doc.defaultView.HTMLIFrameElement) {
                        if (!el.closest(ignore) && el.contentDocument?.body && el.checkVisibility())
                            visit(el.contentDocument);
                        continue;
                    }
                    const data = observe(el);
                    if (!data)
                        continue;
                    const signature = JSON.stringify(data), prior = state.refs.get(el);
                    const ref = prior?.signature === signature ? prior.ref : id();
                    state.refs.set(el, { ref, signature });
                    targets.set(ref, { el, node: { ref, ...data } });
                }
            }
            visit(d);
            const href = getURL ? getURL() : d.URL;
            const fingerprint = JSON.stringify([href, ...targets.keys()]);
            if (state.fingerprint !== fingerprint) {
                state.previous = state.current;
                state.current = new Set(targets.keys());
                state.revision++;
                state.fingerprint = fingerprint;
            }
            return { targets, href };
        }
        function snapshot({ query = '', offset = 0, limit = 200, since, } = {}) {
            const { targets, href } = scan(), url = new URL(href, d.baseURI);
            const nodes = Array.from(targets.values(), (t) => t.node).filter((n) => n.name.toLowerCase().includes(query.toLowerCase()));
            const end = offset + Math.max(1, Math.min(500, limit));
            const delta = since === state.revision
                ? { added: [], removed: [] }
                : since === state.revision - 1 && state.previous
                    ? {
                        added: Array.from(targets.keys()).filter((k) => !state.previous?.has(k)),
                        removed: Array.from(state.previous).filter((k) => !targets.has(k)),
                    }
                    : undefined;
            return {
                version: 1,
                documentId,
                tabId,
                revision: state.revision,
                url: url.origin === 'null' ? '' : url.origin + url.pathname,
                title: clean(d.title),
                viewport: { width: w.innerWidth, height: w.innerHeight },
                nodes: nodes.slice(offset, end),
                totalNodes: nodes.length,
                truncated: end < nodes.length,
                nextOffset: end < nodes.length ? end : null,
                delta,
            };
        }
        async function execute(command) {
            if (!command)
                return { status: 'blocked' };
            const { operationId, name, args } = command;
            if (typeof operationId !== 'string' ||
                !operationId ||
                operationId.length > 160 ||
                !args ||
                typeof args !== 'object')
                return { status: 'blocked' };
            const key = 'bezbrowser:v1:' + JSON.stringify([scope, operationId]);
            let saved = state.receipts.get(key);
            try {
                saved ??= storage?.getItem(key);
            }
            catch {
                return { status: 'unknown' };
            }
            if (saved)
                return {
                    status: saved === 'verified' || saved === 'applied' ? saved : 'unknown',
                    operationId,
                    replayed: true,
                };
            if (!['browser_click', 'browser_type', 'browser_scroll', 'browser_key'].includes(name))
                return { status: 'unsupported', reason: 'Host navigation and browser tabs require a driver' };
            const op = name.slice(8), { targets } = scan();
            const implicit = !args.ref && !args.name && !args.selector;
            const viewport = implicit && op === 'scroll';
            const selected = args.selector ? d.querySelector(args.selector) : implicit ? d.activeElement : null;
            const hits = viewport
                ? [
                    {
                        el: d.documentElement,
                        node: { role: 'document', name: '', container: '', flags: [], actions: ['scroll'] },
                    },
                ]
                : Array.from(targets.values()).filter(({ node, el }) => {
                    if (args.ref)
                        return args.ref === node.ref;
                    if (args.name)
                        return (args.name === node.name &&
                            (!args.role || node.role === args.role) &&
                            (!args.container || args.container === node.container));
                    return selected === el && (!implicit || op === 'key' || op === 'type');
                });
            const target = hits[0];
            const status = actions.decide(command, {
                documentId,
                tabId,
                revision: state.revision,
                hits: hits.length,
                same: !!target?.el.isConnected,
                blocked: !target?.node.actions.includes(op),
            });
            if (status !== 'applied' || !target)
                return { status };
            const { el, node } = target;
            if (op === 'type' || op === 'click')
                try {
                    actions.plan('page', op, args);
                }
                catch {
                    return { status: 'blocked' };
                }
            if (op === 'key' && (!args.key || typeof args.key !== 'string'))
                return { status: 'blocked' };
            if (op === 'scroll' &&
                (!['left', 'right', 'down', 'up'].includes(args.direction ?? 'down') ||
                    !Number.isFinite(args.pages ?? 1) ||
                    (args.pages ?? 1) <= 0 ||
                    (args.pages ?? 1) > 50))
                return { status: 'blocked' };
            if (!viewport)
                el.scrollIntoView({
                    block: op === 'scroll' ? 'center' : 'nearest',
                    inline: 'nearest',
                    behavior: 'instant',
                });
            const point = viewport
                ? { x: w.innerWidth / 2, y: w.innerHeight / 2, width: w.innerWidth, height: w.innerHeight }
                : position(el, d);
            if (!point)
                return { status: 'blocked', reason: 'Target is obscured' };
            if (!viewport && (!el.isConnected || JSON.stringify(observe(el)) !== state.refs.get(el)?.signature))
                return { status: 'stale' };
            const receipt = (value) => {
                state.receipts.set(key, value);
                storage?.setItem(key, value);
                return { status: value, operationId };
            };
            try {
                receipt('unknown');
                const event = { action: op, ...point, documentId, tabId, operationId, seq: ++state.seq };
                if (onCursor)
                    onCursor(event);
                else
                    paintCursor(op, point.x, point.y);
                if (viewport && !nativeInput) {
                    const { direction: dir = 'down', pages = 1 } = args;
                    w.scrollBy({
                        left: (dir === 'left' ? -1 : dir === 'right' ? 1 : 0) * w.innerWidth * pages,
                        top: (dir === 'up' ? -1 : dir === 'down' ? 1 : 0) * w.innerHeight * pages,
                        behavior: 'instant',
                    });
                }
                else if (nativeInput && !(op === 'scroll' && !viewport)) {
                    if (op === 'type' || op === 'key') {
                        el.focus({ preventScroll: true });
                        if (el.ownerDocument.activeElement !== el || !el.isConnected)
                            return receipt('stale');
                    }
                    let steps;
                    if (op === 'type' &&
                        el.localName === 'select' &&
                        'options' in el &&
                        typeof args.text === 'string') {
                        const select = el;
                        const enabled = Array.from(select.options).filter((o) => !o.matches(':disabled'));
                        steps = actions.optionIndex(enabled, args.text);
                        if (select.multiple || steps < 0 || steps > 100)
                            return receipt('unsupported');
                    }
                    await nativeInput(point, steps);
                }
                else
                    await localAction(el.ownerDocument, op, args, el);
                const actual = el.isContentEditable ? el.textContent : 'value' in el ? el.value : undefined;
                const select = el.localName === 'select' ? el : null;
                const verified = (op === 'type' &&
                    args.clear !== false &&
                    !args.submit &&
                    el.isConnected &&
                    typeof args.text === 'string' &&
                    (select
                        ? select.selectedIndex >= 0 &&
                            select.selectedIndex ===
                                actions.optionIndex(Array.from(select.options, (o) => ({
                                    label: o.label,
                                    value: o.value,
                                    disabled: o.matches(':disabled'),
                                })), args.text)
                        : actual === args.text)) ||
                    (op === 'click' &&
                        ['checkbox', 'radio', 'switch'].includes(node.role) &&
                        el.isConnected &&
                        observe(el)?.flags.includes('checked') === !node.flags.includes('checked'));
                return receipt(verified ? 'verified' : 'applied');
            }
            catch {
                return { status: 'unknown', operationId };
            }
        }
        function edit(scope, selector, value) {
            return typeof value === 'string'
                ? execute({
                    ...scope,
                    name: 'browser_type',
                    args: { selector, text: value, clear: true, submit: false },
                })
                : execute({ ...scope, name: 'browser_click', args: { selector } });
        }
        return Object.freeze({ capabilities, snapshot, execute, edit });
    }
    // Host callbacks bind the current observation, permissions and confirmation policy.
    const catalog = ({ act, read, target, input, attach }, limit) => {
        const tools = [];
        const object = (properties, required = Object.keys(properties)) => ({
            type: 'object',
            properties,
            required,
            additionalProperties: false,
        });
        const add = (name, description, properties, run) => tools.push({ name, description, inputSchema: object(properties), run });
        const id = { type: 'integer', minimum: 1 }, text = { type: 'string', maxLength: capabilities.typedTextLimit };
        if (act) {
            const step = object({ id, value: { anyOf: [text, { type: 'boolean' }, { type: 'null' }] } }, ['id']);
            add('act', 'Apply ordered edits by control id. Text/select: string; checkbox: boolean; button/link: omit value.', { steps: { type: 'array', items: step, minItems: 1, maxItems: limit } }, ({ steps }) => act(steps.map(({ id, value }) => ({
                id,
                value: value ?? null,
            }))));
            add('browser_type', 'Replace a field or select an option by label.', { id, text }, (a) => act([{ id: Number(a.id), value: String(a.text) }]));
            add('browser_click', 'Press a button or follow a link.', { id }, (a) => act([{ id: Number(a.id), value: null }]));
        }
        add('browser_snapshot', 'Refresh available controls and state.', {}, () => read());
        add('browser_find', 'Find controls by name.', { query: { type: 'string', minLength: 1, maxLength: 100 } }, (a) => read(String(a.query)));
        if (target)
            add('browser_highlight', 'Temporarily highlight a control without clicking.', { id }, (a) => {
                target(Number(a.id)).el.animate([{ outline: '3px solid #a855f7' }, { outline: '3px solid #a855f7' }], { duration: 3000 });
                return 'Highlighted.';
            });
        if (input && target) {
            const dispatch = async (command) => {
                const before = scrollY;
                const result = await input.execute(command);
                if (result.replayed || !['verified', 'applied'].includes(result.status))
                    throw Error('Input not confirmed.');
                const moved = command.name === 'browser_scroll' && before !== scrollY;
                input.record(command.name, moved);
                return moved ? 'Viewport moved.' : 'Input sent; effect unknown.';
            };
            add('browser_scroll', 'Scroll the viewport one page.', { direction: { type: 'string', enum: ['up', 'down'] } }, (a) => dispatch({
                ...input.scope(),
                operationId: crypto.randomUUID(),
                name: 'browser_scroll',
                args: { direction: a.direction },
            }));
            add('browser_key', 'Send one synthetic key to a control.', {
                id,
                key: {
                    type: 'string',
                    enum: ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Escape', 'Enter', 'Home', 'End'],
                },
            }, async (a) => {
                const id = Number(a.id), key = String(a.key);
                await input.approve(`Нажать ${key} в «${target(id).label}»?`);
                return dispatch({
                    ...input.scope(),
                    operationId: crypto.randomUUID(),
                    name: 'browser_key',
                    args: { key, selector: target(id).selector },
                });
            });
        }
        if (attach)
            add('browser_image', 'Request pixels of a listed image by image id, with user approval.', { id }, (a) => attach(Number(a.id)));
        return tools;
    };
    return { version: '1.0.1', connect, paintCursor, cursorPoint, capabilities, catalog };
}),(function paintCursor(action, x = null, y = null) {
    const IDLE_MS = 60_000;
    const FADE_MS = 180;
    const stateKey = Symbol.for('bezbrowser.actionCursor');
    const cache = document;
    let state = cache[stateKey];
    function dispose(previous) {
        clearTimeout(previous.timer);
        clearTimeout(previous.removeTimer);
        clearTimeout(previous.labelTimer);
        if (previous.frame !== undefined)
            cancelAnimationFrame(previous.frame);
        previous.pulse?.cancel();
        previous.appearance?.cancel();
        previous.host.remove();
        if (cache[stateKey] === previous)
            delete cache[stateKey];
    }
    if (action === 'clear') {
        if (state)
            dispose(state);
        return true;
    }
    if (!document.documentElement ||
        document.visibilityState !== 'visible' ||
        !['move', 'click', 'type', 'scroll', 'key'].includes(action))
        return false;
    // A page may replace its DOM, or an extension reload may leave the old overlay.
    if (state && (state.version !== 2 || !state.host.isConnected)) {
        dispose(state);
        state = undefined;
    }
    let target;
    if (x === null || y === null) {
        target = document.activeElement;
        while (target?.shadowRoot?.activeElement)
            target = target.shadowRoot.activeElement;
        // A page shortcut can run without a focused control. Keep it by the previous
        // pointer if possible instead of pretending the document body is an input.
        if (target && target !== document.body && target !== document.documentElement) {
            const box = target.getBoundingClientRect();
            if (box.width && box.height) {
                x = (Math.max(0, box.left) + Math.min(innerWidth, box.right)) / 2;
                y = (Math.max(0, box.top) + Math.min(innerHeight, box.bottom)) / 2;
            }
        }
        x ??= state?.targetX ?? 20;
        y ??= state?.targetY ?? 20;
    }
    else {
        target = document.elementFromPoint(x, y);
    }
    const parent = target?.closest(':modal, :popover-open') ?? document.fullscreenElement ?? document.documentElement;
    const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
    x = Math.max(0, Math.min(x, innerWidth - 1));
    y = Math.max(0, Math.min(y, innerHeight - 1));
    if (!state) {
        const host = document.createElement('div');
        host.setAttribute('data-bezbrowser-cursor', '');
        host.setAttribute('aria-hidden', 'true');
        host.inert = true;
        host.style.cssText =
            'all:initial!important;display:block!important;position:fixed!important;left:0!important;top:0!important;width:0!important;height:0!important;overflow:visible!important;pointer-events:none!important;z-index:2147483647!important;';
        const root = host.attachShadow({ mode: 'closed' });
        const surface = document.createElement('div');
        surface.style.cssText =
            'position:absolute;left:0;top:0;width:0;height:0;overflow:visible;pointer-events:none;opacity:1;';
        const pointer = document.createElement('div');
        pointer.style.cssText =
            'position:absolute;left:0;top:0;width:0;height:0;overflow:visible;will-change:transform;';
        const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        icon.setAttribute('viewBox', '0 0 28 30');
        icon.setAttribute('width', '28');
        icon.setAttribute('height', '30');
        icon.style.cssText =
            'position:absolute;left:-3px;top:-3px;width:28px;height:30px;overflow:visible;transform-origin:3px 3px;filter:drop-shadow(0 1px 1px #0005) drop-shadow(0 0 5px #339cffe6) drop-shadow(0 0 12px #339cff70);';
        const arrow = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        // An original vector with its tip at the input coordinate; no image assets.
        arrow.setAttribute('d', 'M3 3 23 14.8Q24.3 15.6 22.8 16.3L14.4 19.1 10.1 26.4Q9.3 27.8 8.8 26.2Z');
        arrow.setAttribute('fill', '#14171c');
        arrow.setAttribute('stroke', '#fff');
        arrow.setAttribute('stroke-width', '1.8');
        arrow.setAttribute('stroke-linejoin', 'round');
        icon.append(arrow);
        const ring = document.createElement('span');
        ring.style.cssText =
            'position:absolute;box-sizing:border-box;width:24px;height:24px;border:2px solid #339cff;border-radius:50%;background:#339cff18;box-shadow:0 0 8px #339cff80;opacity:0;';
        const label = document.createElement('span');
        label.style.cssText =
            'position:absolute;white-space:nowrap;border:1px solid #ffffff50;border-radius:7px;background:#172b44ed;color:#fff;padding:3px 7px;font:500 11px/16px system-ui,sans-serif;box-shadow:0 2px 8px #0002;opacity:0;';
        pointer.append(icon, label);
        surface.append(ring, pointer);
        root.append(surface);
        state = { version: 2, host, surface, pointer, icon, ring, label };
        cache[stateKey] = state;
        if (!reducedMotion) {
            state.appearance = surface.animate([{ opacity: 0 }, { opacity: 1 }], {
                duration: 160,
                easing: 'ease-out',
            });
        }
    }
    const { host, surface, pointer, icon, ring, label } = state;
    if (host.parentNode !== parent)
        parent.append(host);
    clearTimeout(state.timer);
    clearTimeout(state.removeTimer);
    surface.style.transition = reducedMotion ? 'none' : 'opacity ' + FADE_MS + 'ms ease-out';
    surface.style.opacity = '1';
    const render = (px, py, tilt = 0) => {
        state.x = px;
        state.y = py;
        state.tilt = tilt;
        pointer.style.transform = 'translate3d(' + px + 'px,' + py + 'px,0)';
        icon.style.transform = 'rotate(' + tilt + 'deg)';
        label.style.left = px > innerWidth - 120 ? 'auto' : '18px';
        label.style.right = px > innerWidth - 120 ? '8px' : 'auto';
        label.style.top = py > innerHeight - 52 ? '-26px' : '23px';
    };
    if (state.x === undefined || state.y === undefined || reducedMotion) {
        if (state.frame !== undefined)
            cancelAnimationFrame(state.frame);
        state.frame = undefined;
        state.targetX = x;
        state.targetY = y;
        render(x, y);
    }
    else if (state.targetX !== x || state.targetY !== y) {
        // Retarget from the last painted position, not from the previous destination.
        // A mouseMoved -> mousePressed pair at the same point keeps its current flight.
        if (state.frame !== undefined)
            cancelAnimationFrame(state.frame);
        const fromX = state.x;
        const fromY = state.y;
        const fromTilt = state.tilt ?? 0;
        const dx = x - fromX;
        const dy = y - fromY;
        const distance = Math.hypot(dx, dy);
        const duration = Math.min(420, 160 + distance * 0.35);
        const lean = distance ? (9 * dx) / distance : 0;
        const started = performance.now();
        state.targetX = x;
        state.targetY = y;
        const frame = (now) => {
            if (!host.isConnected || cache[stateKey] !== state) {
                dispose(state);
                return;
            }
            const progress = Math.min(1, Math.max(0, (now - started) / duration));
            const eased = 1 - (1 - progress) ** 3;
            render(fromX + dx * eased, fromY + dy * eased, fromTilt * (1 - eased) + lean * Math.sin(Math.PI * progress));
            state.frame = progress < 1 ? requestAnimationFrame(frame) : undefined;
        };
        state.frame = requestAnimationFrame(frame);
    }
    clearTimeout(state.labelTimer);
    label.textContent = { move: '', click: 'Клик', type: 'Ввод', key: 'Клавиша', scroll: 'Прокрутка' }[action];
    label.style.transition = reducedMotion ? 'none' : 'opacity 120ms ease-out';
    label.style.opacity = action === 'move' ? '0' : '1';
    state.pulse?.cancel();
    ring.style.opacity = '0';
    if (action === 'click') {
        // The real CDP click must stay prompt. Its ripple marks the actual destination,
        // independently of the arrow, which may still be travelling towards it.
        ring.style.left = x - 12 + 'px';
        ring.style.top = y - 12 + 'px';
        if (reducedMotion) {
            ring.style.opacity = '.75';
        }
        else {
            state.pulse = ring.animate([
                { transform: 'scale(.4)', opacity: 0.9 },
                { transform: 'scale(2)', opacity: 0 },
            ], { duration: 480, easing: 'ease-out' });
        }
    }
    if (action !== 'move') {
        state.labelTimer = setTimeout(() => {
            label.style.opacity = '0';
            ring.style.opacity = '0';
        }, 1100);
    }
    // Only transient action feedback expires quickly. The arrow remains available
    // between commands, with no animation frames running while it is stationary.
    state.timer = setTimeout(() => {
        surface.style.opacity = '0';
        if (reducedMotion)
            dispose(state);
        else
            state.removeTimer = setTimeout(() => dispose(state), FADE_MS);
    }, IDLE_MS);
    return true;
}),(function cursorPoint({ x, y, width, height }, box) {
    if (![x, y, width, height, box.left, box.top, box.width, box.height].every(Number.isFinite) ||
        Math.min(width, height, box.width, box.height) <= 0 ||
        x < 0 ||
        y < 0 ||
        x > width ||
        y > height)
        return null;
    return { x: box.left + (x * box.width) / width, y: box.top + (y * box.height) / height };
}));
