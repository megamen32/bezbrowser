# bezbrowser 0.8.5

Fixes a regression of 0.8.4 found by the herder autopilot run.

- **Implicit leases are short.** A tab action without a `leaseId` (for example `browser_evaluate` or `browser_cdp`) on a free tab used to take a six-hour lease. It now takes a five-minute lease that later actions renew.
- **An explicit claim takes over an implicit lease.** `browser_tab_claim` with an `owner` from any client of the same credential takes an implicit lease without `force`. Explicit leases of other holders stay protected by `TAB_LEASED`.
- **The reply says so.** An action that took an implicit lease reports `implicitLease { fence, expiresAt, ttlMs, owner }` (never the token).
- Rust preview server keeps parity.
