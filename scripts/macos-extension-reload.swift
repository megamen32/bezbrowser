import AppKit
import ApplicationServices

// Inspect only the web area of the owned Chrome tab. Never inspect another
// window's page, click toolbar controls, or enable accessibility permissions.
var restoreAccessibility: (() -> Void)?
let started = Date()
// The caller reads the last line when the step is stopped before it could answer.
func note(_ stage: String) {
    FileHandle.standardError.write(Data(String(format: "%.1f s: %@\n", Date().timeIntervalSince(started), stage).utf8))
}
func finish(_ status: String, _ reason: String = "", dispatched: Bool = false) -> Never {
    restoreAccessibility?()
    let receipt: [String: Any] = ["status": status, "reason": reason, "dispatched": dispatched]
    let data = try! JSONSerialization.data(withJSONObject: receipt)
    FileHandle.standardOutput.write(data)
    exit(0)
}

// Swift 6.2 hands a script its interpreter's own command line, so ours are the last eleven; the item before them is
// the script's name, or the "--" that ends the interpreter's options.
let args = Array(CommandLine.arguments.suffix(12))
guard args.count == 12, ["profile", "probe", "press", "developer", "install", "store", "remove"].contains(args[1]),
      let pid = Int32(args[2]), let wid = Int(args[3]), let tid = Int(args[4]),
      args[7].range(of: "^[a-p]{32}$", options: .regularExpression) != nil,
      args[8].range(of: "^chrome://version/#bezbrowser-[a-f0-9-]+$", options: .regularExpression) != nil
      else { finish("unavailable", "The native Chrome step received invalid arguments.") }
// The caller names the program that macOS wants the permission for.
guard AXIsProcessTrusted() else { finish("untrusted", "macOS has not granted Accessibility.") }
let mode = args[1], profile = args[5], directory = args[6], extensionId = args[7]
let expected = mode == "profile" ? args[8] : args[9]
let extensionName = args[10] == "-" ? nil : args[10]
let executable = URL(fileURLWithPath: args[11]).resolvingSymlinksInPath()
guard let app = NSRunningApplication(processIdentifier: pid),
      app.bundleIdentifier == "com.google.Chrome",
      app.executableURL?.resolvingSymlinksInPath().path == executable.path else {
    finish("unavailable", "The running Chrome process differs from the bound executable.")
}

let root = AXUIElementCreateApplication(pid)
func attr(_ el: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, key as CFString, &value) == .success else { return nil }
    return value
}
// Chrome describes page contents only to an assistive program that asks for them this way.
// Without it the tree ends at an empty web area, unless another such program already runs.
let enhanced = "AXEnhancedUserInterface" as CFString
if (attr(root, "AXEnhancedUserInterface") as? Bool) != true,
   AXUIElementSetAttributeValue(root, enhanced, kCFBooleanTrue) == .success {
    restoreAccessibility = { AXUIElementSetAttributeValue(root, enhanced, kCFBooleanFalse) }
}
var pageWasActive = false, textsSeen = 0, lastSeen = ""
func activePage() -> Bool {
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { return false }
    // Window/tab IDs are integers and the URL consists only of a validated
    // extension ID or nonce. Apple Events read identity, never execute page JS.
    let script = NSAppleScript(source: """
      tell application id "com.google.Chrome"
        if ((id of front window) as text) is not "\(wid)" then return false
        if ((id of active tab of front window) as text) is not "\(tid)" then return false
        return (URL of active tab of front window) is "\(expected)"
      end tell
      """)
    var error: NSDictionary?
    let result = script?.executeAndReturnError(&error)
    let active = error == nil && result?.booleanValue == true
    if active { pageWasActive = true }
    return active
}

struct Evidence {
    var path = false
    var buttons = [AXUIElement]()
    var developer = [AXUIElement]()
    var developerOn = false
    var load = [AXUIElement]()
    var store = [AXUIElement]()
    var remove = [AXUIElement]()
    var succeeded = false
    var failed = false
}
let reloadLabels = Set(["Reload", "Reload extension", "Перезагрузить", "Перезагрузить расширение"])
let completed = Set(["Reloaded", "Перезапущено.", "Перезагружено"])
// An extension may itself be named like one of these messages.
let failures = Set(["Failed to load extension", "Ошибка загрузки", "Не удалось загрузить расширение"]).subtracting([extensionName ?? ""])
let developerLabels = ["developer mode", "режим разработчика"]
let loadLabels = ["load unpacked", "загрузить распакованное", "загрузить распакованное расширение", "распаковать"]
let storeLabels = ["add to chrome", "добавить в chrome"]
let confirmLabels = ["add extension", "добавить расширение"]
let removeConfirmLabels = ["remove", "удалить"]
let cancelLabels = ["cancel", "отмена"]
let skip = Set(["AXTabGroup", "AXToolbar", "AXMenuBar", "AXMenu", "AXTab", "AXPopUpButton"])
let absPath = mode == "profile" ? profile : directory
let pathForms = [absPath, (absPath as NSString).abbreviatingWithTildeInPath]
func containsLabel(_ text: String, _ labels: [String]) -> Bool {
    let normalized = text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return labels.contains(normalized)
}
func isTarget(_ text: String) -> Bool {
    let normalized = text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return normalized == extensionId.lowercased() || (extensionName != nil && normalized == extensionName!.lowercased())
}

func collect() -> Evidence {
    var e = Evidence(), seen = 0
    func visit(_ el: AXUIElement, _ depth: Int, _ insideWebArea: Bool, _ insideTarget: Bool) {
        if depth > 45 || seen > 3500 { return }
        seen += 1
        let role = attr(el, "AXRole") as? String ?? ""
        if skip.contains(role) { return }
        let web = insideWebArea || role == "AXWebArea"
        var target = insideTarget
        if web {
            let text = ["AXTitle", "AXDescription", "AXValue"].compactMap { attr(el, $0) as? String }
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            target = target || text.contains(where: isTarget)
            if web && !text.isEmpty { textsSeen += 1 }
            if mode == "profile" {
                if text.contains(absPath) { e.path = true }
            } else {
                if role == "AXLink" && text.contains(where: { value in pathForms.contains(where: {
                    value == $0 || value.hasSuffix(" " + $0) || value.hasSuffix(": " + $0)
                }) }) { e.path = true }
                // The address names the extension and its folder link is checked, so its page has one such button.
                if role == "AXButton" && text.contains(where: reloadLabels.contains) &&
                    (attr(el, "AXEnabled") as? Bool) != false { e.buttons.append(el) }
                let dom = attr(el, "AXDOMIdentifier") as? String
                if role == "AXCheckBox" && (dom == "devMode" || text.contains(where: { containsLabel($0, developerLabels) })) {
                    e.developer.append(el)
                    if (attr(el, "AXValue") as? Bool) == true { e.developerOn = true }
                }
                if role == "AXButton" && (dom == "loadUnpacked" || text.contains(where: { containsLabel($0, loadLabels) })) &&
                    (attr(el, "AXEnabled") as? Bool) != false { e.load.append(el) }
                if role == "AXButton" && target && text.contains(where: { containsLabel($0, storeLabels) }) &&
                    (attr(el, "AXEnabled") as? Bool) != false { e.store.append(el) }
                // The row has the same name in every language; the control in it is a link.
                if mode == "remove" && dom == "remove-extension",
                   let control = descendant(el, where: { ["AXLink", "AXButton"].contains(attr($0, "AXRole") as? String ?? "") }) { e.remove.append(control) }
                if text.contains(where: completed.contains) { e.succeeded = true }
                if text.contains(where: failures.contains) { e.failed = true }
            }
        }
        for child in attr(el, "AXChildren") as? [AXUIElement] ?? [] { visit(child, depth + 1, web, target) }
    }
    if let window = attr(root, "AXFocusedWindow") { visit(window as! AXUIElement, 0, false, false) }
    return e
}

// A file list can hold thousands of elements and none of the panel's controls.
let lists = Set(["AXWebArea", "AXBrowser", "AXOutline", "AXTable", "AXList", "AXGrid"])
func descendant(_ root: AXUIElement, _ depth: Int = 0, where match: (AXUIElement) -> Bool) -> AXUIElement? {
    if match(root) { return root }
    if depth > 12 || lists.contains(attr(root, "AXRole") as? String ?? "") { return nil }
    for child in attr(root, "AXChildren") as? [AXUIElement] ?? [] {
        if let found = descendant(child, depth + 1, where: match) { return found }
    }
    return nil
}
// AppKit names the parts of its folder panel the same way in every language.
func panelPart(_ identifier: String) -> AXUIElement? {
    func named(_ name: String) -> (AXUIElement) -> Bool { { (attr($0, "AXIdentifier") as? String) == name } }
    for window in attr(root, "AXWindows") as? [AXUIElement] ?? [] {
        // The panel is a sheet of the browser window, or a window of its own.
        let sheets = (attr(window, "AXChildren") as? [AXUIElement] ?? []).filter { (attr($0, "AXRole") as? String) == "AXSheet" }
        for panel in named("open-panel")(window) ? [window] : sheets {
            if let found = descendant(panel, where: named(identifier)) { return found }
        }
    }
    return nil
}
func waitFor<T>(_ seconds: TimeInterval, _ read: () -> T?) -> T? {
    let end = Date().addingTimeInterval(seconds)
    repeat {
        if let value = read() { return value }
        Thread.sleep(forTimeInterval: 0.08)
    } while Date() < end
    return nil
}
// The folder panel belongs to another process, so keys posted to Chrome alone end up in the page behind it.
// They go through the session instead, by key code because of keyboard layouts, each one right after
// a check that this Chrome is in front with the panel open.
func panelKey(_ code: CGKeyCode, _ flags: CGEventFlags = []) -> Bool {
    guard waitFor(4, { NSWorkspace.shared.frontmostApplication?.processIdentifier == pid ? true : nil }) != nil,
          panelPart("OKButton") != nil else { return false }
    let source = CGEventSource(stateID: .hidSystemState)
    for down in [true, false] {
        let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down)
        event?.flags = flags
        event?.post(tap: .cghidEventTap)
        Thread.sleep(forTimeInterval: 0.04)
    }
    return true
}
func cancelPanel() {
    for _ in 0..<4 where panelPart("CancelButton") != nil {
        if panelPart("PathTextField") != nil { _ = panelKey(53) }
        else if let cancel = panelPart("CancelButton") { AXUIElementPerformAction(cancel, kAXPressAction as CFString) }
        Thread.sleep(forTimeInterval: 0.4)
    }
}
// Until the panel's own button is pressed nothing is installed, so these failures are definite.
func panelFailure(_ reason: String) -> Never {
    cancelPanel()
    finish("unavailable", reason)
}
func chooseDirectory() {
    note("waiting for the folder panel")
    guard waitFor(10, { panelPart("OKButton") }) != nil else {
        finish("unavailable", "Chrome did not open the folder panel of Load unpacked.")
    }
    note("opening the path field of the folder panel")
    var field: AXUIElement?
    for _ in 0..<3 where field == nil {
        guard panelKey(5, [.maskCommand, .maskShift]) else { panelFailure("Another program came in front of the folder panel.") } // Go to Folder
        field = waitFor(2) { panelPart("PathTextField") }
    }
    guard let field else { panelFailure("The folder panel did not open its path field.") }
    note("setting the path")
    AXUIElementSetAttributeValue(field, kAXValueAttribute as CFString, directory as CFString)
    guard waitFor(1, { (attr(field, "AXValue") as? String) == directory ? true : nil }) != nil else {
        panelFailure("The folder panel did not accept the extension directory.")
    }
    note("going to the folder")
    for _ in 0..<3 where panelPart("PathTextField") != nil {
        guard panelKey(36) else { panelFailure("Another program came in front of the folder panel.") }
        _ = waitFor(1.5) { panelPart("PathTextField") == nil ? true : nil }
    }
    guard panelPart("PathTextField") == nil else { panelFailure("The folder panel did not go to the extension directory.") }
    note("comparing the folder the panel shows")
    // The location menu of the panel names the folder that would be chosen.
    let names = Set([(directory as NSString).lastPathComponent, FileManager.default.displayName(atPath: directory)])
    var shown = "nothing"
    let ready = waitFor(3) { () -> AXUIElement? in
        guard let panel = panelPart("open-panel"), let button = panelPart("OKButton"), (attr(button, "AXEnabled") as? Bool) != false,
              descendant(panel, where: { (attr($0, "AXRole") as? String) == "AXPopUpButton" && names.contains(attr($0, "AXValue") as? String ?? "") }) != nil
        else {
            if let panel = panelPart("open-panel"), let menu = descendant(panel, where: { (attr($0, "AXRole") as? String) == "AXPopUpButton" && attr($0, "AXValue") is String }) {
                shown = attr(menu, "AXValue") as? String ?? shown
            }
            return nil
        }
        return button
    }
    guard let ready else { panelFailure("The folder panel shows \(shown) in place of the extension directory.") }
    note("confirming the folder")
    press(ready, "Chrome's folder panel did not confirm the extension directory.")
    guard waitFor(6, { panelPart("OKButton") == nil ? true : nil }) != nil else {
        finish("unknown", "Chrome's folder panel stayed open after the extension directory was chosen.", dispatched: true)
    }
}

// Chrome asks for the removal in a dialog of its own, outside the page.
func dialogButton(_ labels: [String]) -> AXUIElement? {
    for window in attr(root, "AXWindows") as? [AXUIElement] ?? [] {
        guard let dialog = descendant(window, where: { (attr($0, "AXSubrole") as? String) == "AXApplicationAlertDialog" }) else { continue }
        if let found = descendant(dialog, where: { el in
            (attr(el, "AXRole") as? String) == "AXButton" && (attr(el, "AXEnabled") as? Bool) != false &&
                containsLabel(attr(el, "AXTitle") as? String ?? "", labels)
        }) { return found }
    }
    return nil
}
func removeExtension(_ button: AXUIElement) -> Never {
    note("looking for an earlier dialog")
    guard dialogButton(removeConfirmLabels) == nil else {
        finish("unavailable", "Chrome already shows another removal dialog.")
    }
    note("asking for the removal")
    // The dialog can keep this call waiting, so its appearance is the evidence, not the returned value.
    AXUIElementPerformAction(button, kAXPressAction as CFString)
    note("waiting for the removal dialog")
    guard waitFor(8, { dialogButton(removeConfirmLabels) }) != nil else {
        if let cancel = dialogButton(cancelLabels) { AXUIElementPerformAction(cancel, kAXPressAction as CFString) }
        finish("unavailable", "Chrome did not show its removal dialog.")
    }
    // Chrome ignores a press that comes right after the dialog appeared, to protect people from a slip.
    for _ in 0..<4 {
        Thread.sleep(forTimeInterval: 0.7)
        guard let confirm = dialogButton(removeConfirmLabels) else { break }
        press(confirm, "Chrome could not confirm the removal.")
        if waitFor(1.5, { dialogButton(removeConfirmLabels) == nil ? true : nil }) != nil { finish("removed", dispatched: true) }
    }
    guard dialogButton(removeConfirmLabels) == nil else {
        finish("unknown", "Chrome's removal dialog stayed open.", dispatched: true)
    }
    finish("removed", dispatched: true)
}

// Store focus policy (also exercised without a browser by macos-swift.test.mjs).
func isStoreDialog(role: String?, subrole: String?) -> Bool {
    return ["AXDialog", "AXSheet"].contains(role ?? "") ||
        ["AXDialog", "AXSystemDialog", "AXApplicationAlertDialog"].contains(subrole ?? "")
}

func storeFocusMatches(ownedWindow: Bool, ownedAncestor: Bool, role: String?, subrole: String?) -> Bool {
    return ownedWindow || (ownedAncestor && isStoreDialog(role: role, subrole: subrole))
}
// End Store focus policy.

// Search only the native dialogs of the window (or its focused sheet) verified for the Store prompt.
func storeDialogButtons(in window: AXUIElement) -> [AXUIElement] {
    var matches = [AXUIElement]()
    func visit(_ element: AXUIElement, _ depth: Int, _ insideDialog: Bool) {
        let role = attr(element, "AXRole") as? String ?? ""
        if depth > 12 || lists.contains(role) { return }
        let dialog = insideDialog || isStoreDialog(role: role, subrole: attr(element, "AXSubrole") as? String)
        if dialog && role == "AXButton" && (attr(element, "AXEnabled") as? Bool) != false &&
            containsLabel(attr(element, "AXTitle") as? String ?? "", confirmLabels) {
            matches.append(element)
        }
        for child in attr(element, "AXChildren") as? [AXUIElement] ?? [] { visit(child, depth + 1, dialog) }
    }
    visit(window, 0, false)
    return matches
}

func activeStoreScope(_ window: AXUIElement) -> AXUIElement? {
    guard activePage(), let value = attr(root, "AXFocusedWindow") else { return nil }
    let focused = value as! AXUIElement
    let ownedWindow = CFEqual(focused, window)
    var ownedAncestor = false
    if !ownedWindow {
        // AXFocusedWindow can be the sheet itself. Follow its parents, never another window's children.
        var element = focused
        for _ in 0..<12 {
            guard let parent = attr(element, "AXParent") else { break }
            if CFEqual(parent, window) { ownedAncestor = true; break }
            element = parent as! AXUIElement
        }
    }
    guard storeFocusMatches(ownedWindow: ownedWindow, ownedAncestor: ownedAncestor,
                            role: attr(focused, "AXRole") as? String, subrole: attr(focused, "AXSubrole") as? String)
    else { return nil }
    return focused
}

func confirmStoreDialog(in window: AXUIElement) -> Bool {
    var pressed = false
    // Chrome ignores a press right after the dialog appeared, to protect people from a slip.
    for _ in 0..<4 {
        Thread.sleep(forTimeInterval: 0.7)
        guard let scope = activeStoreScope(window) else { return false }
        let matches = storeDialogButtons(in: scope)
        if matches.isEmpty { return pressed }
        guard matches.count == 1, let confirm = matches.first else { return false }
        press(confirm, "Chrome could not confirm Add extension.")
        pressed = true
        if waitFor(1.5, { () -> Bool? in
            guard let scope = activeStoreScope(window), storeDialogButtons(in: scope).isEmpty else { return nil }
            return true
        }) != nil { return true }
    }
    return false
}

func press(_ element: AXUIElement, _ message: String) {
    FileHandle.standardError.write(Data("AXPress dispatch\n".utf8))
    guard AXUIElementPerformAction(element, kAXPressAction as CFString) == .success else {
        finish("unknown", message, dispatched: true)
    }
}

// Chrome builds the accessibility tree of a page only after it is first asked for, and in a browser
// with many tabs the first answer takes longer than the search in it. So the time for the search
// starts with the first text of the page.
let patience = Date().addingTimeInterval(30)
var deadline = Date().addingTimeInterval(8)
func timeLeft() -> Bool {
    let now = Date()
    if pageWasActive && textsSeen == 0 && now < patience { deadline = now.addingTimeInterval(8) }
    return now < deadline
}
note("waiting for the page")
while timeLeft() {
    guard activePage() else { Thread.sleep(forTimeInterval: 0.10); continue }
    let view = collect()
    if mode == "remove" {
        if view.remove.count == 1 && activePage() { removeExtension(view.remove[0]) }
        note("no Remove control yet, \(textsSeen) texts seen")
        lastSeen = " (Remove controls: \(view.remove.count))"
        Thread.sleep(forTimeInterval: 0.10)
        continue
    }
    if mode == "developer" || mode == "install" {
        var dispatched = false
        if !view.developerOn, let toggle = view.developer.first {
            press(toggle, "Chrome rejected enabling Developer mode.")
            dispatched = true
            guard waitFor(3, { activePage() && collect().developerOn ? true : nil }) != nil else {
                finish("unknown", "Chrome did not show Developer mode as on.", dispatched: true)
            }
        }
        if mode == "developer" && (view.developerOn || dispatched) { finish("ready", dispatched: dispatched) }
        if mode == "developer" { Thread.sleep(forTimeInterval: 0.10); continue }
    }
    if mode == "install" {
        let before = collect()
        if let button = before.load.first {
            press(button, "Chrome could not open Load unpacked.")
            chooseDirectory()
            note("reading the page for a refusal")
            // The caller reads the registration from the profile. Here only a refusal is recognised.
            if !before.failed, waitFor(1.5, { collect().failed ? true : nil }) != nil {
                finish("failed", "Chrome refused to load the unpacked extension.", dispatched: true)
            }
            finish("installed", dispatched: true)
        }
        Thread.sleep(forTimeInterval: 0.10)
        continue
    }
    if mode == "store" {
        if let button = view.store.first {
            guard activePage(), let focused = attr(root, "AXFocusedWindow") else {
                finish("unavailable", "The store page lost focus.")
            }
            let window = focused as! AXUIElement
            guard (attr(window, "AXRole") as? String) == "AXWindow",
                  !isStoreDialog(role: nil, subrole: attr(window, "AXSubrole") as? String),
                  storeDialogButtons(in: window).isEmpty,
                  let scope = activeStoreScope(window), CFEqual(scope, window) else {
                finish("unavailable", "The store page lost focus or Chrome already shows an Add extension confirmation.")
            }
            press(button, "Chrome could not open the Add to Chrome confirmation.")
            guard waitFor(8, { () -> Bool? in
                guard let scope = activeStoreScope(window), storeDialogButtons(in: scope).count == 1 else { return nil }
                return true
            }) != nil else {
                finish("unknown", "Chrome did not expose the native Add extension confirmation.", dispatched: true)
            }
            guard confirmStoreDialog(in: window) else {
                finish("unknown", "Chrome's Add extension dialog stayed open or lost focus.", dispatched: true)
            }
            // This is a dialog receipt, not an installation receipt. The worker must read the profile.
            finish("confirmed", dispatched: true)
        }
        Thread.sleep(forTimeInterval: 0.10)
        continue
    }
    lastSeen = " (folder link: \(view.path ? "yes" : "no"), Reload buttons: \(view.buttons.count))"
    if view.path && (mode == "profile" || view.buttons.count == 1) {
        if mode != "press" { finish("ready") }
        guard !view.succeeded && activePage() else { finish("unavailable", "Chrome's reload target changed or has a stale notification.") }
        FileHandle.standardError.write(Data("AXPress dispatch\n".utf8))
        guard AXUIElementPerformAction(view.buttons[0], kAXPressAction as CFString) == .success else {
            finish("unknown", "Chrome could not confirm delivery of Reload.", dispatched: true)
        }
        let completion = Date().addingTimeInterval(5)
        while Date() < completion {
            guard activePage() else { finish("unknown", "The tab lost focus after Chrome accepted Reload.", dispatched: true) }
            let after = collect()
            if after.failed { finish("failed", "Chrome reports that loading the extension failed.", dispatched: true) }
            if after.succeeded { finish("reloaded", dispatched: true) }
            Thread.sleep(forTimeInterval: 0.08)
        }
        finish("unknown", "Chrome accepted Reload but its success notification was not observed.", dispatched: true)
    }
    Thread.sleep(forTimeInterval: 0.1)
}
finish("unavailable", !pageWasActive ? "The temporary Chrome tab did not stay in front."
    : textsSeen == 0 ? "Chrome did not describe the page to assistive programs."
    : "Chrome did not show the expected \(mode == "profile" ? "profile path" : mode == "install" ? "Load unpacked button" : "extension control" + lastSeen).")
