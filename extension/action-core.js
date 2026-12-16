// Self-contained: the page bundle embeds this factory, never extension APIs.
export function actionCore() {
  function checkTarget(operation, {disabled, readOnly, editable}) {
    if (disabled) throw Error('Element is disabled');
    if (operation === 'type' && (readOnly || editable === false)) throw Error('Element is not editable');
  }
  function plan(driver, operation, args) {
    if (operation === 'type') {
      if (typeof args.text !== 'string' || args.text.length > 8192 || [...args.text].length > 4096 ||
          [args.clear,args.submit].some(v => v !== undefined && typeof v !== 'boolean')) throw Error('Invalid text or flags');
      return {text: args.text, clear: args.clear !== false};
    }
    const masks = {left: 1, right: 2, middle: 4, back: 8, forward: 16};
    const button = args.button ?? 'left';
    if (operation !== 'click' || typeof button !== 'string' || !Object.hasOwn(masks, button)) throw Error('Unsupported mouse button.');
    if (driver === 'page' && button !== 'left') throw Error('Only left clicks are supported by the page driver');
    return {button, buttons: masks[button]};
  }
  function snapshot(nodes, totalNodes, eligible = totalNodes) {
    return {nodes, totalNodes, truncated: nodes.length < eligible};
  }
  function decide(expected, observed) {
    if (['tabId','documentId','revision'].some(k=>expected[k] !== observed[k])) return 'stale';
    if (observed.hits > 1) return 'needs_user';
    if (!observed.hits || !observed.same) return 'stale';
    return observed.blocked ? 'blocked' : 'applied';
  }
  function optionIndex(options,text) {
    const indices=options.map((o,i)=>o.disabled ? -1 : i).filter(i=>i>=0);
    for (const key of ['value','label']) {
      const hits=indices.filter(i=>options[i][key]===text);
      if (hits.length) return hits.length===1 ? hits[0] : -1;
    }
    return -1;
  }
  return {checkTarget, plan, snapshot, decide, optionIndex};
}
