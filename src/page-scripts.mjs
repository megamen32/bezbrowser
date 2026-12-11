import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { BrowserError, fail } from './leases.mjs';

const NAME = /^[a-z0-9._-]{1,64}$/;
const RUN_AT = new Set(['document_start', 'document_end', 'document_idle']);
const MATCH = /^(\*|http|https|file|ftp|urn):\/\/(\*|\*\.[^/*]+|[^/*]*)(\/.*)$/;
const MAX_CODE = 256 * 1024;
const MAX_EVENTS = 10_000;

// The scripts frame arrived after the first releases: runtimes that predate it treat any
// unknown frame type as a protocol error and drop the connection. They never announce a
// runtimeCodeVersion in their hello, so that field is the capability signal; a silent
// client keeps its connection and simply receives no script sync.
export const scriptsFrameSupported = connection =>
  typeof connection?.runtimeCodeVersion === 'string' && connection.runtimeCodeVersion.length > 0;

export function validMatchPattern(pattern) {
  if (pattern === '<all_urls>') return true;
  if (typeof pattern !== 'string') return false;
  const match = MATCH.exec(pattern);
  if (!match) return false;
  const [, scheme, host] = match;
  if (scheme === 'file') return host === '';
  if (!host || host.includes('..') || host.startsWith('*.') && host.length === 2) return false;
  const port = host.match(/:([^:]*)$/)?.[1];
  if (port !== undefined && port !== '*' && (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)) return false;
  return true;
}

function stringArray(value, name, { required = false } = {}) {
  if (!Array.isArray(value) || (required && value.length === 0) || value.some(item => typeof item !== 'string' || !item))
    fail('INVALID_SCRIPT', `${name} must be ${required ? 'a non-empty' : 'an'} array of strings.`);
  return [...new Set(value)];
}

function validate(input) {
  if (!NAME.test(input.name ?? '')) fail('INVALID_SCRIPT_NAME', 'Script name must match [a-z0-9._-]{1,64}.');
  if (typeof input.code !== 'string') fail('INVALID_SCRIPT', 'code must be a string.');
  if (Buffer.byteLength(input.code) > MAX_CODE) fail('SCRIPT_TOO_LARGE', 'Script code must not exceed 256 KB.');
  const matches = stringArray(input.matches, 'matches', { required: true });
  const excludeMatches = input.excludeMatches === undefined ? [] : stringArray(input.excludeMatches, 'excludeMatches');
  for (const pattern of [...matches, ...excludeMatches])
    if (!validMatchPattern(pattern)) fail('INVALID_MATCH_PATTERN', `Invalid Chrome match pattern: ${pattern}`, { pattern });
  const runAt = input.runAt ?? 'document_idle';
  if (!RUN_AT.has(runAt)) fail('INVALID_SCRIPT', 'runAt must be document_start, document_end, or document_idle.');
  const profiles = input.profiles === undefined ? ['*'] : stringArray(input.profiles, 'profiles', { required: true });
  let webhook;
  if (input.webhook !== undefined) {
    try { webhook = new URL(input.webhook); } catch { fail('INVALID_WEBHOOK', 'webhook must be an HTTPS or loopback HTTP URL.'); }
    if (webhook.protocol !== 'https:' && !(webhook.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(webhook.hostname)))
      fail('INVALID_WEBHOOK', 'webhook must be an HTTPS or loopback HTTP URL.');
    webhook = webhook.href;
  }
  return { name: input.name, code: input.code, matches, excludeMatches, runAt,
    allFrames: input.allFrames ?? false, profiles, ...(webhook ? { webhook } : {}), enabled: input.enabled ?? true };
}

const decode = row => row && ({ id: row.id, name: row.name, code: row.code, matches: JSON.parse(row.matches),
  excludeMatches: JSON.parse(row.exclude_matches), runAt: row.run_at, allFrames: Boolean(row.all_frames),
  profiles: JSON.parse(row.profiles), ...(row.webhook ? { webhook: row.webhook } : {}),
  enabled: Boolean(row.enabled), revision: row.revision, updatedAt: row.updated_at });
const withoutCode = script => { const { code, ...rest } = script; return rest; };

export class PageScriptStore {
  constructor(stateDir, { now = Date.now, fetch = globalThis.fetch } = {}) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    this.now = now; this.fetch = fetch; this.eventsLog = []; this.nextSeq = 0; this.waiters = new Set();
    this.db = new DatabaseSync(join(stateDir, 'browser.sqlite'));
    this.db.exec(`CREATE TABLE IF NOT EXISTS page_scripts (
      id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, code TEXT NOT NULL, matches TEXT NOT NULL,
      exclude_matches TEXT NOT NULL, run_at TEXT NOT NULL, all_frames INTEGER NOT NULL,
      profiles TEXT NOT NULL, webhook TEXT, enabled INTEGER NOT NULL, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL
    ); CREATE TABLE IF NOT EXISTS page_script_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
    INSERT OR IGNORE INTO page_script_meta(key,value) VALUES ('revision',0);`);
  }
  revision() { return this.db.prepare("SELECT value FROM page_script_meta WHERE key='revision'").get().value; }
  bump() { this.db.prepare("UPDATE page_script_meta SET value=value+1 WHERE key='revision'").run(); return this.revision(); }
  save(input) {
    const script = validate(input); const prior = this.db.prepare('SELECT id FROM page_scripts WHERE name=?').get(script.name);
    const revision = this.bump(); const updatedAt = this.now(); const id = prior?.id ?? randomUUID();
    this.db.prepare(`INSERT INTO page_scripts VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(name) DO UPDATE SET code=excluded.code,matches=excluded.matches,exclude_matches=excluded.exclude_matches,
      run_at=excluded.run_at,all_frames=excluded.all_frames,profiles=excluded.profiles,webhook=excluded.webhook,
      enabled=excluded.enabled,revision=excluded.revision,updated_at=excluded.updated_at`).run(
      id, script.name, script.code, JSON.stringify(script.matches), JSON.stringify(script.excludeMatches), script.runAt,
      Number(script.allFrames), JSON.stringify(script.profiles), script.webhook ?? null, Number(script.enabled), revision, updatedAt);
    return { script: withoutCode(this.get(script.name)), revision };
  }
  get(name) {
    const script = decode(this.db.prepare('SELECT * FROM page_scripts WHERE name=?').get(name));
    if (!script) fail('SCRIPT_NOT_FOUND', `No saved page script named ${name}.`);
    return script;
  }
  list() { return this.db.prepare('SELECT * FROM page_scripts ORDER BY name').all().map(row => {
    const script = decode(row); return { ...withoutCode(script), bytes: Buffer.byteLength(script.code) };
  }); }
  delete(name) {
    if (!NAME.test(name ?? '')) fail('INVALID_SCRIPT_NAME', 'Script name must match [a-z0-9._-]{1,64}.');
    if (!this.db.prepare('DELETE FROM page_scripts WHERE name=?').run(name).changes) fail('SCRIPT_NOT_FOUND', `No saved page script named ${name}.`);
    return { deleted: true, name, revision: this.bump() };
  }
  forBrowser({ browserId, browserLabel }) {
    return this.db.prepare('SELECT * FROM page_scripts WHERE enabled=1 ORDER BY name').all().map(decode)
      .filter(script => script.profiles.some(profile => profile === '*' || profile === browserId || profile === browserLabel));
  }
  appendEvent(event) {
    const { script, name, data, url, ts, tabId, frameId } = event.data ?? {};
    const item = { script, name, data, url, ...(Number.isSafeInteger(tabId) ? { tabId } : {}),
      ...(typeof frameId === 'string' || Number.isSafeInteger(frameId) ? { frameId } : {}), ts,
      seq: ++this.nextSeq, browserId: event.browserId };
    this.eventsLog.push(item); if (this.eventsLog.length > MAX_EVENTS) this.eventsLog.shift();
    for (const wake of this.waiters) wake(); this.waiters.clear();
    let savedScript; try { savedScript = this.get(item.script); } catch (error) { if (!(error instanceof BrowserError)) throw error; }
    if (savedScript?.webhook) void this.post(savedScript.webhook, item);
    return item;
  }
  async post(url, item) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const response = await this.fetch(url, { method: 'POST', headers: { 'content-type': 'application/json',
          'Idempotency-Key': `${item.browserId}:${item.seq}` }, body: JSON.stringify(item), redirect: 'error', signal: AbortSignal.timeout(5000) });
        if (response.ok) return;
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 100 * 2 ** attempt));
    }
  }
  select({ since = 0, script, name, browserId, limit = 100 }) {
    const events = this.eventsLog.filter(event => event.seq > since && (!script || event.script === script) &&
      (!name || event.name === name) && (!browserId || event.browserId === browserId)).slice(0, limit);
    return { events, next: events.at(-1)?.seq ?? Math.max(since, this.nextSeq) };
  }
  async events(options = {}) {
    const since = options.since ?? 0; const waitMs = options.waitMs ?? 0; const first = this.select({ ...options, since });
    if (first.events.length || !waitMs) return first;
    await new Promise(resolve => { const timer = setTimeout(() => { this.waiters.delete(wake); resolve(); }, waitMs);
      const wake = () => { clearTimeout(timer); resolve(); }; this.waiters.add(wake); });
    return this.select({ ...options, since });
  }
  close() { for (const wake of this.waiters) wake(); this.waiters.clear(); this.db.close(); }
}
