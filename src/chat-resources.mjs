import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';

export const CHAT_RESOURCE_PREFIX = 'bezbrowser://chat/inbox/';
const ID = /^[\w.-]{1,128}$/;
const MAX_INBOX_BYTES = 48 * 1024;

export function chatResourceUri(browserId) {
  if (!ID.test(browserId ?? '')) throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid browserId');
  return `${CHAT_RESOURCE_PREFIX}${browserId}`;
}

export function chatResourceBrowserId(uri) {
  if (typeof uri !== 'string' || !uri.startsWith(CHAT_RESOURCE_PREFIX)
    || !ID.test(uri.slice(CHAT_RESOURCE_PREFIX.length))) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams,
      'Expected an exact bezbrowser://chat/inbox/<browserId> resource URI');
  }
  return uri.slice(CHAT_RESOURCE_PREFIX.length);
}

const integer = value => Number.isSafeInteger(value) && value >= 0;
export const validChatRevision = value => value && typeof value === 'object'
  && typeof value.queueId === 'string' && ID.test(value.queueId) && integer(value.revision);

/** Treat extension data as input, not as the public resource representation.
 * Queue metadata stays small even when messages contain pages and attachments. */
export function projectChatInbox(value, browserId) {
  const invalid = () => { throw new ProtocolError(-32603, 'Invalid chat inbox from extension', { code: 'INVALID_CHAT_INBOX' }); };
  if (!validChatRevision(value) || value.schemaVersion !== 1 || !Array.isArray(value.requests)
    || value.requests.length > 100 || value.pending !== value.requests.length || value.total !== value.pending) invalid();
  const seen = new Set();
  const requests = value.requests.map(item => {
    if (!item || typeof item !== 'object' || !ID.test(item.messageId ?? '') || !ID.test(item.conversationId ?? '')
      || typeof item.messageId !== 'string' || typeof item.conversationId !== 'string'
      || !integer(item.tabId) || !integer(item.createdAt) || item.status !== 'pending' || seen.has(item.messageId)) invalid();
    seen.add(item.messageId);
    return { messageId: item.messageId, conversationId: item.conversationId, tabId: item.tabId,
      status: 'pending', createdAt: item.createdAt };
  });
  const result = { schemaVersion: 1, browserId, queueId: value.queueId, revision: value.revision,
    pending: requests.length, total: requests.length, requests };
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_INBOX_BYTES) invalid();
  return result;
}

/** No queue cache, sampling loop or independent credential store. The browser
 * owns the durable state; an offline browser is an error, never an empty inbox. */
export function createChatResources({ bridge, requestTimeoutMs = 60000 }) {
  return {
    validate(uri) { return chatResourceBrowserId(uri); },
    list({ cursor } = {}) {
      if (cursor !== undefined && (typeof cursor !== 'string' || !ID.test(cursor))) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid resource cursor');
      }
      const ids = bridge.list().map(item => item.browserId).filter(id => ID.test(id))
        .sort().filter(id => cursor === undefined || id > cursor);
      const page = ids.slice(0, 100);
      return { resources: page.map(id => ({ uri: chatResourceUri(id), name: `Chat inbox: ${id}`,
        mimeType: 'application/json', description: 'Pending agent chat request metadata; content is read after claim through browser_chat.' })),
      ...(ids.length > page.length ? { nextCursor: page.at(-1) } : {}) };
    },
    templates() {
      return { resourceTemplates: [{ uriTemplate: `${CHAT_RESOURCE_PREFIX}{browserId}`, name: 'Chat inbox',
        mimeType: 'application/json', description: 'Durable pending chat metadata for one browser/profile identity.' }] };
    },
    async read(uri, { principal = 'owner', signal } = {}) {
      const browserId = chatResourceBrowserId(uri);
      try {
        // Read-only, no durable command receipt and no browser tab lease needed.
        const value = await bridge.command({ browserId, operation: 'chat.inbox', args: { agentId: principal },
          principal, signal, timeoutMs: requestTimeoutMs, recordReceipt: false });
        const text = JSON.stringify(projectChatInbox(value, browserId));
        return { contents: [{ uri, mimeType: 'application/json', text }] };
      } catch (error) {
        if (error instanceof ProtocolError) throw error;
        throw new ProtocolError(-32603, error.message ?? 'Cannot read browser chat inbox',
          { code: error.code ?? 'CHAT_READ_FAILED', browserId });
      }
    },
    subscribe(listener) {
      const connection = value => {
        if (!ID.test(value?.browserId ?? '')) return;
        listener({ kind: 'resources_list_changed' });
        listener({ kind: 'resource_updated', uri: chatResourceUri(value.browserId) });
      };
      const changed = event => {
        if (event.event === 'chat.changed' && ID.test(event.browserId ?? '') && validChatRevision(event.data)) {
          listener({ kind: 'resource_updated', uri: chatResourceUri(event.browserId) });
        }
      };
      bridge.on('connected', connection);
      bridge.on('disconnected', connection);
      bridge.on('browserEvent', changed);
      return () => {
        bridge.off('connected', connection);
        bridge.off('disconnected', connection);
        bridge.off('browserEvent', changed);
      };
    },
  };
}
