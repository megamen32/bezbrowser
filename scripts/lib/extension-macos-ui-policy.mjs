// Pure decisions about the native macOS steps in Chrome. No I/O, clocks, randomness or environment.

export const STEP_ERROR = 'EXTENSION_RELOAD_UNAVAILABLE';
const STEP_DONE = { profile: 'ready', probe: 'ready', developer: 'ready', press: 'reloaded',
  install: 'installed', store: 'confirmed', remove: 'removed' };

export const stepSucceeded = (mode, status) => status !== undefined && STEP_DONE[mode] === status;

// A native dialog receipt is not evidence that the store wrote to the bound profile.
export function storeRegistration(entries, extensionId) {
  const entry = entries.find(value => value.extensionId === extensionId);
  if (!entry) return undefined;
  const { enabled, version, persistent, installType, preferenceStore } = entry;
  return { enabled, version, persistent, installType, installed: true, preferenceStore };
}

const details = (dispatched, outcomeUnknown = dispatched) => ({ dispatched, outcomeUnknown, actionMayHaveOccurred: dispatched });

// A welcome tab can take focus immediately after Chrome installs the extension.
export const storeNeedsProfileCheck = stepError => !stepError || stepError.details?.dispatched === true;

export function storeVerificationFailure(stepError, profileError, extensionId) {
  if (!stepError && profileError.code === 'NATIVE_REGISTRATION_NOT_OBSERVED') return profileError;
  const message = stepError?.message ?? 'Chrome accepted the Store confirmation, but its profile could not be read.';
  return Object.assign(new Error(message), { code: 'OPERATION_OUTCOME_UNKNOWN',
    details: { ...stepError?.details, ...details(true), extensionId, profileVerificationError: profileError.code ?? profileError.name } });
}

// Names the exact program and switch: an agent can then turn it on, and the owner sees what it is for.
export function permissionRequired(permission, program) {
  return { ok: false, code: 'MACOS_PERMISSION_REQUIRED',
    message: `macOS has not granted ${permission} to the program BezBrowser runs on: ${program}. `
      + `Turn it on in System Settings > Privacy & Security > ${permission}, then repeat the request. No extension was changed.`,
    details: { ...details(false), permission, program } };
}

export function nativeStepOutcome({ mode, stdout, stderr = '', program }) {
  let receipt;
  try { receipt = JSON.parse(stdout); } catch { receipt = undefined; }
  const pressed = stderr.includes('AXPress dispatch');
  if (!receipt) return { ok: false, code: pressed ? 'OUTCOME_UNKNOWN' : STEP_ERROR, details: details(pressed),
    message: 'The native Chrome step gave no answer: ' + (stderr.trim().split('\n').at(-1) || 'no error text').slice(0, 300) };
  if (stepSucceeded(mode, receipt.status)) return { ok: true, result: receipt };
  if (receipt.status === 'untrusted') return permissionRequired('Accessibility', program);
  if (receipt.status === 'failed') return { ok: false, code: 'EXTENSION_RELOAD_FAILED', details: details(true, false),
    message: receipt.reason || 'Chrome rejected loading the new extension package.' };
  const dispatched = receipt.dispatched === true;
  return { ok: false, code: dispatched ? 'OUTCOME_UNKNOWN' : STEP_ERROR, details: details(dispatched),
    message: receipt.reason || 'Chrome did not confirm the requested extension action.' };
}

// -1743: macOS refused Apple events; -25211 and -1719: it refused assistive access.
export function appleEventsFailure({ stderr = '', program }) {
  const permission = /\(-1743\)/.test(stderr) ? 'Automation' : /\(-25211\)/.test(stderr) ? 'Accessibility' : undefined;
  if (!permission) return undefined;
  const { code, message, details } = permissionRequired(permission, program);
  return Object.assign(new Error(message), { code, details });
}

// The non-prompting Apple Event Manager probe returns known OSStatus values.
// Not-running and all other failures are unknown, not missing permissions.
const automationTargets = [['com.google.Chrome', 'Google Chrome'], ['com.apple.systemevents', 'System Events']];
export function permissionPreflightFailure({ accessibility, automation, program }) {
  const missingPermissions = [];
  if (accessibility === false) missingPermissions.push({ permission: 'Accessibility' });
  for (const [bundleId, target] of automationTargets) {
    if ([-1743, -1744].includes(automation?.[bundleId])) missingPermissions.push({ permission: 'Automation', target });
  }
  if (!missingPermissions.length) return undefined;
  const { code, message, details: receipt } = permissionRequired(missingPermissions[0].permission, program);
  const names = missingPermissions.map(({ permission, target }) => target ? `${permission} (${target})` : permission);
  return Object.assign(new Error(missingPermissions.length === 1 && !missingPermissions[0].target ? message
    : `macOS has not granted ${names.join(', ')} to the program BezBrowser runs on: ${program}. `
      + 'Review System Settings > Privacy & Security > Accessibility or Automation as applicable. If macOS shows a first-use consent prompt, approve it there, then repeat. No extension was changed.'),
  { code, details: { ...receipt, missingPermissions } });
}

// A later gesture/attachment timeout may have dispatched an effect. Only an
// empty first capture timeout qualifies for a read-only permission recheck.
export const capturePermissionRecheck = (action, error) => action === 'capture'
  && error?.killed === true && error.signal === 'SIGTERM' && !String(error.stderr ?? '').trim();

// Never trap a first-use account whose Automation switch does not yet exist:
// the existing read-only capture is allowed to request ordinary OS consent
// when no already-denied permission was observed.
export const selectAutomationObservation = (rechecked, preflight) => rechecked ?? preflight;

export const mustRefuseBeforeCapture = ({ accessibility, automation }) => accessibility === false
  || automationTargets.some(([bundleId]) => automation?.[bundleId] === -1743);
