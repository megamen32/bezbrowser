export type Ref = string & { readonly __kind: 'ref' };
export type DocumentId = string & { readonly __kind: 'document' };
export type TabId = number | (string & { readonly __kind: 'tab' });
export type Scope = Readonly<{ tabId: TabId; documentId: DocumentId; revision: number }>;
export type Operation = 'type' | 'click' | 'scroll' | 'key';
export type Status =
  | 'applied'
  | 'verified'
  | 'needs_user'
  | 'stale'
  | 'unsupported'
  | 'blocked'
  | 'unknown'
  | 'failed';
export type InputArgs = Readonly<{
  ref?: Ref;
  name?: string;
  role?: string;
  container?: string;
  selector?: string;
  button?: string;
  key?: string;
  text?: string;
  clear?: boolean;
  submit?: boolean;
  direction?: 'up' | 'down' | 'left' | 'right';
  pages?: number;
  x?: number;
  y?: number;
}>;
export type Command = Scope &
  Readonly<{ operationId: string }> &
  {
    [K in Operation]: Readonly<{
      name: `browser_${K}`;
      args: InputArgs & (K extends 'type' ? { text: string } : K extends 'key' ? { key: string } : unknown);
    }>;
  }[Operation];
export type Point = Readonly<{ x: number; y: number; width: number; height: number }>;
export type Cursor = Point &
  Readonly<{ action: Operation; documentId: DocumentId; tabId: TabId; operationId: string; seq: number }>;
export type Outcome = Readonly<{ status: Status; operationId?: string; replayed?: boolean; reason?: string }>;
export type CatalogHost = {
  read(query?: string): string;
  act?: (steps: { id: number; value: string | boolean | null }[]) => Promise<string>;
  target?: (id: number) => { el: HTMLElement; selector: string; label: string };
  input?: {
    scope: () => Scope;
    execute: (command: Command) => Promise<Outcome>;
    approve: (message: string) => Promise<void>;
    record: (name: string, verified: boolean) => void;
  };
  attach?: (id: number) => Promise<string>;
};
export type CatalogTool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run: (validated: Record<string, unknown>) => string | Promise<string>;
};
export type Catalog = (host: CatalogHost, limit: number) => CatalogTool[];
