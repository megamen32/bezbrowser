import type { Scope, InputArgs, Status, Operation } from '../contract.js';
// Self-contained: the page bundle embeds this factory, never extension APIs.
export function actionCore() {
  function checkTarget(
    operation: Operation,
    { disabled, readOnly, editable }: { disabled: boolean; readOnly?: boolean; editable?: boolean },
  ) {
    if (disabled) throw Error('Element is disabled');
    if (operation === 'type' && (readOnly || editable === false)) throw Error('Element is not editable');
  }
  type Driver = 'page' | 'extension';
  function plan(driver: Driver, operation: 'type', args: InputArgs): { text: string; clear: boolean };
  function plan(driver: Driver, operation: 'click', args: InputArgs): { button: string; buttons: number };
  function plan(
    driver: Driver,
    operation: 'click' | 'type',
    args: InputArgs,
  ): { text: string; clear: boolean } | { button: string; buttons: number };
  function plan(driver: Driver, operation: 'click' | 'type', args: InputArgs) {
    if (operation === 'type') {
      if (
        typeof args.text !== 'string' ||
        args.text.length > 8192 ||
        [...args.text].length > 4096 ||
        [args.clear, args.submit].some((v) => v !== undefined && typeof v !== 'boolean')
      )
        throw Error('Invalid text or flags');
      return { text: args.text, clear: args.clear !== false };
    }
    const masks = { left: 1, right: 2, middle: 4, back: 8, forward: 16 };
    const button = args.button ?? 'left';
    if (operation !== 'click' || typeof button !== 'string' || !Object.hasOwn(masks, button))
      throw Error('Unsupported mouse button.');
    if (driver === 'page' && button !== 'left')
      throw Error('Only left clicks are supported by the page driver');
    return { button, buttons: masks[button as keyof typeof masks] };
  }
  function snapshot<T>(nodes: T[], totalNodes: number, eligible = totalNodes) {
    return { nodes, totalNodes, truncated: nodes.length < eligible };
  }
  function decide(
    expected: Scope,
    observed: Scope & { hits: number; same: boolean; blocked: boolean },
  ): Status {
    if (
      expected.tabId !== observed.tabId ||
      expected.documentId !== observed.documentId ||
      expected.revision !== observed.revision
    )
      return 'stale';
    if (observed.hits > 1) return 'needs_user';
    if (!observed.hits || !observed.same) return 'stale';
    return observed.blocked ? 'blocked' : 'applied';
  }
  function optionIndex(
    options: readonly { disabled: boolean; value: string; label: string }[],
    text: string,
  ) {
    const indices = options.map((o, i) => (o.disabled ? -1 : i)).filter((i) => i >= 0);
    for (const key of ['value', 'label'] as const) {
      const hits = indices.filter((i) => options[i]?.[key] === text);
      if (hits.length) return hits.length === 1 ? (hits[0] ?? -1) : -1;
    }
    return -1;
  }
  return { checkTarget, plan, snapshot, decide, optionIndex };
}
