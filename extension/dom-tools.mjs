/** Public JSON schemas for the browser's document-scoped automation API. */
const text = { type: 'string' };
const boundedText = { type: 'string', maxLength: 10000 };
const ref = { $ref: '#/$defs/locator' };
const locatorObject = {
  type: 'object', additionalProperties: false,
  properties: {
    ref: { type: 'string', minLength: 1, description: 'Element ref from a recent DOM snapshot/read. It expires on navigation, removal, or lease changes.' },
    css: { type: 'string', minLength: 1 }, role: text, name: boundedText, text: boundedText,
    label: boundedText, placeholder: boundedText, testId: text, exact: { type: 'boolean', default: false },
    nth: { type: 'integer', minimum: -100000, maximum: 100000 },
    chain: { type: 'array', minItems: 1, maxItems: 16, items: ref, description: 'Successive descendant queries, evaluated from left to right. Open shadow roots are included.' },
    and: { type: 'array', minItems: 1, maxItems: 8, items: ref },
    or: { type: 'array', minItems: 1, maxItems: 8, items: ref },
    filter: { type: 'object', additionalProperties: false, properties: {
      text: boundedText, has: ref, hasNot: ref, visible: { type: 'boolean' }, enabled: { type: 'boolean' },
    } },
  },
  description: 'CSS string or semantic locator. Supplied criteria intersect. Actions require one match; nth is zero-based (negative indexes count from the end).',
};
const frame = { type: 'object', additionalProperties: false, properties: {
  frameId: { type: 'string', minLength: 1, description: 'ID returned by browser_frames. Re-list after navigation.' },
  selector: { type: 'string', minLength: 1, description: 'CSS selector of an iframe in the main document.' },
  path: { type: 'array', minItems: 1, maxItems: 16, items: ref, description: 'Iframe locators from the main document to the desired nested frame.' },
  sessionId: { type: 'string', description: 'Optional known child CDP session; must belong to this tab/frame.' },
} };
const point = { type: 'object', additionalProperties: false, properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x', 'y'] };
const defs = { locator: { oneOf: [{ type: 'string', minLength: 1 }, locatorObject] }, frame };

export const DOM_TOOL_OPERATIONS = Object.freeze({
  browser_dom_snapshot: 'dom.snapshot', browser_locator: 'dom.action',
  browser_wait: 'dom.wait', browser_frames: 'dom.frames',
});

export function domToolDefinitions({ tool, tabSchema }) {
  const withDefs = (properties, required = []) => ({ ...tabSchema(properties, required), $defs: defs });
  const target = { locator: ref, frame: { $ref: '#/$defs/frame' } };
  return [
    tool('browser_dom_snapshot', 'Read a compact DOM/ARIA-like snapshot with actionable document-scoped refs, including open shadow roots and visible frames. Continue a frozen result with nextCursor; stale documents are rejected.', withDefs({
      ...target, limit: { type: 'integer', minimum: 1, maximum: 1000, default: 120 },
      offset: { type: 'integer', minimum: 0, default: 0 }, cursor: { type: 'string' },
      maxText: { type: 'integer', minimum: 20, maximum: 4000, default: 240 },
      maxNodes: { type: 'integer', minimum: 1, maximum: 10000, default: 3000 },
      includeHidden: { type: 'boolean', default: false }, interactiveOnly: { type: 'boolean', default: false },
      includeFrames: { type: 'boolean', default: true, description: 'Include visible descendant frames for an unscoped document snapshot. A locator scopes the result to its own frame.' },
    }), true),
    tool('browser_locator', 'Resolve a CSS/semantic/ref locator, wait for actionability, then perform one action. Open shadow DOM and iframe paths are supported. Mutating input is never automatically replayed after dispatch; ambiguous matches and stale refs fail explicitly.', withDefs({
      ...target,
      action: { type: 'string', enum: ['click','dblclick','fill','type','press','pressSequentially','select','check','uncheck','setChecked','hover','scroll','drag','read','count'] },
      text, key: text, code: text, checked: { type: 'boolean' },
      button: { type: 'string', enum: ['left','right','middle'], default: 'left' },
      modifiers: { type: 'integer', minimum: 0, maximum: 15, description: 'CDP modifier mask: Alt=1, Control=2, Meta=4, Shift=8.' },
      durationMs: { type: 'integer', minimum: 0, maximum: 30000 },
      delayMs: { type: 'integer', minimum: 0, maximum: 1000, description: 'Delay between characters for pressSequentially.' },
      values: { type: 'array', minItems: 1, maxItems: 100, items: { oneOf: [text, { type: 'object', additionalProperties: false, properties: {
        value: text, label: text, index: { type: 'integer', minimum: 0 },
      }, anyOf: [{ required: ['value'] }, { required: ['label'] }, { required: ['index'] }] }] } },
      dx: { type: 'number' }, dy: { type: 'number' },
      path: { type: 'array', minItems: 1, maxItems: 256, items: point, description: 'Drag path in top-level viewport CSS pixels, following the source point.' },
      to: ref, toFrame: { $ref: '#/$defs/frame' },
      attribute: text, all: { type: 'boolean', default: false },
      maxText: { type: 'integer', minimum: 20, maximum: 65536, default: 240, description: 'Maximum characters per returned text/name/value/attribute. Truncation flags are explicit.' },
      limit: { type: 'integer', minimum: 1, maximum: 1000, default: 100 },
    }, ['locator','action'])),
    tool('browser_wait', 'Wait without repeating an action: element state, URL, load state, or observed network quiet. networkidle counts requests after monitoring starts and is not a guarantee of application readiness.', withDefs({
      ...target,
      state: { type: 'string', enum: ['attached','detached','visible','hidden','enabled','editable','url','load','domcontentloaded','networkidle'], default: 'visible' },
      url: text, match: { type: 'string', enum: ['exact','contains','glob'], default: 'exact' },
      pollMs: { type: 'integer', minimum: 20, maximum: 1000, default: 100 },
      idleMs: { type: 'integer', minimum: 100, maximum: 5000, default: 500 },
    }), true),
    tool('browser_frames', 'List the current frame tree, child CDP sessions and automation availability. Cross-origin OOPIFs are attached only within the owned tab.', withDefs({}), true),
  ];
}
