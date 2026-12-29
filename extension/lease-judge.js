export function judgeLease({ leases, candidate, now }) {
  const active = leases.filter(lease => lease.tabId === candidate.tabId && lease.expiresAt > now);
  const holder = active.find(lease => lease.serverUrl !== candidate.serverUrl);
  if (!holder) return { allowed: true };
  if (candidate.force || (candidate.owner && candidate.owner === holder.owner)) return { allowed: true };
  return { allowed: false, holder: { owner: holder.owner, purpose: holder.purpose ?? holder.owner } };
}
