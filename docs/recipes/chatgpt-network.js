// bezbrowser page script for ChatGPT. Save it with world:"MAIN", runAt:"document_start" and
// scope:{leaseId} (see docs/PAGE-SCRIPTS.md). It watches the page's own
// POST /backend-api/conversation (or /backend-api/f/conversation) response and emits:
//   conversation {conversationId, startedAt}        as soon as the stream names the chat
//   done         {conversationId, reason, status}   once that stream ends
//   error        {status} | {message}               when the request fails
// It never makes a request of its own: it reads a clone of the response the page asked for.
(() => {
  const root = globalThis;
  if (root.__bezbrowserChatgptNetwork) return;
  Object.defineProperty(root, '__bezbrowserChatgptNetwork', { value: true });

  const PATH = /^\/backend-api\/(?:f\/)?conversation\/?$/;
  const ID = /"conversation_id"\s*:\s*"([^"\\]+)"/;
  const RANK = { stream_end: 0, message_stream_complete: 1, done: 2 };

  // Pure: is this fetch call a new ChatGPT answer request?
  const watched = (href, method, base) => {
    let url; try { url = new URL(href, base); } catch { return false; }
    return url.origin === new URL(base).origin && PATH.test(url.pathname) && String(method).toUpperCase() === 'POST';
  };
  // Pure: one SSE line -> next state and the events to emit.
  const scan = (state, line) => {
    const emits = [];
    let { conversationId, reason } = state;
    const match = conversationId ? null : ID.exec(line);
    if (match) { conversationId = match[1]; emits.push(['conversation', { conversationId, startedAt: state.startedAt }]); }
    const seen = /^data:\s*\[DONE\]/.test(line) ? 'done' : line.includes('"message_stream_complete"') ? 'message_stream_complete' : null;
    if (seen && RANK[seen] > RANK[reason]) reason = seen;
    return { state: { ...state, conversationId, reason }, emits };
  };

  async function follow(response, startedAt) {
    if (!response.ok) { bezbrowser.emit('error', { status: response.status }); return; }
    const reader = response.body?.getReader();
    if (!reader) return;
    const decoder = new TextDecoder();
    let state = { conversationId: null, reason: 'stream_end', startedAt }; let buffer = '';
    const feed = line => { const next = scan(state, line); state = next.state; for (const [name, data] of next.emits) bezbrowser.emit(name, data); };
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let cut;
        while ((cut = buffer.indexOf('\n')) >= 0) { feed(buffer.slice(0, cut)); buffer = buffer.slice(cut + 1); }
      }
      if (buffer) feed(buffer);
    } catch { state = { ...state, reason: 'aborted' }; }
    bezbrowser.emit('done', { conversationId: state.conversationId, reason: state.reason, status: response.status });
  }

  const original = root.fetch;
  if (typeof original !== 'function') return;
  root.fetch = function fetch(input, init) {
    const promise = original.apply(this, arguments);
    try {
      const href = typeof input === 'string' || input instanceof URL ? String(input) : input?.url;
      const method = init?.method ?? (typeof input === 'object' && input && 'method' in input ? input.method : 'GET');
      if (href && watched(href, method, location.href)) {
        const startedAt = Date.now();
        promise.then(response => { try { void follow(response.clone(), startedAt); } catch {} },
          error => bezbrowser.emit('error', { message: String(error?.message ?? error) }));
      }
    } catch {}
    return promise;
  };
})();
