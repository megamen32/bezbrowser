// Tab-lease claim decision. Pure: the current lease row, the caller and the clock arrive as
// arguments; the adapter in leases.mjs compares the token and applies the result.
//   issue  a new leaseId and fence+1 (no live lease, or an explicit force:true transfer)
//   renew  the same leaseId and fence, expiry extended (the live holder re-claims without force)
//   deny   TAB_LEASED (a live lease of another principal or owner label, without force)
// An implicit lease (taken by a tab action without a claim; its owner label is the principal itself)
// is weak: an explicit claim of the same credential takes it over without force.

// The holder of a lease is its full principal plus its owner label. A claim that names no owner
// label is the same holder as any lease of its principal; a named label must match exactly.
export const holderMatches = (current, principal, owner = '') =>
  current.principal === principal && (!owner || current.owner_label === owner);

export const IMPLICIT_LEASE_TTL_MS = 5 * 60 * 1000;
export const isImplicit = current => current.owner_label === current.principal;
export const sameCredential = (a, b) => a.split('/client:')[0] === b.split('/client:')[0];

export function claimAction({ current, now, principal, owner = '', leaseIdMatches = false, force = false }) {
  if (!current || !(current.expires_at > now)) return 'issue';
  if (leaseIdMatches && current.principal === principal) return 'renew';
  if (force) return 'issue';
  if (holderMatches(current, principal, owner)) return 'renew';
  return isImplicit(current) && owner && sameCredential(current.principal, principal) ? 'issue' : 'deny';
}

/** Pure: what a tab action's reply says about an implicit lease it just took (never the token). */
export const implicitLeaseNote = lease => ({ fence: lease.fence, expiresAt: lease.expiresAt, ttlMs: lease.ttlMs, owner: lease.owner });
