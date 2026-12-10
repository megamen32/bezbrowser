const fail = code => { throw Object.assign(new Error(code), { code }); };

export function requireConfirmationOwner(owner) {
  if (!owner?.fingerprint || !Number.isSafeInteger(owner.pid)) fail('PROFILE_OPERATION_UNKNOWN');
}

export function requireConfirmationFile(observed, uid) {
  if (!observed.regular || observed.uid !== uid || observed.symlink) fail('FILE_OWNER_MISMATCH');
}

export function requireConfirmationAvailable(observed, alive) {
  if (observed && alive) fail('PROFILE_OPERATION_IN_PROGRESS');
}

export function confirmationClaimMatches(current, observed) {
  return current?.nonce === observed?.nonce;
}

export function confirmationAttemptPlan(attempt, acquired) {
  if (acquired) return 'complete';
  if (attempt < 3) return 'claim';
  fail('PROFILE_OPERATION_IN_PROGRESS');
}
