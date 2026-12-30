# 0.8.16

- A copy of BezBrowser's extension first installed before 0.6.0 is now really updated in place. 0.8.15 said so, but the
  update stopped with `EXTENSION_ID_MISMATCH` before any file was changed.
- Such a copy counts as BezBrowser's own extension everywhere: its `bootstrap.json` stays in place, a connected profile
  reloads through its own bridge, and the current release proves that the folder belongs to BezBrowser, also when two
  profiles share it.
- On macOS an own extension in a closed profile is updated and reloaded in the open Chrome. Before, a profile that was
  bound to a browser but not connected was refused with `SELF_RELOAD_REQUIRED`.
