const DEFAULT_MAX_FRAME_BYTES = 8 * 1024 * 1024;

/** CDP's private pipe transport: UTF-8 JSON messages terminated by a NUL byte. */
export class NativeCdpPipe {
  constructor(readable, writable, { timeoutMs = 15_000, maxFrameBytes = DEFAULT_MAX_FRAME_BYTES } = {}) {
    if (!readable?.on || !writable?.write) throw new Error('Owned browser CDP pipes are unavailable.');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1
      || !Number.isSafeInteger(maxFrameBytes) || maxFrameBytes < 1)
      throw new Error('Invalid owned browser CDP pipe limits.');
    this.readable = readable;
    this.writable = writable;
    this.timeoutMs = timeoutMs;
    this.maxFrameBytes = maxFrameBytes;
    this.sequence = 0;
    this.pending = new Map();
    this.buffer = Buffer.alloc(0);
    this.closedError = null;
    readable.on('data', chunk => this.receive(Buffer.from(chunk)));
    readable.once('end', () => this.close(new Error('Owned browser CDP pipe ended.')));
    readable.once('close', () => this.close(new Error('Owned browser CDP pipe closed.')));
    readable.on('error', () => this.close(new Error('Owned browser CDP read pipe failed.')));
    writable.on('error', () => this.close(new Error('Owned browser CDP write pipe failed.')));
    writable.once('close', () => this.close(new Error('Owned browser CDP write pipe closed.')));
  }

  receive(chunk) {
    if (this.closedError) return;
    let start = 0;
    for (;;) {
      const end = chunk.indexOf(0, start);
      const part = chunk.subarray(start, end === -1 ? chunk.length : end);
      if (this.buffer.length + part.length > this.maxFrameBytes) {
        this.close(new Error('Owned browser CDP frame exceeds its byte limit.'));
        return;
      }
      if (part.length) this.buffer = this.buffer.length ? Buffer.concat([this.buffer, part]) : Buffer.from(part);
      if (end === -1) return;
      const frame = this.buffer;
      this.buffer = Buffer.alloc(0);
      if (frame.length) {
        let message;
        try {
          message = JSON.parse(frame.toString('utf8'));
          if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('Invalid CDP object.');
        } catch {
          this.close(new Error('Owned browser CDP pipe returned invalid JSON.'));
          return;
        }
        const pending = this.pending.get(message.id);
        if (pending) {
          this.pending.delete(message.id);
          clearTimeout(pending.timer);
          if (message.error) pending.reject(new Error('Native CDP ' + pending.method + ': ' + message.error.message));
          else pending.resolve(message.result);
        }
      }
      if (this.closedError) return;
      start = end + 1;
    }
  }

  call(method, params = {}, sessionId) {
    if (this.closedError) return Promise.reject(this.closedError);
    if (this.pending.size >= 64) return Promise.reject(new Error('Too many owned browser CDP requests.'));
    const id = ++this.sequence;
    const frame = Buffer.from(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
    if (frame.length - 1 > this.maxFrameBytes) return Promise.reject(new Error('Owned browser CDP request exceeds its byte limit.'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Native CDP timed out: ' + method));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.writable.write(frame, error => {
          if (error) this.close(new Error('Owned browser CDP write pipe failed.'));
        });
      } catch {
        this.close(new Error('Owned browser CDP write pipe failed.'));
      }
    });
  }

  close(error = new Error('Native factory finished.')) {
    if (this.closedError) return;
    this.closedError = error;
    this.buffer = Buffer.alloc(0);
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
    this.readable.destroy();
    this.writable.destroy();
  }
}
