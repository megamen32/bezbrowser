/**
 * Public schemas for the feature executor. Keep Chrome entry points in the
 * explicit routing map: callers cannot name an arbitrary chrome.* method.
 */
export const FEATURE_TOOL_OPERATIONS = Object.freeze({
  browser_events: 'events.read',
  browser_logs: 'logs.read',
  browser_dialog_get: 'dialogs.get',
  browser_dialog_handle: 'dialogs.handle',
  browser_clipboard_read: 'clipboard.read',
  browser_clipboard_write: 'clipboard.write',
  browser_clipboard_paste: 'clipboard.paste',
  browser_files_arm: 'files.arm',
  browser_files_status: 'files.status',
  browser_files_upload: 'files.upload',
  browser_files_download: 'files.download',
  browser_files_save_resource: 'files.saveResource',
  browser_history: 'browser.history',
  browser_bookmarks: 'browser.bookmarks',
  browser_windows: 'browser.windows',
  browser_groups: 'browser.groups',
  browser_sessions: 'browser.sessions',
  browser_notifications: 'browser.notifications',
  browser_audit: 'browser.audit',
});

export const FEATURE_MUTATING_ACTIONS = Object.freeze({
  'browser.history': ['add', 'deleteUrl', 'deleteRange', 'deleteAll'],
  'browser.bookmarks': ['create', 'update', 'move', 'remove', 'removeTree'],
  'browser.windows': ['create', 'update', 'remove'],
  'browser.groups': ['update', 'group', 'ungroup', 'move'],
  'browser.sessions': ['restore'],
  'browser.notifications': ['create', 'update', 'clear'],
});
export function featureOperationMutates(operation, args = {}) {
  if (FEATURE_MUTATING_ACTIONS[operation]) return FEATURE_MUTATING_ACTIONS[operation].includes(args.action);
  return ['dialogs.handle', 'clipboard.write', 'clipboard.paste', 'files.arm', 'files.upload', 'files.download', 'files.saveResource'].includes(operation);
}

export function featureToolDefinitions({ tool, tabSchema, schema, browserProperty }) {
  const str = { type: 'string' };
  const id = { type: 'integer', minimum: 0 };
  const frame = { frameSessionId: { type: 'string', minLength: 1, description: 'Optional CDP flat child session, distinct from the agent session.' } };
  const wait = { waitMs: { type: 'integer', minimum: 0, maximum: 30000, default: 0,
    description: 'Wait only for an already initiated browser action. Arm, perform the action, then wait. Do not queue a wait before the action on the same tab.' } };
  const cursor = { cursor: { type: 'integer', minimum: 0 }, epoch: str, generation: str,
    limit: { type: 'integer', minimum: 1, maximum: 256, default: 100 }, ...wait };
  const clipboardItems = { type: 'array', maxItems: 32, items: schema({
    mimeType: { type: 'string', minLength: 3, maxLength: 128 },
    data: { type: 'string', maxLength: 2796204 },
    encoding: { type: 'string', enum: ['utf8', 'base64'], default: 'utf8' },
  }, ['mimeType', 'data']) };
  const profile = properties => schema({ ...browserProperty,
    requestId: { type: 'string', maxLength: 256 }, timeoutMs: { type: 'integer', minimum: 1 },
    ...properties });
  return [
    tool('browser_events', 'Read a bounded, lease-scoped CDP event stream. Cursors report lost events; URL credentials, sensitive headers and common secrets are redacted. Call once before the browser action to start observation.', tabSchema({
      ...cursor, ...frame,
      domains: { type: 'array', maxItems: 4, uniqueItems: true, items: { type: 'string', enum: ['Page', 'Runtime', 'Log', 'Network'] } },
      methods: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 128 } },
    }), true),
    tool('browser_logs', 'Read captured console, exception and network summaries with cursor/filter/wait. Does not expose request bodies, cookies or authorization headers. Call before the action to start capturing.', tabSchema({
      ...cursor, ...frame, kind: { type: 'string', enum: ['console', 'network', 'all'], default: 'all' },
      levels: { type: 'array', maxItems: 12, items: { type: 'string', maxLength: 32 } },
      contains: { type: 'string', maxLength: 500 },
    }), true),
    tool('browser_dialog_get', 'Inspect the current JavaScript alert, confirm, prompt or beforeunload dialog in an owned tab.', tabSchema({ ...frame, ...wait }), true),
    tool('browser_dialog_handle', 'Accept or dismiss the current JavaScript dialog. Supply dialogId from browser_dialog_get to reject a stale dialog.', tabSchema({
      ...frame, accept: { type: 'boolean' }, promptText: { type: 'string', maxLength: 16384 }, dialogId: str,
    }, ['accept'])),
    tool('browser_clipboard_read', 'Read this agent session’s virtual clipboard, or copy page selection through page copy handlers. Never reads the operating-system clipboard.', tabSchema({
      ...frame, source: { type: 'string', enum: ['virtual', 'page'], default: 'virtual' }, selector: str,
    }), true),
    tool('browser_clipboard_write', 'Write text and MIME items to this agent session’s virtual clipboard (2 MiB total). Does not touch the system clipboard.', tabSchema({
      text: { type: 'string', maxLength: 2097152 }, items: clipboardItems,
    })),
    tool('browser_clipboard_paste', 'Dispatch a page paste event containing the session clipboard MIME items, then use trusted text insertion if the page did not handle it. Does not change the system clipboard.', tabSchema({
      ...frame, selector: str,
    })),
    tool('browser_files_arm', 'Arm file chooser/download observation and return a generation/cursor immediately. Then click the upload/download control, then inspect status or upload. No same-tab wait-before-click deadlock.', tabSchema({
      ...frame, kind: { type: 'string', enum: ['upload', 'download', 'both'], default: 'both' },
      enabled: { type: 'boolean', default: true },
    })),
    tool('browser_files_status', 'Inspect the armed chooser and downloads belonging to this tab lease. Download paths are on the browser host. Optional wait follows an action that has already started.', tabSchema({
      ...wait, generation: str, kind: { type: 'string', enum: ['upload', 'download', 'any'], default: 'any' },
      downloadId: id,
    }), true),
    tool('browser_files_upload', 'Fill a file input using absolute paths on the browser host, or inline base64 files (8 MiB each, 16 MiB total). Use an armed chooser, selector or backendNodeId. Never treats server paths as browser-host paths.', tabSchema({
      ...frame, generation: str, chooserId: str, selector: str, backendNodeId: { type: 'integer', minimum: 1 },
      paths: { type: 'array', minItems: 1, maxItems: 32, items: { type: 'string', minLength: 1, maxLength: 4096 } },
      files: { type: 'array', minItems: 1, maxItems: 32, items: schema({
        name: { type: 'string', minLength: 1, maxLength: 255 },
        mimeType: { type: 'string', maxLength: 128 },
        data: { type: 'string', maxLength: 11184812 },
      }, ['name', 'data']) },
    })),
    tool('browser_files_download', 'Start an HTTP(S) download explicitly owned by this tab lease, or pause/resume/cancel one it started. Returns the Chrome download ID; inspect completion/path with browser_files_status.', tabSchema({
      action: { type: 'string', enum: ['start', 'pause', 'resume', 'cancel'], default: 'start' },
      url: { type: 'string', maxLength: 16384 }, filename: { type: 'string', maxLength: 1024 },
      conflictAction: { type: 'string', enum: ['uniquify', 'overwrite', 'prompt'], default: 'uniquify' },
      saveAs: { type: 'boolean', default: false }, downloadId: id,
    })),
    tool('browser_files_save_resource', 'Save the selected resource (up to 8 MiB) and optionally a PNG (up to 16 million pixels) to Chrome downloads. Page fetch permissions apply; redirects are refused. SHA-256 covers source bytes; Chrome confirms downloaded size, not an independent disk hash.', tabSchema({
      ...frame, selector: str, backendNodeId: { type:'integer', minimum:1 }, filename: { type:'string', minLength:1, maxLength:1024 },
      transform: { type:'string', enum:['png'] }, transformedFilename: { type:'string', minLength:1, maxLength:1024 },
    }, ['filename'])),
    tool('browser_history', 'Search browser history or perform an explicit audited history mutation.', profile({
      action: { type: 'string', enum: ['search', 'getVisits', 'add', 'deleteUrl', 'deleteRange', 'deleteAll'], default: 'search' },
      text: { type: 'string', maxLength: 4096 }, url: str, startTime: { type: 'number', minimum: 0 }, endTime: { type: 'number', minimum: 0 },
      maxResults: { type: 'integer', minimum: 1, maximum: 100 },
    })),
    tool('browser_bookmarks', 'Read, search or explicitly edit Chrome bookmarks with an audit entry before every mutation.', profile({
      action: { type: 'string', enum: ['getTree', 'search', 'get', 'getChildren', 'create', 'update', 'move', 'remove', 'removeTree'], default: 'getTree' },
      id: str, query: str, parentId: str, title: { type: 'string', maxLength: 4096 }, url: str,
      index: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 2000, default: 500 },
    })),
    tool('browser_windows', 'List/get Chrome windows or explicitly create/update/remove one. Profile mutations are audited; use exact window IDs.', profile({
      action: { type: 'string', enum: ['list', 'get', 'create', 'update', 'remove'], default: 'list' },
      windowId: id, populate: { type: 'boolean', default: false },
      url: { oneOf: [str, { type: 'array', minItems: 1, maxItems: 50, items: str }] },
      focused: { type: 'boolean' }, incognito: { type: 'boolean' },
      type: { type: 'string', enum: ['normal', 'popup'] },
      state: { type: 'string', enum: ['normal', 'minimized', 'maximized', 'fullscreen', 'locked-fullscreen'] },
      left: { type: 'integer' }, top: { type: 'integer' }, width: { type: 'integer', minimum: 100 }, height: { type: 'integer', minimum: 100 },
    })),
    tool('browser_groups', 'List/get Chrome tab groups or explicitly group, ungroup, rename, recolor or move tabs/groups. Mutations are audited.', profile({
      action: { type: 'string', enum: ['list', 'get', 'update', 'group', 'ungroup', 'move'], default: 'list' },
      groupId: id, windowId: id, tabIds: { type: 'array', minItems: 1, maxItems: 100, items: id },
      title: { type: 'string', maxLength: 200 }, collapsed: { type: 'boolean' },
      color: { type: 'string', enum: ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'] },
      index: { type: 'integer', minimum: -1 },
    })),
    tool('browser_sessions', 'List recently closed sessions, synced devices or top sites; explicitly restore a selected session ID. Restore is audited.', profile({
      action: { type: 'string', enum: ['list', 'devices', 'topSites', 'restore'], default: 'list' },
      sessionId: str, maxResults: { type: 'integer', minimum: 1, maximum: 25, default: 10 },
    })),
    tool('browser_notifications', 'List or explicitly create/update/clear extension notifications. Mutations are audited.', profile({
      action: { type: 'string', enum: ['list', 'create', 'update', 'clear'], default: 'list' },
      notificationId: { type: 'string', maxLength: 256 },
      title: { type: 'string', maxLength: 200 }, message: { type: 'string', maxLength: 4000 },
      contextMessage: { type: 'string', maxLength: 200 }, iconUrl: { type: 'string', maxLength: 16384 },
      type: { type: 'string', enum: ['basic', 'progress'], default: 'basic' },
      progress: { type: 'integer', minimum: 0, maximum: 100 },
      requireInteraction: { type: 'boolean' }, silent: { type: 'boolean' },
    })),
    tool('browser_audit', 'Read the bounded extension audit trail of attempted/completed/failed profile and file mutations. History/bookmark/window/group mutations include a bounded, sanitized before-state snapshot with explicit truncation; sensitive payloads are not stored.', profile({
      cursor: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
      operation: str,
    }), true),
  ];
}

