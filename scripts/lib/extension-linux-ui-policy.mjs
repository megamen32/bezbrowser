// Pure decisions of the Linux X11 "lifecycle":"ui" install. No I/O, clocks, randomness or environment.

export const LINUX_UI_METHOD = 'Linux-X11-Chrome-extensions-UI';
export const EXTENSIONS_URL = 'chrome://extensions/';
export const FOLDER_DIALOG = '_NET_WM_WINDOW_TYPE_DIALOG';
// Tab order of chrome://extensions in Chrome 152 after an address-bar navigation: the search field
// is autofocused, then Developer mode, then Load unpacked (only while Developer mode is on).
export const INSTALL_KEYS = developerMode => developerMode ? ['Tab', 'Tab', 'Return'] : ['Tab', 'space', 'Tab', 'Return'];

export function linuxUiSupport({ platform, family, display, tools = {} }) {
  if (platform !== 'linux' || family !== 'chrome') return { ok: false, code: 'FAST_INSTALL_UNAVAILABLE',
    message: 'Fast install through the Chrome UI requires a Linux Google Chrome profile.' };
  if (!display) return { ok: false, code: 'DISPLAY_REQUIRED', message: 'The profile env needs DISPLAY for the X11 extension install.' };
  const missing = ['xdotool', 'xprop'].filter(name => tools[name] !== true);
  if (missing.length) return { ok: false, code: 'X11_TOOL_REQUIRED', message: 'The X11 extension install needs ' + missing.join(' and ') + ' on the browser host.' };
  return { ok: true };
}

export function ownedWindow(before, after) {
  const added = after.filter(id => !before.includes(id));
  if (!added.length) return { action: 'wait' };
  return added.length === 1 ? { action: 'use', windowId: added[0] } : { action: 'fail', code: 'OWNED_WINDOW_NOT_IDENTIFIED',
    message: 'Chrome opened more than one window for the selected profile.' };
}

export function removalLaunch(nonce) {
  const marker = 'BezBrowser removal ' + nonce;
  return { marker, url: 'data:text/html,' + encodeURIComponent('<title>' + marker + '</title>') };
}

// A new window on the same details page doesn't prove ownership. Only this launch knows the marker,
// which Chrome puts at the beginning of the temporary window's title.
export function removalWindow({ before, windows, marker, profileName }) {
  const matches = windows.filter(({ id, title }) => !before.includes(id) &&
    (title === marker || title.startsWith(marker + ' - ')));
  if (!matches.length) return { action: 'wait' };
  if (matches.length !== 1) return { action: 'fail', code: 'OWNED_WINDOW_NOT_IDENTIFIED',
    message: 'More than one Chrome window shows the removal launch marker.' };
  const [{ id, title }] = matches;
  const page = pageVerdict({ title, previous: [], profileName });
  return page.action === 'fail' ? page : { action: 'use', windowId: id };
}

export function focusVerdict({ active, focus, wanted }) {
  return wanted !== undefined && active === wanted && focus === wanted ? 'ready' : 'unfocused';
}

export function removalStepFailure(stderr = '') {
  const dispatched = stderr.split('\n').includes('Remove page dispatch');
  return { dispatched, message: stderr.trim().split('\n').at(-1) || 'The Chrome accessibility step did not finish.' };
}

export const removalNeedsProfileCheck = failure => !failure || failure.details?.dispatched === true;

export function removalVerificationFailure(stepError, profileError) {
  if (profileError.code === 'NATIVE_UNINSTALL_NOT_OBSERVED') return profileError;
  return stepError ?? Object.assign(new Error('Chrome handled Remove, but its profile could not be read.'), {
    code: 'OPERATION_OUTCOME_UNKNOWN', details: { dispatched: true, outcomeUnknown: true, actionMayHaveOccurred: true,
      profileVerificationError: profileError.code ?? profileError.name },
  });
}

// A Web Search title means the address bar received other characters, for example from a non-Latin layout.
export function pageVerdict({ title, previous, profileName }) {
  if (!title || previous.includes(title)) return { action: 'wait' };
  if (/ - (Google Search|Поиск в Google) - /.test(title)) return { action: 'fail', code: 'ADDRESS_TEXT_MISMATCH',
    message: 'The address bar received different text. Keep a Latin keyboard layout active during the install.' };
  // Chrome adds "(<profile name>)" to a window title only when the profile has a custom name.
  const suffix = title.match(/ \(([^()]*)\)$/);
  if (suffix && suffix[1] !== profileName) return { action: 'fail', code: 'PROFILE_MISMATCH',
    message: 'The opened window belongs to another Chrome profile than the selected one.' };
  return { action: 'ready', profileTitle: suffix ? 'verified' : 'absent' };
}

export function registrationVerdict({ entry, directory, previousPath }) {
  const settled = entry?.path === directory && entry.persistent && entry.enabled;
  // The profile still shows the earlier registration until Chrome writes the new one.
  if (!entry || (!settled && previousPath !== undefined && entry.path === previousPath)) return { action: 'wait' };
  if (!settled) return { action: 'fail', code: 'NATIVE_REGISTRATION_NOT_OBSERVED',
    message: 'The native registration did not match the prepared package.' };
  return { action: 'ready' };
}

// A signed-in profile keeps the setting among the account values. undefined: the profile files do not say.
export function developerModeSetting(documents) {
  for (const document of documents) {
    const value = document?.account_values?.extensions?.ui?.developer_mode ?? document?.extensions?.ui?.developer_mode;
    if (value !== undefined) return value === true;
  }
  return undefined;
}

export const developerModeValue = documents => developerModeSetting(documents) === true;
