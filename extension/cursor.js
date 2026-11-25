// Runs in the document that will receive the input (including a CDP child target).
function paintCursor(action, x, y) {
  if (!document.documentElement || document.visibilityState !== 'visible') return false;
  const stateKey = Symbol.for('bezbrowser.actionCursor');
  let state = document[stateKey];
  let target;
  if (x === null) {
    target = document.activeElement;
    while (target?.shadowRoot?.activeElement) target = target.shadowRoot.activeElement;
    // A page shortcut can run without a focused control. Keep it by the previous
    // pointer if possible instead of pretending the document body is an input.
    if (target && target !== document.body && target !== document.documentElement) {
      const box = target.getBoundingClientRect();
      if (box.width && box.height) {
        x = (Math.max(0, box.left) + Math.min(innerWidth, box.right)) / 2;
        y = (Math.max(0, box.top) + Math.min(innerHeight, box.bottom)) / 2;
      }
    }
    x ??= state?.x ?? 20;
    y ??= state?.y ?? 20;
  } else {
    target = document.elementFromPoint(x, y);
  }
  const parent = target?.closest(':modal, :popover-open') ?? document.fullscreenElement ?? document.documentElement;
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!state?.host?.isConnected) {
    const host = document.createElement('div');
    host.setAttribute('aria-hidden', 'true');
    host.inert = true;
    host.style.cssText = 'all:initial!important;display:block!important;position:fixed!important;left:0!important;top:0!important;width:0!important;height:0!important;overflow:visible!important;pointer-events:none!important;z-index:2147483647!important;';
    const root = host.attachShadow({ mode: 'closed' });
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('viewBox', '0 0 24 30');
    icon.style.cssText = 'position:absolute;left:-2px;top:-2px;width:24px;height:30px;filter:drop-shadow(0 1px 2px #231147);';
    const arrow = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    arrow.setAttribute('d', 'M2 2 L21 15 L12 16 L16 25 L12 27 L8 17 L3 23 Z');
    arrow.setAttribute('fill', '#7447ec');
    arrow.setAttribute('stroke', 'white');
    arrow.setAttribute('stroke-width', '2');
    arrow.setAttribute('stroke-linejoin', 'round');
    icon.append(arrow);
    const ring = document.createElement('span');
    ring.style.cssText = 'position:absolute;left:-10px;top:-10px;width:16px;height:16px;border:2px solid #7952ee;border-radius:50%;box-shadow:0 0 0 1px white;';
    const label = document.createElement('span');
    label.style.cssText = 'position:absolute;white-space:nowrap;border:1px solid #fff;border-radius:6px;background:#49259b;color:#fff;padding:3px 7px;font:600 12px/16px system-ui,sans-serif;box-shadow:0 1px 4px #21174266;';
    root.append(ring, icon, label);
    state = { host, ring, label };
    document[stateKey] = state;
  }
  const { host, ring, label } = state;
  const existing = host.isConnected;
  if (host.parentNode !== parent) parent.append(host);
  x = Math.min(Math.max(x, 0), innerWidth - 1);
  y = Math.min(Math.max(y, 0), innerHeight - 1);
  host.style.setProperty('transition', existing && !reducedMotion ? 'transform 90ms ease-out' : 'none', 'important');
  host.style.setProperty('transform', 'translate(' + x + 'px,' + y + 'px)', 'important');
  label.style.left = x > innerWidth - 155 ? 'auto' : '16px';
  label.style.right = x > innerWidth - 155 ? '5px' : 'auto';
  label.style.top = y > innerHeight - 48 ? '-22px' : '20px';
  label.textContent = { move: 'bezbrowser', click: 'bezbrowser · Клик', type: 'bezbrowser · Ввод', key: 'bezbrowser · Клавиша' }[action];
  ring.style.display = action === 'move' ? 'none' : 'block';
  state.pulse?.cancel();
  if (action === 'click' && !reducedMotion) {
    state.pulse = ring.animate([{ transform: 'scale(.6)', opacity: 1 }, { transform: 'scale(2.2)', opacity: 0 }],
      { duration: 420, fill: 'forwards' });
  }
  state.x = x;
  state.y = y;
  clearTimeout(state.timer);
  state.timer = setTimeout(() => {
    host.remove();
    if (document[stateKey] === state) delete document[stateKey];
  }, 1200);
  return true;
}

// The expression contains only an action and two coordinates. Text, keys and
// selectors never enter the visual indicator, including for password fields.
export function cursorExpression(method, params) {
  let action;
  let x = null;
  let y = null;
  if (method === 'Input.dispatchMouseEvent' && ['mouseMoved', 'mousePressed'].includes(params.type)) {
    if (!Number.isFinite(params.x) || !Number.isFinite(params.y)) return;
    action = params.type === 'mousePressed' ? 'click' : 'move';
    x = params.x;
    y = params.y;
  } else if (method === 'Input.insertText') {
    action = 'type';
  } else if (method === 'Input.dispatchKeyEvent' && ['keyDown', 'rawKeyDown'].includes(params.type)) {
    action = 'key';
  } else return;
  return '(' + paintCursor.toString() + ')(' + [action, x, y].map(v => JSON.stringify(v)).join(',') + ')';
}
