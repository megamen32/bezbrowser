# 0.8.11

Follow-up to 0.8.10.

- A command cancelled, or left without its tab, while a foreign frame is being taken out is not sent again. Before, it
  could reach the tab after the next command had taken it over.
- Whether a refused command is sent again is decided in a pure function, `sendAgain`.
- The focus lent to a tab for its first frame is taken back even when the time of the action is over.

Roll back by installing 0.8.9; nothing stored changes.
