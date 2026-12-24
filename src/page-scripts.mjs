import { openBrowserDb } from './browser-db.mjs';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { BrowserError, fail } from './leases.mjs';

const NAME = /^[a-z0-9._-]{1,64}$/;
const RUN_AT = new Set(['document_start', 'document_end', 'document_idle']);
const MATCH = /^(\*|http|https|file|ftp|urn):\/\/(\*|\*\.[^/*]+|[^/*]*)(\/.*)$/;
const MAX_CODE = 256 * 1024;
const MAX_EVENTS = 10_000;
const WORLDS = new Set(['USER_SCRIPT', 'MAIN']);

/** Pure: shape of a requested scope. Resolution against live leases happens in the service.
 * {leaseId, tabId} is a tab scope authorised by that lease; {leaseId} alone is a lease scope. */
export function scopeRequest(scope) {
  if (scope === undefined || scope === null) return undefined;
  if (typeof scope !== 'object' || Array.isArray(scope)) fail('INVALID_SCRIPT_SCOPE', 'scope must be {leaseId} or {tabId}.');
  const tabValid = Number.isSafeInteger(scope.tabId) && scope.tabId >= 0;
  if (scope.tabId !== undefined && !tabValid) fail('INVALID_SCRIPT_SCOPE', 'scope must be {leaseId} or {tabId}.');
  if (typeof scope.leaseId === 'string' && scope.leaseId) return { leaseId: scope.leaseId, ...(tabValid ? { tabId: scope.tabId } : {}) };
  if (tabValid) return { tabId: scope.tabId };
  fail('INVALID_SCRIPT_SCOPE', 'scope must be {leaseId} or {tabId}.');
}

/** Pure: the stored scope for a requested leaseId, given the caller's lease row (or none). A lease
 * scope stores its lease; a tab scope stores only the tab, and the lease just proves the caller
 * holds that tab. */
export function leaseScope(requested, row, principal) {
  if (!row || row.principal !== principal) fail('LEASE_REQUIRED', 'scope.leaseId must name a live lease you hold.');
  if (requested.tabId !== undefined && requested.tabId !== row.tab_id)
    fail('LEASE_REQUIRED', 'scope.leaseId must name a live lease on the scoped tab.');
  const tab = { browserId: row.browser_id, tabId: row.tab_id };
  return requested.tabId !== undefined ? tab : { leaseId: row.lease_id, ...tab };
}

/** Pure: does this extension runtime understand world and scope (0.7.0+)? An older runtime would
 * register a scoped script for the whole profile or run a MAIN script as USER_SCRIPT. */
export function understandsScriptScope(connection) {
  const match = /^(\d+)\.(\d+)\./.exec(connection?.runtimeCodeVersion ?? '');
  return Boolean(match) && (Number(match[1]) > 0 || Number(match[2]) >= 7);
}

/** Pure: is a saved script delivered to this browser right now? leaseLive(scope) reports
 * whether the scope's lease is still the tab's current lease. */
export function deliverable(script, connection, leaseLive = () => true) {
  const { browserId, browserLabel } = connection;
  if (!script.enabled) return false;
  if ((script.scope || script.world === 'MAIN') && !understandsScriptScope(connection)) return false;
  if (script.scope) return script.scope.browserId === browserId && (script.scope.leaseId === undefined || leaseLive(script.scope));
  return script.profiles.some(profile => profile === '*' || profile === browserId || profile === browserLabel);
}

/** Pure: a scoped script's events count only from its own tab (the CDP path is per tab anyway;
 * this also covers a tab whose scope changed between delivery and the event). */
/** Pure: an event counts as MAIN when either the emitting runtime or the saved script says MAIN:
 * page code can reach a MAIN script's emit, so the weaker label wins. */
export const eventWorld = (reported, saved) => reported === 'MAIN' || saved === 'MAIN' ? 'MAIN'
  : reported === 'USER_SCRIPT' || saved === 'USER_SCRIPT' ? 'USER_SCRIPT' : undefined;

export const eventAccepted = (script, item) => !script?.scope ||
  (script.scope.browserId === item.browserId && script.scope.tabId === item.tabId);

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
  const world = input.world ?? 'USER_SCRIPT';
  if (!WORLDS.has(world)) fail('INVALID_SCRIPT', 'world must be USER_SCRIPT or MAIN.');
  return { name: input.name, code: input.code, matches, excludeMatches, runAt, world,
    allFrames: input.allFrames ?? false, profiles, ...(webhook ? { webhook } : {}), enabled: input.enabled ?? true };
}

const decode = row => row && ({ id: row.id, name: row.name, code: row.code, matches: JSON.parse(row.matches),
  excludeMatches: JSON.parse(row.exclude_matches), runAt: row.run_at, allFrames: Boolean(row.all_frames),
  profiles: JSON.parse(row.profiles), ...(row.webhook ? { webhook: row.webhook } : {}),
  enabled: Boolean(row.enabled), world: row.world ?? 'USER_SCRIPT', ...(row.scope ? { scope: JSON.parse(row.scope) } : {}),
  revision: row.revision, updatedAt: row.updated_at });
const withoutCode = script => { const { code, ...rest } = script; return rest; };

export class PageScriptStore {
  constructor(stateDir, { now = Date.now, fetch = globalThis.fetch } = {}) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    this.now = now; this.fetch = fetch; this.eventsLog = []; this.nextSeq = 0; this.waiters = new Set();
    this.db = openBrowserDb(join(stateDir, 'browser.sqlite'));
    this.db.exec(`CREATE TABLE IF NOT EXISTS page_scripts (
      id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, code TEXT NOT NULL, matches TEXT NOT NULL,
      exclude_matches TEXT NOT NULL, run_at TEXT NOT NULL, all_frames INTEGER NOT NULL,
      profiles TEXT NOT NULL, webhook TEXT, enabled INTEGER NOT NULL, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL
    ); CREATE TABLE IF NOT EXISTS page_script_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
    INSERT OR IGNORE INTO page_script_meta(key,value) VALUES ('revision',0);`);
    const columns = this.db.prepare('PRAGMA table_info(page_scripts)').all().map(column => column.name);
    if (!columns.includes('world')) this.db.exec("ALTER TABLE page_scripts ADD COLUMN world TEXT NOT NULL DEFAULT 'USER_SCRIPT'");
    if (!columns.includes('scope')) this.db.exec('ALTER TABLE page_scripts ADD COLUMN scope TEXT');
  }
  revision() { return this.db.prepare("SELECT value FROM page_script_meta WHERE key='revision'").get().value; }
  bump() { this.db.prepare("UPDATE page_script_meta SET value=value+1 WHERE key='revision'").run(); return this.revision(); }
  /** resolveScope turns {leaseId}|{tabId} into {browserId, tabId, leaseId?} or throws. */
  save(input, { resolveScope = () => fail('INVALID_SCRIPT_SCOPE', 'Scoped scripts need a browser service.') } = {}) {
    const script = validate(input); const requested = scopeRequest(input.scope);
    const scope = requested ? resolveScope(requested) : null; const prior = this.db.prepare('SELECT id FROM page_scripts WHERE name=?').get(script.name);
    const revision = this.bump(); const updatedAt = this.now(); const id = prior?.id ?? randomUUID();
    this.db.prepare(`INSERT INTO page_scripts (id,name,code,matches,exclude_matches,run_at,all_frames,profiles,webhook,enabled,
      revision,updated_at,world,scope) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(name) DO UPDATE SET code=excluded.code,world=excluded.world,scope=excluded.scope,matches=excluded.matches,exclude_matches=excluded.exclude_matches,
      run_at=excluded.run_at,all_frames=excluded.all_frames,profiles=excluded.profiles,webhook=excluded.webhook,
      enabled=excluded.enabled,revision=excluded.revision,updated_at=excluded.updated_at`).run(
      id, script.name, script.code, JSON.stringify(script.matches), JSON.stringify(script.excludeMatches), script.runAt,
      Number(script.allFrames), JSON.stringify(script.profiles), script.webhook ?? null, Number(script.enabled), revision, updatedAt,
      script.world, scope ? JSON.stringify(scope) : null);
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
  forBrowser(connection, leaseLive) {
    return this.db.prepare('SELECT * FROM page_scripts WHERE enabled=1 ORDER BY name').all().map(decode)
      .filter(script => deliverable(script, connection, leaseLive));
  }
  appendEvent(event) {
    const { script, name, data, url, ts, tabId, frameId, world } = event.data ?? {};
    const item = { script, name, data, url, ...(Number.isSafeInteger(tabId) ? { tabId } : {}),
      ...(typeof frameId === 'string' || Number.isSafeInteger(frameId) ? { frameId } : {}), ts,
      seq: 0, browserId: event.browserId };
    let savedScript; try { savedScript = this.get(item.script); } catch (error) { if (!(error instanceof BrowserError)) throw error; }
    if (!eventAccepted(savedScript, item)) return null;
    item.seq = ++this.nextSeq; const labelled = eventWorld(world, savedScript?.world); if (labelled) item.world = labelled;
    this.eventsLog.push(item); if (this.eventsLog.length > MAX_EVENTS) this.eventsLog.shift();
    for (const wake of this.waiters) wake(); this.waiters.clear();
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
  select({ since = 0, script, name, browserId, tabId, limit = 100 }) {
    const events = this.eventsLog.filter(event => event.seq > since && (!script || event.script === script) &&
      (!name || event.name === name) && (!browserId || event.browserId === browserId) &&
      (tabId === undefined || event.tabId === tabId)).slice(0, limit);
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
