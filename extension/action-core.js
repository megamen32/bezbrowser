// Self-contained: the page bundle embeds this factory, never extension APIs.
export function actionCore() {
  function checkTarget(operation, {disabled, readOnly, editable}) {
    if (disabled) throw Error('Element is disabled');
    if (operation === 'type' && (readOnly || editable === false)) throw Error('Element is not editable');
  }
  function plan(driver, operation, args) {
    if (operation === 'type') {
      if (typeof args.text !== 'string' || (driver === 'page' && args.text.length > 4096)) throw Error('Invalid text');
      return {text: args.text, clear: Boolean(args.clear)};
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
  return {checkTarget, plan, snapshot};
}
