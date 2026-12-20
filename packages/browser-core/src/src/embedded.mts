import type {
  Catalog,
  CatalogTool,
  CatalogHost,
  Command,
  Cursor,
  DocumentId,
  InputArgs,
  Operation,
  Outcome,
  Point,
  Ref,
  Status,
  TabId,
} from '../contract.js';
import type { actionCore } from '../extension/action-core.js';
import type * as renderer from '../extension/cursor.js';
type Control = { role: string; name: string; container: string; flags: string[]; actions: Operation[] };
type Target = { el: HTMLElement; node: Control & { ref: Ref } };
type State = {
  documentId: DocumentId;
  revision: number;
  seq: number;
  refs: WeakMap<HTMLElement, { ref: Ref; signature: string }>;
  receipts: Map<string, Status>;
  previous?: Set<Ref> | undefined;
  current?: Set<Ref>;
  fingerprint?: string;
};
type Options = {
  document: Document;
  sessionId: string;
  tabId: TabId;
  version?: 1;
  onCursor?: (event: Cursor) => void;
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  exclude?: Element;
  getURL?: () => string;
  nativeInput?: (point: Point, steps?: number) => Promise<void>;
};
type LocalAction = (d: Document, op: Operation, args: InputArgs, el: HTMLElement) => Promise<void>;
// Serialized with the page adapter. DOM identities never cross the wire.
export function embeddedRuntime(
  actions: ReturnType<typeof actionCore>,
  localAction: LocalAction,
  paintCursor: typeof renderer.paintCursor,
  cursorPoint: typeof renderer.cursorPoint,
) {
  const documents = new WeakMap<Document, Map<string, State>>();
  const clean = (s: unknown) =>
    String(s ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 500);
  const ignore =
    '[data-bezbrowser-ignore],[data-bezbrowser-cursor],[data-dom-mirror-pixel],[aria-hidden=true],[inert],dialog:not([open])';
  const fields = 'input,textarea,select,[contenteditable]:not([contenteditable=false])';
  const controls =
    fields +
    ',a[href],button,summary,[role],[aria-checked],[aria-pressed],[onclick],[tabindex],label,div,span,li,h1,h2,h3';
  const clickable = new Set(
    'button link tab menuitem menuitemcheckbox menuitemradio checkbox radio switch combobox listbox option treeitem'.split(
      ' ',
    ),
  );
  const capabilities = Object.freeze({
    version: 1,
    typedTextLimit: 4096,
    trustedInput: false,
    tabs: false,
    frames: 'same-origin',
    select: true,
  });
  function observe(el: HTMLElement): Control | undefined {
    const d = el.ownerDocument,
      w = d.defaultView;
    if (!w) return;
    if (
      el.closest(ignore) ||
      el.matches(
        'input[type=hidden],input[type=password],input[type=file],[autocomplete=one-time-code],[autocomplete^=cc-]',
      )
    )
      return;
    const linked = el instanceof w.HTMLLabelElement ? el.control : null;
    if (linked && !linked.matches('input[type=checkbox],input[type=radio]')) return;
    if (linked && linked.getClientRects().length) return;
    const control = linked || el;
    let role =
      el.getAttribute('role') ||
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
    if (el.isContentEditable && el.matches('[contenteditable]')) role = 'textbox';
    if (!role && el.hasAttribute('aria-checked')) role = 'checkbox';
    if (!role) {
      if (el.closest('button,a[href],[role=button],[contenteditable]')) return;
      if (
        !el.matches('[onclick],[aria-pressed]') &&
        (w.getComputedStyle(el).cursor !== 'pointer' ||
          (el.parentElement && w.getComputedStyle(el.parentElement).cursor === 'pointer'))
      )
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
    const labels =
      el instanceof w.HTMLInputElement ||
      el instanceof w.HTMLTextAreaElement ||
      el instanceof w.HTMLSelectElement
        ? el.labels
        : null;
    const name = clean(
      labelled ||
        el.getAttribute('aria-label') ||
        Array.from(labels || [], (n) => n.innerText).join(' ') ||
        el.getAttribute('placeholder') ||
        el.title ||
        (editable ? el.getAttribute('name') || 'Поле ввода' : el.innerText),
    );
    if (!name && !editable) return;
    const group = el.parentElement?.closest('[role=group],fieldset,[role=dialog],form,section,li');
    const container = clean(
      group?.getAttribute('aria-label') || group?.querySelector<HTMLElement>('legend,h1,h2,h3')?.innerText,
    );
    const flags = ['checked', 'selected', 'pressed', 'expanded'].filter(
      (k) =>
        Reflect.get(control, k) === true ||
        control.getAttribute('aria-' + k) === 'true' ||
        control.getAttribute('data-state') === k,
    );
    const disabled = control.matches(':disabled') || !!el.closest('[aria-disabled=true]');
    const readonly = control.hasAttribute('readonly') || el.getAttribute('aria-readonly') === 'true';
    if (disabled) flags.push('disabled');
    if (readonly) flags.push('readonly');
    const ops: Operation[] =
      disabled || readonly || (!editable && !clickable.has(role)) ? [] : ['click', 'key', 'scroll'];
    if (editable && ops.length) ops.push('type');
    return { name, role, container, flags, actions: ops };
  }
  function position(el: HTMLElement, root: Document) {
    let node: HTMLElement = el,
      d = el.ownerDocument;
    if (!d.defaultView) return null;
    const r = el.getBoundingClientRect();
    let x = (Math.max(0, r.left) + Math.min(d.defaultView.innerWidth, r.right)) / 2;
    let y = (Math.max(0, r.top) + Math.min(d.defaultView.innerHeight, r.bottom)) / 2;
    for (;;) {
      const hit = d.elementFromPoint(x, y);
      if (!hit || !node.contains(hit)) return null;
      if (!d.defaultView) return null;
      if (d === root) return { x, y, width: d.defaultView.innerWidth, height: d.defaultView.innerHeight };
      const frame = d.defaultView.frameElement;
      if (!frame || !('offsetWidth' in frame)) return null;
      node = frame as HTMLElement;
      const box = node.getBoundingClientRect();
      x = box.left + ((x + node.clientLeft) * box.width) / node.offsetWidth;
      y = box.top + ((y + node.clientTop) * box.height) / node.offsetHeight;
      d = node.ownerDocument;
    }
  }
  function connect({
    document: d,
    sessionId,
    tabId,
    version = 1,
    onCursor,
    storage,
    exclude,
    getURL,
    nativeInput,
  }: Options) {
    if (
      version !== 1 ||
      !d?.defaultView ||
      typeof sessionId !== 'string' ||
      !sessionId ||
      !((typeof tabId === 'string' && tabId) || Number.isSafeInteger(tabId))
    )
      throw Error('Expected v1 document, sessionId and tabId');
    const id = () => crypto.randomUUID();
    const scope = JSON.stringify([sessionId, tabId]);
    const w = d.defaultView;
    const sessions = documents.get(d) ?? new Map<string, State>();
    documents.set(d, sessions);
    const state: State = sessions.get(scope) ?? {
      documentId: id() as DocumentId,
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
      } catch {}
    function scan() {
      const targets = new Map<Ref, Target>();
      function visit(doc: Document) {
        if (!doc.defaultView) return;
        for (const el of doc.querySelectorAll(controls + ',iframe')) {
          if (!(el instanceof doc.defaultView.HTMLElement)) continue;
          if (exclude?.contains(el)) continue;
          if (el instanceof doc.defaultView.HTMLIFrameElement) {
            if (!el.closest(ignore) && el.contentDocument?.body && el.checkVisibility())
              visit(el.contentDocument);
            continue;
          }
          const data = observe(el);
          if (!data) continue;
          const signature = JSON.stringify(data),
            prior = state.refs.get(el);
          const ref = prior?.signature === signature ? prior.ref : (id() as Ref);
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
    function snapshot({
      query = '',
      offset = 0,
      limit = 200,
      since,
    }: { query?: string; offset?: number; limit?: number; since?: number } = {}) {
      const { targets, href } = scan(),
        url = new URL(href, d.baseURI);
      const nodes = Array.from(targets.values(), (t) => t.node).filter((n) =>
        n.name.toLowerCase().includes(query.toLowerCase()),
      );
      const end = offset + Math.max(1, Math.min(500, limit));
      const delta =
        since === state.revision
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
    async function execute(command: Command): Promise<Outcome> {
      if (!command) return { status: 'blocked' };
      const { operationId, name, args } = command;
      if (
        typeof operationId !== 'string' ||
        !operationId ||
        operationId.length > 160 ||
        !args ||
        typeof args !== 'object'
      )
        return { status: 'blocked' };
      const key = 'bezbrowser:v1:' + JSON.stringify([scope, operationId]);
      let saved: string | null | undefined = state.receipts.get(key);
      try {
        saved ??= storage?.getItem(key);
      } catch {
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
      const op = name.slice(8) as Operation,
        { targets } = scan();
      const implicit = !args.ref && !args.name && !args.selector;
      const viewport = implicit && op === 'scroll';
      const selected = args.selector ? d.querySelector(args.selector) : implicit ? d.activeElement : null;
      const hits: { el: HTMLElement; node: Control }[] = viewport
        ? [
            {
              el: d.documentElement,
              node: { role: 'document', name: '', container: '', flags: [], actions: ['scroll'] },
            },
          ]
        : Array.from(targets.values()).filter(({ node, el }) => {
            if (args.ref) return args.ref === node.ref;
            if (args.name)
              return (
                args.name === node.name &&
                (!args.role || node.role === args.role) &&
                (!args.container || args.container === node.container)
              );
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
      if (status !== 'applied' || !target) return { status };
      const { el, node } = target;
      if (op === 'type' || op === 'click')
        try {
          actions.plan('page', op, args);
        } catch {
          return { status: 'blocked' };
        }
      if (op === 'key' && (!args.key || typeof args.key !== 'string')) return { status: 'blocked' };
      if (
        op === 'scroll' &&
        (!['left', 'right', 'down', 'up'].includes(args.direction ?? 'down') ||
          !Number.isFinite(args.pages ?? 1) ||
          (args.pages ?? 1) <= 0 ||
          (args.pages ?? 1) > 50)
      )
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
      if (!point) return { status: 'blocked', reason: 'Target is obscured' };
      if (!viewport && (!el.isConnected || JSON.stringify(observe(el)) !== state.refs.get(el)?.signature))
        return { status: 'stale' };
      const receipt = (value: Status) => {
        state.receipts.set(key, value);
        storage?.setItem(key, value);
        return { status: value, operationId };
      };
      try {
        receipt('unknown');
        const event = { action: op, ...point, documentId, tabId, operationId, seq: ++state.seq };
        if (onCursor) onCursor(event);
        else paintCursor(op, point.x, point.y);
        if (viewport && !nativeInput) {
          const { direction: dir = 'down', pages = 1 } = args;
          w.scrollBy({
            left: (dir === 'left' ? -1 : dir === 'right' ? 1 : 0) * w.innerWidth * pages,
            top: (dir === 'up' ? -1 : dir === 'down' ? 1 : 0) * w.innerHeight * pages,
            behavior: 'instant',
          });
        } else if (nativeInput && !(op === 'scroll' && !viewport)) {
          if (op === 'type' || op === 'key') {
            el.focus({ preventScroll: true });
            if (el.ownerDocument.activeElement !== el || !el.isConnected) return receipt('stale');
          }
          let steps;
          if (
            op === 'type' &&
            el.localName === 'select' &&
            'options' in el &&
            typeof args.text === 'string'
          ) {
            const select = el as HTMLSelectElement;
            const enabled = Array.from(select.options).filter((o) => !o.matches(':disabled'));
            steps = actions.optionIndex(enabled, args.text);
            if (select.multiple || steps < 0 || steps > 100) return receipt('unsupported');
          }
          await nativeInput(point, steps);
        } else await localAction(el.ownerDocument, op, args, el);
        const actual = el.isContentEditable ? el.textContent : 'value' in el ? el.value : undefined;
        const select = el.localName === 'select' ? (el as HTMLSelectElement) : null;
        const verified =
          (op === 'type' &&
            args.clear !== false &&
            !args.submit &&
            el.isConnected &&
            typeof args.text === 'string' &&
            (select
              ? select.selectedIndex >= 0 &&
                select.selectedIndex ===
                  actions.optionIndex(
                    Array.from(select.options, (o) => ({
                      label: o.label,
                      value: o.value,
                      disabled: o.matches(':disabled'),
                    })),
                    args.text,
                  )
              : actual === args.text)) ||
          (op === 'click' &&
            ['checkbox', 'radio', 'switch'].includes(node.role) &&
            el.isConnected &&
            observe(el)?.flags.includes('checked') === !node.flags.includes('checked'));
        return receipt(verified ? 'verified' : 'applied');
      } catch {
        return { status: 'unknown', operationId };
      }
    }
    function edit(
      scope: Pick<Command, 'tabId' | 'documentId' | 'revision' | 'operationId'>,
      selector: string,
      value: string | boolean | null,
    ) {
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
  const catalog: Catalog = ({ act, read, target, input, attach }, limit) => {
    const tools: CatalogTool[] = [];
    const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({
      type: 'object',
      properties,
      required,
      additionalProperties: false,
    });
    const add = (
      name: string,
      description: string,
      properties: Record<string, unknown>,
      run: CatalogTool['run'],
    ) => tools.push({ name, description, inputSchema: object(properties), run });
    const id = { type: 'integer', minimum: 1 },
      text = { type: 'string', maxLength: capabilities.typedTextLimit };
    if (act) {
      const step = object({ id, value: { anyOf: [text, { type: 'boolean' }, { type: 'null' }] } }, ['id']);
      add(
        'act',
        'Apply ordered edits by control id. Text/select: string; checkbox: boolean; button/link: omit value.',
        { steps: { type: 'array', items: step, minItems: 1, maxItems: limit } },
        ({ steps }) =>
          act(
            (steps as Parameters<NonNullable<CatalogHost['act']>>[0]).map(({ id, value }) => ({
              id,
              value: value ?? null,
            })),
          ),
      );
      add('browser_type', 'Replace a field or select an option by label.', { id, text }, (a) =>
        act([{ id: Number(a.id), value: String(a.text) }]),
      );
      add('browser_click', 'Press a button or follow a link.', { id }, (a) =>
        act([{ id: Number(a.id), value: null }]),
      );
    }
    add('browser_snapshot', 'Refresh available controls and state.', {}, () => read());
    add(
      'browser_find',
      'Find controls by name.',
      { query: { type: 'string', minLength: 1, maxLength: 100 } },
      (a) => read(String(a.query)),
    );
    if (target)
      add('browser_highlight', 'Temporarily highlight a control without clicking.', { id }, (a) => {
        target(Number(a.id)).el.animate(
          [{ outline: '3px solid #a855f7' }, { outline: '3px solid #a855f7' }],
          { duration: 3000 },
        );
        return 'Highlighted.';
      });
    if (input && target) {
      const dispatch = async (command: Command) => {
        const before = scrollY;
        const result = await input.execute(command);
        if (result.replayed || !['verified', 'applied'].includes(result.status))
          throw Error('Input not confirmed.');
        const moved = command.name === 'browser_scroll' && before !== scrollY;
        input.record(command.name, moved);
        return moved ? 'Viewport moved.' : 'Input sent; effect unknown.';
      };
      add(
        'browser_scroll',
        'Scroll the viewport one page.',
        { direction: { type: 'string', enum: ['up', 'down'] } },
        (a) =>
          dispatch({
            ...input.scope(),
            operationId: crypto.randomUUID(),
            name: 'browser_scroll',
            args: { direction: a.direction as 'up' | 'down' },
          }),
      );
      add(
        'browser_key',
        'Send one synthetic key to a control.',
        {
          id,
          key: {
            type: 'string',
            enum: ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Escape', 'Enter', 'Home', 'End'],
          },
        },
        async (a) => {
          const id = Number(a.id),
            key = String(a.key);
          await input.approve(`Нажать ${key} в «${target(id).label}»?`);
          return dispatch({
            ...input.scope(),
            operationId: crypto.randomUUID(),
            name: 'browser_key',
            args: { key, selector: target(id).selector },
          });
        },
      );
    }
    if (attach)
      add('browser_image', 'Request pixels of a listed image by image id, with user approval.', { id }, (a) =>
        attach(Number(a.id)),
      );
    return tools;
  };
  return { version: '1.0.1', connect, paintCursor, cursorPoint, capabilities, catalog };
}
