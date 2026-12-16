export type Step =
  | { operation: 'key'; args: { key: string } }
  | { operation: 'type'; args: { text: string; clear: boolean } }
  | { operation: 'click'; args: { x: number; y: number } }
  | {
      operation: 'cdp';
      args: {
        method: 'Input.dispatchMouseEvent';
        params: { type: 'mouseWheel'; x: number; y: number; deltaX: number; deltaY: number };
      };
    };
type Lease = Readonly<{ tabId: number; leaseId: string; fence: number; expiresAt: number }>;
type Connection = { readonly epoch: string };
export function createExecutor(options: {
  chrome: typeof chrome;
  projectCursor: boolean;
  emulateFocus: boolean;
}): {
  createConnection(epoch: string, active: () => boolean): Connection;
  updateLease(connection: Connection, lease: Lease): boolean;
  execute(
    cmd: {
      id: string;
      epoch: string;
      lease: Lease;
      operation: Step['operation'];
      args: Step['args'] & { tabId: number };
      deadline: number;
    },
    connection: Connection,
  ): Promise<unknown>;
};
