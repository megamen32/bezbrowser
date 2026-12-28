# bezbrowser 0.8.6

Fixes saved page scripts scoped to a tab losing events around lease changes. Reported from production
with no `bezbrowser.dropped` event: an `answer` emitted in the gap between a release and the next claim
never reached `browser_script_events`.

- **A lease change no longer duplicates a tab script.** Every lease change and every lease expiry used to
  remove and re-evaluate the tab's CDP-path scripts, so a second copy of the script started in the page
  (its counters began again). A registration whose script and code are unchanged is now kept as it is.
- **Events outlive the lease that armed them.** The extension delivered a page's emit only while its
  script was registered for the tab's current lease, so a release (or the gap before the next claim)
  silently dropped events the still-running script emitted. A script saved for a tab now delivers its
  events while the tab is open, whatever leases are granted, released, re-claimed or expired.
- **`leaseId` plus `tabId` saves a tab scope.** `browser_script_save` with `scope: {leaseId, tabId}` stores
  `{tabId}`: the lease only proves that the caller holds that tab (otherwise `LEASE_REQUIRED`), and the
  script is armed on that lease. `scope: {leaseId}` alone keeps its previous behaviour.
- Extension runtime 0.8.6. The Rust preview server does not implement page scripts, so it has no parity change.

Verified on real Chromium by `test/page-scripts-lease-churn-chrome.test.mjs`: a 50 ms numbered tick
through releases, gaps of 0 to 1.2 s, a claim by another client, a forced claim and an expired lease
arrives as one ordered stream.
