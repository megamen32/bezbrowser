# 0.8.10

Next to the iCloud Passwords extension, in a background tab, about one press in eight was answered "clicked" and never
reached the page, and a tab could refuse every command until it was closed.

- A command that Chrome refuses because another extension's frame is in the page is sent again after the frame is taken
  out. Until now the frame was taken out only when the debugger was attached. Chrome does not always detach it, so such
  a tab stayed blocked. Chrome refuses before it carries a command out, so sending it again does nothing twice.
- A page that was never painted gets its first frame by being told for a moment that it has the focus, not by a
  screenshot. The screenshot hung for 3 seconds in such a tab, and its 1x1 clip made the page 1x1 while the click was
  being aimed.

Roll back by installing 0.8.9; nothing stored changes.
