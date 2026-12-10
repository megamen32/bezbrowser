const clean = value => String(value ?? '').normalize('NFKC').trim().toLocaleLowerCase('en-US');

export function resolveProfileTargets(profiles, selector) {
  if (!Array.isArray(profiles)) throw new TypeError('profiles must be an array');
  const values = selector === undefined ? [] : Array.isArray(selector) ? selector : [selector];
  if (!values.length) return [];
  if (values.some(value => value === '*')) return [...profiles];
  const result = [];
  for (const value of values) {
    if (typeof value !== 'string' || !value.trim()) throw new TypeError('Profile selectors must be nonempty strings');
    const wanted = clean(value);
    const matches = profiles.filter(profile => [profile.id, profile.browserId, profile.directory,
      profile.name, profile.profileName, profile.label].some(candidate => {
      const actual = clean(candidate);
      return actual === wanted || (actual && actual.includes(wanted));
    }));
    if (matches.length !== 1) throw new RangeError('Profile selector did not identify exactly one configured profile: ' + value);
    if (!result.includes(matches[0])) result.push(matches[0]);
  }
  return result;
}

export function profileReceipt(profile, result, startedAt) {
  const native = result?.native ?? result;
  const extension = result?.verification?.extension ?? native?.extension ?? native;
  return {
    profile: profile.name ?? profile.profileName ?? profile.directory ?? profile.id,
    extensionId: extension?.id ?? native?.extensionId ?? null,
    version: extension?.version ?? native?.version ?? null,
    enabled: native?.uninstalled === true ? false : typeof extension?.enabled === 'boolean' ? extension.enabled :
      typeof native?.enabled === 'boolean' ? native.enabled : null,
    ...(result?.verification ? { verification: {
      live: result.verification.live, nativeReceipt: result.verification.nativeReceipt,
      ...(result.verification.reason ? { reason: result.verification.reason } : {}),
      ...(result.verification.runtimeCodeVersion ? { runtimeCodeVersion: result.verification.runtimeCodeVersion } : {}),
      ...(result.verification.bootId ? { bootId: result.verification.bootId } : {}),
      ...(result.verification.epoch ? { epoch: result.verification.epoch } : {}),
    } } : {}),
    ms: Math.max(0, Date.now() - startedAt),
  };
}

export function matchesAxTarget(node, { roles = [], names = [], includes = [] } = {}) {
  if (!node || (roles.length && !roles.includes(node.role))) return false;
  const text = [node.title, node.description, node.value].map(clean).filter(Boolean);
  const exact = names.map(clean);
  const partial = includes.map(clean);
  return text.some(value => exact.includes(value) || partial.some(token => value.includes(token)));
}
