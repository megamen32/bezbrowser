// Runs in the document that will receive the input (including a CDP child target).
import type { Operation, Point } from '../contract.js';
type CursorState = {
  version: number;
  host: HTMLElement;
  surface: HTMLElement;
  pointer: HTMLElement;
  icon: SVGSVGElement;
  ring: HTMLElement;
  label: HTMLElement;
  timer?: number;
  removeTimer?: number;
  labelTimer?: number;
  frame?: number | undefined;
  pulse?: Animation;
  appearance?: Animation;
  targetX?: number;
  targetY?: number;
  x?: number;
  y?: number;
  tilt?: number;
};
export function cursorPoint(
  { x, y, width, height }: Point,
  box: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>,
) {
  if (
    ![x, y, width, height, box.left, box.top, box.width, box.height].every(Number.isFinite) ||
    Math.min(width, height, box.width, box.height) <= 0 ||
    x < 0 ||
    y < 0 ||
    x > width ||
    y > height
  )
    return null;
  return { x: box.left + (x * box.width) / width, y: box.top + (y * box.height) / height };
}

// Keep this function self-contained: cursorExpression serializes it into the page.
export function paintCursor(
  action: Operation | 'move' | 'clear',
  x: number | null = null,
  y: number | null = null,
) {
  const IDLE_MS = 60_000;
  const FADE_MS = 180;
  const stateKey = Symbol.for('bezbrowser.actionCursor');
  const cache = document as Document & { [stateKey]?: CursorState };
  let state = cache[stateKey];

  function dispose(previous: CursorState) {
    clearTimeout(previous.timer);
    clearTimeout(previous.removeTimer);
    clearTimeout(previous.labelTimer);
    if (previous.frame !== undefined) cancelAnimationFrame(previous.frame);
    previous.pulse?.cancel();
    previous.appearance?.cancel();
    previous.host.remove();
    if (cache[stateKey] === previous) delete cache[stateKey];
  }
  if (action === 'clear') {
    if (state) dispose(state);
    return true;
  }
  if (
    !document.documentElement ||
    document.visibilityState !== 'visible' ||
    !['move', 'click', 'type', 'scroll', 'key'].includes(action)
  )
    return false;

  // A page may replace its DOM, or an extension reload may leave the old overlay.
  if (state && (state.version !== 2 || !state.host.isConnected)) {
    dispose(state);
    state = undefined;
  }
  let target;
  if (x === null || y === null) {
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
    x ??= state?.targetX ?? 20;
    y ??= state?.targetY ?? 20;
  } else {
    target = document.elementFromPoint(x, y);
  }
  const parent =
    target?.closest(':modal, :popover-open') ?? document.fullscreenElement ?? document.documentElement;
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
  if (host.parentNode !== parent) parent.append(host);
  clearTimeout(state.timer);
  clearTimeout(state.removeTimer);
  surface.style.transition = reducedMotion ? 'none' : 'opacity ' + FADE_MS + 'ms ease-out';
  surface.style.opacity = '1';

  const render = (px: number, py: number, tilt = 0) => {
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
    if (state.frame !== undefined) cancelAnimationFrame(state.frame);
    state.frame = undefined;
    state.targetX = x;
    state.targetY = y;
    render(x, y);
  } else if (state.targetX !== x || state.targetY !== y) {
    // Retarget from the last painted position, not from the previous destination.
    // A mouseMoved -> mousePressed pair at the same point keeps its current flight.
    if (state.frame !== undefined) cancelAnimationFrame(state.frame);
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
    const frame = (now: number) => {
      if (!host.isConnected || cache[stateKey] !== state) {
        dispose(state);
        return;
      }
      const progress = Math.min(1, Math.max(0, (now - started) / duration));
      const eased = 1 - (1 - progress) ** 3;
      render(
        fromX + dx * eased,
        fromY + dy * eased,
        fromTilt * (1 - eased) + lean * Math.sin(Math.PI * progress),
      );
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
    } else {
      state.pulse = ring.animate(
        [
          { transform: 'scale(.4)', opacity: 0.9 },
          { transform: 'scale(2)', opacity: 0 },
        ],
        { duration: 480, easing: 'ease-out' },
      );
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
    if (reducedMotion) dispose(state);
    else state.removeTimer = setTimeout(() => dispose(state), FADE_MS);
  }, IDLE_MS);
  return true;
}

// The expression contains only an action and two coordinates. Text, keys and
// selectors never enter the visual indicator, including for password fields.
export function cursorExpression(method: string, params: { type: string; x?: number; y?: number }) {
  let action;
  let x = null;
  let y = null;
  if (
    method === 'Input.dispatchMouseEvent' &&
    ['mouseMoved', 'mousePressed', 'mouseWheel'].includes(params.type)
  ) {
    if (!Number.isFinite(params.x) || !Number.isFinite(params.y)) return;
    action = { mouseMoved: 'move', mousePressed: 'click', mouseWheel: 'scroll' }[params.type];
    x = params.x;
    y = params.y;
  } else if (method === 'Input.insertText') {
    action = 'type';
  } else if (method === 'Input.dispatchKeyEvent' && ['keyDown', 'rawKeyDown'].includes(params.type)) {
    action = 'key';
  } else return;
  return '(' + paintCursor.toString() + ')(' + [action, x, y].map((v) => JSON.stringify(v)).join(',') + ')';
}
