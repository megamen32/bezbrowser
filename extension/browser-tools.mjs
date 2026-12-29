import {domToolDefinitions} from './dom-tools.mjs';
import {featureToolDefinitions} from './feature-tools.mjs';
import {contentToolDefinitions} from './content-tools.mjs';
import {controlToolDefinitions} from './control-tools.mjs';

const browserProperty = { browserId: { type: 'string', description: 'Exact browser/profile ID from browser_status. Optional only when exactly one browser is connected.' } };
const sessionIdProperty = { type: 'string', minLength: 1, maxLength: 256,
  description: 'Session for tab leases. Reuse the sessionId returned by the first claim or create through a shared gateway. On list, supply it to see only this session’s live tabs.' };
const leaseProperties = { ...browserProperty,
  tabId: { type: 'integer', minimum: 0, description: 'Exact tab ID returned by browser_tabs.' },
  leaseId: { type: 'string', description: 'Optional for tab actions. Reuse the selected tab even if its coordination label is stale or missing. Never create a replacement just because of a lease.' },
  requestId: { type: 'string', description: 'Optional stable idempotency key. Reusing it does not replay an uncertain command.' },
  timeoutMs: { type: 'integer', minimum: 1, description: 'Execution deadline in milliseconds.' },
};
const expectedHosts = { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 },
  description: 'Type only while the tab shows one of these hosts or a subdomain; otherwise SITE_MISMATCH and nothing is typed. The gptadmin hub sets it for a saved password.' };
const schema = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const tabSchema = (properties = {}, required = []) => schema({ ...leaseProperties, ...properties }, ['tabId', ...required]);
const tool = (name, description, inputSchema, readOnly = false) => ({ name, description, inputSchema,
  annotations: { readOnlyHint: readOnly, openWorldHint: true, idempotentHint: readOnly } });

export const extensionUpdateHint = 'browser_extensions action:"update" updates BezBrowser itself on demand, separate from scheduled GitHub updates. '
  + 'For extension-only reload use a local package, native executor and managed unpacked profile. BezBrowser needs a connected bridge; other extensions need running macOS Chrome, an unlocked session, developer Reload and Automation access. '
  + 'After reconnect check action:"status" with the original requestId and verify the new BezBrowser version and changed boot ID.';

export const definitions = [
  tool('browser_script_save', 'Save a page script and return its metadata and revision. Unscoped scripts use chrome.userScripts when “Allow User Scripts” is on, else the CDP path in leased tabs. world:"MAIN" runs in the page’s own JS realm (sees its fetch/XHR). scope binds the script to one tab or one lease: it runs only there, through the tab’s debugger session, survives reloads and stops when the lease ends (code already running in the open document keeps running until it navigates; its events are dropped). A lease-scoped save tries to install the script in the tab at once: check armed — true means installed, false comes with armError and the script installs on the next action in that tab; disabled scripts are not armed.', schema({
    ...browserProperty,
    world: { type: 'string', enum: ['USER_SCRIPT', 'MAIN'], description: 'Execution world. Default USER_SCRIPT. MAIN shares globals with the page.' },
    scope: { type: 'object', additionalProperties: false, properties: { leaseId: { type: 'string', minLength: 1 }, tabId: { type: 'integer', minimum: 0 } },
      description: 'Bind to {leaseId} (a live lease you hold) or {tabId} (in browserId). profiles is ignored for scoped scripts.' },
    name: { type: 'string', pattern: '^[a-z0-9._-]{1,64}$' }, code: { type: 'string', maxLength: 262144 },
    matches: { type: 'array', minItems: 1, items: { type: 'string' } }, excludeMatches: { type: 'array', items: { type: 'string' } },
    runAt: { type: 'string', enum: ['document_start','document_end','document_idle'] }, allFrames: { type: 'boolean' },
    profiles: { type: 'array', minItems: 1, items: { type: 'string' } }, webhook: { type: 'string' }, enabled: { type: 'boolean' },
  }, ['name','code','matches'])),
  tool('browser_script_list', 'List saved page scripts without source code, including delivery status.', schema(), true),
  tool('browser_script_get', 'Get one saved page script including source code.', schema({ name: { type: 'string' } }, ['name']), true),
  tool('browser_script_delete', 'Delete one saved page script and return its new revision.', schema({ name: { type: 'string' } }, ['name'])),
  tool('browser_script_run', 'Run saved or inline JavaScript once in an owned tab and return its evaluation result.', tabSchema({
    name: { type: 'string' }, code: { type: 'string', maxLength: 262144 },
  })),
  tool('browser_script_events', 'Read or long-poll emitted page-script events and return events plus the next cursor.', schema({
    since: { type: 'integer', minimum: 0 }, script: { type: 'string' }, name: { type: 'string' }, browserId: { type: 'string' }, tabId: { type: 'integer', minimum: 0 },
    waitMs: { type: 'integer', minimum: 0, maximum: 60000 }, limit: { type: 'integer', minimum: 1, maximum: 500 },
  }), true),
  tool('browser_status', 'List connected bezbrowser extensions and current leases. Does not connect through Chrome autoConnect.', schema(), true),
  tool('browser_events_wait_many', 'Wait concurrently for events in up to 32 tabs. Arm browser_events on each tab before the action; supply its cursor and lease. Returns independent event, timeout or error outcomes. One bounded wait does not claim another owner’s tab.', schema({
    ...browserProperty,
    tabs: {type:'array',minItems:1,maxItems:32,items:schema({tabId:{type:'integer',minimum:0},leaseId:{type:'string'},cursor:{type:'integer',minimum:0},epoch:{type:'string'},generation:{type:'string'}},['tabId','cursor'])},
    methods:{type:'array',minItems:1,maxItems:32,items:{type:'string',minLength:1,maxLength:128}},
    domains:{type:'array',maxItems:4,uniqueItems:true,items:{type:'string',enum:['Page','Runtime','Log','Network']}},
    waitMs:{type:'integer',minimum:1,maximum:29000,default:5000},
  },['tabs','methods']), true),
  tool('browser_tabs', 'List, create, update or close tabs. Prefer the existing tab. Lease labels are hints for agents sharing access.', schema({
    ...leaseProperties, action: { type: 'string', enum: ['list', 'create', 'update', 'close'], default: 'list' },
    url: { type: 'string' }, active: { type: 'boolean', default: false }, windowId: { type: 'integer' },
    sessionId: sessionIdProperty,
    owner: { type: 'string', description: 'Optional human-readable agent/run label for the tab group and lease.' },
    update: { type: 'object', additionalProperties: true }, ttlMs: { type: 'integer', minimum: 1000 },
  })),
  tool('browser_tab_claim', 'Mark an existing tab for coordination. Optional for ordinary actions. Reuse the tab rather than opening a duplicate.', schema({
    ...browserProperty, tabId: { type: 'integer', minimum: 0 }, leaseId: { type: 'string' },
    expectedRoute: schema({ windowId: { type: 'integer', minimum: 0 }, routeKey: { type: 'string', pattern: '^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,127}$' } }, ['windowId', 'routeKey']),
    sessionId: sessionIdProperty, owner: { type: 'string' }, ttlMs: { type: 'integer', minimum: 1000 }, force: { type: 'boolean', default: false },
    timeoutMs: { type: 'integer', minimum: 1, description: 'Total waiting deadline, including profile admission and tab verification.' },
  }, ['tabId'])),
  tool('browser_tab_label_set', 'Bind an immutable route key to an explicitly leased tab.', schema({ ...browserProperty,
    tabId: { type: 'integer', minimum: 0 }, windowId: { type: 'integer', minimum: 0 }, leaseId: { type: 'string', minLength: 1 },
    routeKey: { type: 'string', pattern: '^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,127}$' } }, ['tabId', 'windowId', 'leaseId', 'routeKey'])),
  tool('browser_tab_release', 'Release the exact current tab lease. Does not implicitly close any tab.', tabSchema()),
  tool('browser_tab_history', 'Read the durable lease history: whether a tab was ever under a lease, who held it, and its last lease status (it survives release and daemon restarts). Omit tabId to list every tab with history.', schema({
    ...browserProperty, tabId: { type: 'integer', minimum: 0 } }), true),
  tool('browser_snapshot', 'Read the owned tab accessibility tree and document context.', tabSchema(), true),
  tool('browser_highlight', 'Temporarily highlight a CSS selector in the owned tab main document without scrolling or clicking.', tabSchema({
    selector: { type: 'string', minLength: 1 }, durationMs: { type: 'integer', minimum: 100, maximum: 10000, default: 3000 },
  }, ['selector'])),
  tool('browser_scroll', 'Scroll a CSS selector in the owned tab main document into view without clicking or focusing it.', tabSchema({
    selector: { type: 'string', minLength: 1 },
  }, ['selector'])),
  tool('browser_selection', 'Read the selected text in the owned tab main document, including focused text inputs and textareas (excluding passwords).', tabSchema(), true),
  tool('browser_screenshot', 'Capture the owned tab through CDP, including background tabs.', tabSchema({
    format: { type: 'string', enum: ['png', 'jpeg', 'webp'], default: 'png' }, quality: { type: 'integer', minimum: 0, maximum: 100 }, fullPage: { type: 'boolean' },
    clip: schema({x:{type:'number',minimum:0},y:{type:'number',minimum:0},width:{type:'number',exclusiveMinimum:0},height:{type:'number',exclusiveMinimum:0},scale:{type:'number',exclusiveMinimum:0,maximum:4}},['x','y','width','height']),
    scale: {type:'string',enum:['device','css'],default:'device'},
  }), true),
  tool('browser_navigate', 'Navigate the owned tab to an explicitly supplied URL.', tabSchema({ url: { type: 'string' } }, ['url'])),
  tool('browser_evaluate', 'Evaluate JavaScript in the owned page through Runtime.evaluate. No product-level action denylist.', tabSchema({
    expression: { type: 'string' }, awaitPromise: { type: 'boolean', default: true },
  }, ['expression'])),
  tool('browser_click', 'Click a CSS selector or viewport coordinates in the owned tab.', tabSchema({
    selector: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' }, button: { type: 'string', enum: ['left','right','middle'], default: 'left' },
  })),
  tool('browser_type', 'Insert text into the owned page. submit:true attempts submission; provide confirmationSelector to verify a new matching page element contains the submitted text. submitted:false means acceptance was not confirmed. Reuse requestId on retries.', tabSchema({
    text: { type: 'string' }, selector: { type: 'string' }, clear: { type: 'boolean', default: false },
    submit: { type: 'boolean', default: false, description: 'Submit after typing: the form\'s submit button, else Enter.' },
    confirmationSelector: { type: 'string', minLength: 1, description: 'Page elements representing accepted messages. A new matching element containing the submitted text confirms acceptance.' },
    expectedHosts,
  }, ['text'])),
  tool('browser_key', 'Dispatch a keyboard key (Enter, Tab, Escape, ctrl+a, ...) to the owned tab, optionally focusing a CSS selector first.', tabSchema({
    key: { type: 'string' }, selector: { type: 'string', description: 'Focus this element before the key.' },
    code: { type: 'string' }, modifiers: { type: 'integer', minimum: 0 },
  }, ['key'])),
  tool('browser_login', 'Fill a login form without the password passing through you. Default: Chrome fills the password it already saved for this site (trusted click on the field, then the saved-account suggestion). If Chrome has none, ask the human with gptadmin secret_request and pass password as {"$secret":"<secret_ref>"}: the hub substitutes it, and it is never returned or stored. Returns only whether the fields hold a value.', tabSchema({
    username: { type: 'string', description: 'Login to type into the username field. Omit to keep what Chrome or the page filled.' },
    password: { type: 'string', description: 'Only as {"$secret":"<secret_ref>"} through the gptadmin hub. Omit to use the password Chrome saved.' },
    usernameSelector: { type: 'string', description: 'CSS selector of the username field. Default: the text/email field before the password field in its form.' },
    passwordSelector: { type: 'string', description: 'CSS selector of the password field. Default: the first visible input[type=password].' },
    submit: { type: 'boolean', default: false, description: 'Submit the form once filled.' },
    expectedHosts,
  })),
  tool('browser_cdp', 'Send a CDP method supported by Chrome debugger to the owned tab or its flat child session. Chrome determines supported domains.', tabSchema({
    method: { type: 'string' }, params: { type: 'object', additionalProperties: true }, sessionId: { type: 'string' },
  }, ['method'])),
  tool('browser_extensions', 'Manage extensions with per-profile receipts. install loads an unpacked folder, ZIP or CRX through the open Chrome on macOS and Linux X11, and a Web Store extension on macOS: no restart, tabs stay, agents\' tab leases do not block it, Developer mode is switched on by itself; profile:"*" takes every profile. Never ask the owner to drag folders. If macOS withholds a permission, the error names the exact program and switch. A restart that would close other profiles of the same user-data directory requires confirmRestart:true. ' + extensionUpdateHint, schema({
    ...browserProperty, profile: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'Profile name, directory, profileId, browserId, * or an array of selectors.' },
    profileId: { type: 'string', description: 'Exact native profile ID from browser_profiles, including offline profiles.' },
    action: { type: 'string', enum: ['list','get','enable','disable','uninstall','install','update','reload','connect','bootstrap','status','fleet_update'] },
    extensionId: { type: 'string' },
    profileIds: { type: 'array', items: { type: 'string' }, description: 'Profile selectors for fleet_update or one-call multi-profile operations.' },
    updateMode: { type: 'string', enum: ['files', 'restart'], description: 'For update/fleet_update, a local file or directory defaults to files and reloads only the target extension. Use restart to select the full browser lifecycle.' },
    autoConnect: { type: 'boolean', default: true, description: 'For fleet_update, open profiles whose update finished without a live browser connection and re-check the extension.' },
    verificationTimeoutMs: { type: 'integer', minimum: 1, description: 'How long live extension verification may wait. fleet_update defaults to a short update check before auto-connect.' },
    source: { oneOf: [{ type: 'string', minLength: 1 }, schema({ query: { type: 'string', minLength: 1 } }, ['query'])],
      description: 'Unpacked directory or CRX/ZIP file on the browser host, HTTPS package URL, Chrome Web Store URL/ID, or a query that must resolve to one verified match.' },
    force: { type: 'boolean', default: false, description: 'Allow the requested native operation despite other agents owning leases in affected profiles.' },
    requestId: { type: 'string', maxLength: 256, description: 'Stable native operation key; required when action is status.' },
    recoverStale: { type: 'boolean', default: false, description: 'For status, recover an owner-dead pre-mutation native receipt after checking its durable phase and lock.' },
    timeoutMs: { type: 'integer', minimum: 1, description: 'Waiting deadline. A native mutation already accepted continues independently of request cancellation.' },
    lifecycle: { type: 'string', enum: ['restart', 'ui'], description: 'Omit it. restart closes and reopens the whole browser; Chrome 159 and later refuses such an install in its default data directory.' },
    confirmRestart: { type: 'boolean', default: false,
      description: 'Confirm a restart-lifecycle mutation may close the whole shared browser process, including the open windows of every other Chrome profile of the same user-data directory. Without it such a mutation is refused.' },
  }, ['action'])),
  tool('browser_profiles', 'List native profile bindings and connected browsers. An optional native executor is required only for install/update/reload; direct remote WSS browser control remains independent. probe verifies the configured physical host, user and profile.', schema({
    ...browserProperty, profileId: { type: 'string' },
    action: { type: 'string', enum: ['list','probe'], default: 'list' }, timeoutMs: { type: 'integer', minimum: 1 },
  }), true),
  tool('browser_extension_search', 'Find Chrome Web Store extension candidates by name. Returns verified IDs and URLs; does not choose an ambiguous name or require a local browser executor.', schema({
    query: { type: 'string', minLength: 1 }, limit: { type: 'integer', minimum: 1, maximum: 20 },
  }, ['query']), true),
  tool('browser_command_status', 'Read a durable execution receipt. An unknown outcome is never automatically replayed.', schema({ commandId: { type: 'string' } }, ['commandId']), true),
  tool('list_pages', 'List browser tabs. Compatibility alias for browser_tabs list.', schema(browserProperty), true),
  tool('new_page', 'Create a tab and return its coordination label. Compatibility alias for browser_tabs create.', schema({
    ...browserProperty, url: { type: 'string' }, active: { type: 'boolean', default: false }, owner: { type: 'string' }, sessionId: sessionIdProperty,
  })),
  tool('close_page', 'Close the explicitly owned tab.', tabSchema()),
  tool('navigate_page', 'Navigate the explicitly owned tab.', tabSchema({ url: { type: 'string' } }, ['url'])),
  tool('take_snapshot', 'Read the explicitly owned tab accessibility tree.', tabSchema(), true),
  tool('take_screenshot', 'Capture the explicitly owned tab.', tabSchema({ format: { type: 'string', enum: ['png','jpeg','webp'] }, fullPage: { type: 'boolean' } }), true),
  tool('evaluate_script', 'Evaluate a JavaScript expression in the explicitly owned tab.', tabSchema({ expression: { type: 'string' }, awaitPromise: { type: 'boolean' } }, ['expression'])),
  tool('browser_account_save', 'Collect cookies (including HttpOnly and partitioned) plus localStorage and sessionStorage for ONE explicit HTTPS origin in the connected source profile, encrypt them locally for each trusted device and queue the encrypted snapshot. The server never sees plaintext. Pair the target devices first with browser_account_list {browserId}.', schema({
    ...browserProperty, origin: { type: 'string', description: 'Exact HTTPS origin, no path or query, e.g. https://app.example.com' },
    ttlMs: { type: 'integer', minimum: 60000, maximum: 86400000, description: 'Snapshot lifetime, default 15 minutes.' },
    timeoutMs: { type: 'integer', minimum: 1 },
  }, ['origin'])),
  tool('browser_account_list', 'List paired device keys (with fingerprints for visual verification) and live snapshots. Supply browserId to pair that connected browser as a trusted device and return its fingerprint.', schema({
    ...browserProperty,
  }), true),
  tool('browser_account_apply', 'Apply a queued encrypted snapshot on the target profile. dry_run (default true) decrypts locally and reports the diff without changing anything. A real apply consumes the snapshot once and stores a rollback copy of the replaced state on the target.', schema({
    ...browserProperty, snapshot_id: { type: 'string', description: 'snapshotId from browser_account_save or browser_account_list' },
    target_profile: { type: 'string', description: 'Target browserId (or unique browser label) from browser_status' },
    dry_run: { type: 'boolean', description: 'Preview the diff without applying. Default true.' },
    timeoutMs: { type: 'integer', minimum: 1 },
  }, ['snapshot_id', 'target_profile'])),
  tool('browser_account_revoke_device', 'Remove a device key from the trusted list. Future snapshots will not be readable by it; already saved snapshots stay protected by their own TTL and one-shot delivery.', schema({
    key_id: { type: 'string', description: 'keyId from browser_account_list' },
  }, ['key_id'])),
];

definitions.push(...domToolDefinitions({tool,tabSchema}),
  ...featureToolDefinitions({tool,tabSchema,schema,browserProperty}),
  ...contentToolDefinitions({tool,tabSchema}),
  ...controlToolDefinitions({tool,tabSchema,schema,browserProperty}));
