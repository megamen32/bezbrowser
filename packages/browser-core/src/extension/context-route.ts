import type { Command, Point } from '../contract.js';
import type { Step } from './executor.js';
type Target = { type: string; id: string; tabId?: number | undefined };
type Tab = { incognito: boolean; id?: number | undefined };
export function authorizeTab(
  session: string,
  targetId: string,
  targets: readonly Target[],
  tabs: readonly Tab[],
  prior?: string,
) {
  if (!session || !targetId || (prior !== undefined && prior !== session)) return null;
  const found = targets.filter((t) => t.type === 'page' && t.id === targetId);
  const id = found[0]?.tabId;
  return found.length === 1 &&
    id !== undefined &&
    Number.isInteger(id) &&
    tabs.some((t) => t.incognito && t.id === id)
    ? id
    : null;
}

export type Request = Command | { name: 'browser_snapshot'; tabId: Command['tabId']; web?: boolean };
export type Ready = { nonce: string; point: Point; steps?: number | undefined };
export function nativePlan(command: Request, { point: { x, y, width, height }, steps }: Ready): Step[] {
  const key = (key: string): Step => ({ operation: 'key', args: { key } });
  switch (command.name) {
    case 'browser_snapshot':
      return [];
    case 'browser_click':
      return [{ operation: 'click', args: { x, y } }];
    case 'browser_type': {
      const { text, clear, submit } = command.args;
      if (typeof text !== 'string') throw Error('Missing input');
      const plan: Step[] =
        steps === undefined
          ? [{ operation: 'type', args: { text, clear: clear !== false } }]
          : [key('Home'), ...Array.from({ length: steps }, () => key('ArrowDown'))];
      if (submit) plan.push(key('Enter'));
      return plan;
    }
    case 'browser_key':
      if (!command.args.key) throw Error('Missing key');
      return [key(command.args.key)];
    case 'browser_scroll': {
      const { direction = 'down', pages = 1 } = command.args;
      const deltaX = (direction === 'left' ? -1 : direction === 'right' ? 1 : 0) * width * pages;
      const deltaY = (direction === 'up' ? -1 : direction === 'down' ? 1 : 0) * height * pages;
      return [
        {
          operation: 'cdp',
          args: { method: 'Input.dispatchMouseEvent', params: { type: 'mouseWheel', x, y, deltaX, deltaY } },
        },
      ];
    }
  }
}
