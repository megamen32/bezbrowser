# Press Remove in the owned Chrome details page and in its native dialog.
import subprocess
import sys
import time

REMOVE = {"remove", "удалить"}
REMOVE_ROW = {"remove extension", "удалить расширение"}


def unique(items):
    items = list(items)
    return items[0] if len(items) == 1 else None


def detail_action(rows, named):
    # Prefer Chrome's stable DOM id, but check the actual button label before opening
    # a confirmation we may not be able to read. A unique label is the AT-SPI fallback.
    candidates = rows or [(label, action) for label, action in named
                          if label.strip().casefold() in REMOVE_ROW]
    match = unique(candidates)
    if match is not None and match[0].strip().casefold() in REMOVE_ROW:
        return match[1]
    return None


def confirmation_decision(count, pressed):
    if count == 1:
        return "press"
    if count == 0 and pressed:
        return "dismissed"
    return "stop"


def wait_for(read, seconds):
    end = time.monotonic() + seconds
    while True:
        value = read()
        if value is not None or time.monotonic() >= end:
            return value
        time.sleep(0.15)


def remove(pid, window, url):
    try:
        import gi
        gi.require_version("Atspi", "2.0")
        from gi.repository import Atspi, GLib
    except (ImportError, ValueError):
        sys.exit("Linux X11 uninstall needs python3-gi and gir1.2-atspi-2.0.")

    def children(node):
        for index in range(node.get_child_count()):
            child = node.get_child_at_index(index)
            if child is not None:
                yield child

    def tree(node, depth=0, native_only=False):
        if native_only and node.get_role() == Atspi.Role.DOCUMENT_WEB:
            return
        yield node
        if depth < 40:
            for child in children(node):
                yield from tree(child, depth + 1, native_only)

    def state(node, flag):
        return node.get_state_set().contains(flag)

    def buttons(node, native_only=False):
        # The details row can be below the fold. A native confirmation must actually be showing.
        visible = Atspi.StateType.SHOWING if native_only else Atspi.StateType.VISIBLE
        for child in tree(node, native_only=native_only):
            if (child.get_role() in (Atspi.Role.PUSH_BUTTON, Atspi.Role.LINK)
                    and state(child, visible)
                    and state(child, Atspi.StateType.ENABLED)):
                action = child.get_action_iface()
                # Chromium always exposes the default action at index zero; it can also expose
                # a context-menu action on the same button.
                if action and action.get_n_actions() > 0:
                    yield child, action

    def chrome():
        return unique(app for app in children(Atspi.get_desktop(0))
                      if app.get_process_id() == pid)

    def active():
        output = subprocess.check_output(["xdotool", "getactivewindow"], text=True, timeout=2)
        return output.strip() == window

    def active_frame(app):
        if not active():
            return None
        return unique(node for node in children(app) if state(node, Atspi.StateType.ACTIVE))

    def document_node(frame):
        if frame is None:
            return None
        # Asking for attributes also enables Chrome's accessibility tree for this client.
        frame.get_attributes()
        for node in tree(frame):
            if node.get_role() == Atspi.Role.DOCUMENT_WEB:
                node.get_attributes()
                iface = node.get_document_iface()
                if iface and iface.get_document_attribute_value("URI") == url:
                    return node
        return None

    def control(frame):
        node = document_node(frame)
        if node is None:
            return None
        rows = [row for row in tree(node) if row.get_attributes().get("id") == "remove-extension"]
        row_buttons = [(button.get_name(), action) for row in rows for button, action in buttons(row)]
        named = [] if row_buttons else [(button.get_name(), action) for button, action in buttons(node)]
        return detail_action(row_buttons, named)

    def confirmations(root):
        for node in tree(root, native_only=True):
            if (node.get_role() in (Atspi.Role.DIALOG, Atspi.Role.ALERT)
                    and state(node, Atspi.StateType.SHOWING)):
                yield from (action for button, action in buttons(node, native_only=True)
                            if button.get_name().strip().casefold() in REMOVE)

    def observe(read):
        # Chrome can replace accessible objects during navigation and when a dialog closes.
        try:
            return read()
        except GLib.Error:
            return None

    Atspi.init()
    app = wait_for(lambda: observe(chrome), 8)
    if app is None:
        sys.exit("Chrome is not available on the session's AT-SPI bus. Check the session and enable Chrome accessibility.")
    frame = wait_for(lambda: observe(lambda: active_frame(app)), 5)
    if frame is None:
        sys.exit("The owned Chrome window has no active AT-SPI frame.")
    button = wait_for(lambda: observe(lambda: control(frame)), 12)
    if button is None or list(confirmations(app)) or not active():
        sys.exit("The owned Chrome window did not show a usable Remove extension control (English or Russian Chrome required).")
    # Log before acting: a person may confirm even if we never see the dialog or the call fails.
    print("Remove page dispatch", file=sys.stderr, flush=True)
    button.do_action(0)
    if wait_for(lambda: observe(lambda: unique(confirmations(frame))), 6) is None:
        sys.exit("Chrome did not expose a unique native Remove confirmation.")

    pressed = False
    for _ in range(4):
        # Chrome protects the dialog against presses immediately after it appears.
        time.sleep(0.7)
        if not active():
            break
        matches = observe(lambda: list(confirmations(frame)))
        if matches is None:
            break
        decision = confirmation_decision(len(matches), pressed)
        if decision == "dismissed":
            return
        if decision != "press":
            break
        print("Remove confirmation dispatch", file=sys.stderr, flush=True)
        matches[0].do_action(0)
        pressed = True
        if wait_for(lambda: observe(lambda: True if not list(confirmations(frame)) else None), 1.5):
            return
    sys.exit("Chrome's native Remove confirmation did not complete.")


if __name__ == "__main__":
    remove(int(sys.argv[1]), sys.argv[2], sys.argv[3])
