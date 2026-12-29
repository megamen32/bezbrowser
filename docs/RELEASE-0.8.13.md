# 0.8.13

- `browser_chat` has a new action `wait`: it answers as soon as a person has written in the side panel of any connected
  browser, or with an empty list after `waitMs` (at most 25 s). It takes no `browserId` and returns metadata only. A client
  without resource subscriptions, such as a workflow of agent-herder, no longer has to poll every browser.
- Over stdio other tool calls do not queue behind this wait.

Reliability: tested with the real server over HTTP and stdio and a browser on the bridge. The extension's own code did not
change, only its version and the shared tool list.

Roll back by installing 0.8.12.
