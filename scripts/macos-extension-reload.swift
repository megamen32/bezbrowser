import AppKit
import ApplicationServices

// Inspect only the web area of the owned Chrome tab. Never inspect another
// window's page, click toolbar controls, or enable accessibility permissions.
func finish(_ status: String, _ reason: String = "", dispatched: Bool = false) -> Never {
    let receipt: [String: Any] = ["status": status, "reason": reason, "dispatched": dispatched]
    let data = try! JSONSerialization.data(withJSONObject: receipt)
    FileHandle.standardOutput.write(data)
    exit(0)
}

let args = CommandLine.arguments
guard args.count == 12, ["profile", "probe", "press", "developer", "install", "store", "uninstall-confirm"].contains(args[1]),
      let pid = Int32(args[2]), let wid = Int(args[3]), let tid = Int(args[4]),
      args[7].range(of: "^[a-p]{32}$", options: .regularExpression) != nil,
      args[8].range(of: "^chrome://version/#bezbrowser-[a-f0-9-]+$", options: .regularExpression) != nil,
      AXIsProcessTrusted() else { finish("unavailable", "Chrome's native Accessibility interface is unavailable.") }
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
    return error == nil && result?.booleanValue == true
}

struct Evidence {
    var path = false
    var buttons = [AXUIElement]()
    var developer = [AXUIElement]()
    var developerOn = false
    var load = [AXUIElement]()
    var store = [AXUIElement]()
    var confirm = [AXUIElement]()
    var succeeded = false
    var failed = false
}
let reloadLabels = Set(["Reload", "Reload extension", "Перезагрузить", "Перезагрузить расширение"])
let completed = Set(["Reloaded", "Перезапущено.", "Перезагружено"])
let failures = Set(["Failed to load extension", "Ошибка загрузки", "Не удалось загрузить расширение"])
let developerLabels = ["developer mode", "режим разработчика"]
let loadLabels = ["load unpacked", "загрузить распакованное", "загрузить распакованное расширение", "распаковать"]
let storeLabels = ["add to chrome", "добавить в chrome"]
let confirmLabels = ["add extension", "добавить расширение", "remove", "удалить", "uninstall", "удалить расширение"]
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
        if web || mode == "uninstall-confirm" || mode == "store" {
            let text = ["AXTitle", "AXDescription", "AXValue"].compactMap { attr(el, $0) as? String }
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            target = target || text.contains(where: isTarget)
            if mode == "profile" {
                if text.contains(absPath) { e.path = true }
            } else {
                if role == "AXLink" && text.contains(where: { value in pathForms.contains(where: {
                    value == $0 || value.hasSuffix(" " + $0) || value.hasSuffix(": " + $0)
                }) }) { e.path = true }
                if role == "AXButton" && target && text.contains(where: reloadLabels.contains) &&
                    (attr(el, "AXEnabled") as? Bool) != false { e.buttons.append(el) }
                if role == "AXCheckBox" && text.contains(where: { containsLabel($0, developerLabels) }) {
                    e.developer.append(el)
                    if (attr(el, "AXValue") as? Bool) == true { e.developerOn = true }
                }
                if role == "AXButton" && text.contains(where: { containsLabel($0, loadLabels) }) &&
                    (attr(el, "AXEnabled") as? Bool) != false { e.load.append(el) }
                if role == "AXButton" && target && text.contains(where: { containsLabel($0, storeLabels) }) &&
                    (attr(el, "AXEnabled") as? Bool) != false { e.store.append(el) }
                if role == "AXButton" && target && text.contains(where: { containsLabel($0, confirmLabels) }) &&
                    (attr(el, "AXEnabled") as? Bool) != false { e.confirm.append(el) }
                if text.contains(where: completed.contains) { e.succeeded = true }
                if text.contains(where: failures.contains) { e.failed = true }
            }
        }
        for child in attr(el, "AXChildren") as? [AXUIElement] ?? [] { visit(child, depth + 1, web, target) }
    }
    if let window = attr(root, "AXFocusedWindow") { visit(window as! AXUIElement, 0, false, false) }
    return e
}

func typeDirectoryIntoOpenPanel() -> Bool {
    let escaped = directory.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
    let script = """
    tell application \"System Events\"
      tell process \"Google Chrome\"
        keystroke \"g\" using {command down, shift down}
        delay 0.2
        keystroke \"\(escaped)\"
        key code 36
        delay 0.3
        key code 36
      end tell
    end tell
    """
    var error: NSDictionary?
    _ = NSAppleScript(source: script)?.executeAndReturnError(&error)
    return error == nil
}

func press(_ element: AXUIElement, _ message: String) {
    FileHandle.standardError.write(Data("AXPress dispatch\n".utf8))
    guard AXUIElementPerformAction(element, kAXPressAction as CFString) == .success else {
        finish("unknown", message, dispatched: true)
    }
}

let deadline = Date().addingTimeInterval(4)
while Date() < deadline {
    if mode == "uninstall-confirm" {
        let view = collect()
        if let button = view.confirm.first {
            press(button, "Chrome could not confirm the uninstall action.")
            let completion = Date().addingTimeInterval(3)
            while Date() < completion {
                if collect().confirm.isEmpty { finish("confirmed", dispatched: true) }
                Thread.sleep(forTimeInterval: 0.08)
            }
            finish("confirmed", dispatched: true)
        }
        Thread.sleep(forTimeInterval: 0.10)
        continue
    }
    guard activePage() else { Thread.sleep(forTimeInterval: 0.10); continue }
    let view = collect()
    if mode == "developer" {
        if view.developerOn { finish("ready") }
        if let toggle = view.developer.first {
            press(toggle, "Chrome rejected enabling Developer mode.")
            let completion = Date().addingTimeInterval(3)
            while Date() < completion {
                guard activePage() else { finish("unknown", "The tab lost focus after Chrome accepted the Developer mode switch.", dispatched: true) }
                if collect().developerOn { finish("ready", dispatched: true) }
                Thread.sleep(forTimeInterval: 0.08)
            }
            finish("unknown", "Chrome did not show Developer mode as on.", dispatched: true)
        }
        Thread.sleep(forTimeInterval: 0.10)
        continue
    }
    if mode == "install" {
        if !view.developerOn && !view.developer.isEmpty { press(view.developer[0], "Chrome rejected enabling Developer mode.") }
        if let button = view.load.first {
            press(button, "Chrome could not open Load unpacked.")
            guard typeDirectoryIntoOpenPanel() else { finish("unknown", "Chrome's extension file panel did not accept the requested path.", dispatched: true) }
            finish("installed", dispatched: true)
        }
        Thread.sleep(forTimeInterval: 0.10)
        continue
    }
    if mode == "store" {
        if let button = view.store.first {
            press(button, "Chrome could not open the Add to Chrome confirmation.")
            let confirmation = Date().addingTimeInterval(4)
            while Date() < confirmation {
                if let confirm = collect().confirm.first { press(confirm, "Chrome could not confirm Add extension."); finish("installed", dispatched: true) }
                Thread.sleep(forTimeInterval: 0.08)
            }
            finish("unknown", "Chrome did not expose the native Add extension confirmation.", dispatched: true)
        }
        Thread.sleep(forTimeInterval: 0.10)
        continue
    }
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
finish("unavailable", "Chrome did not expose the exact profile path, unpacked extension directory, or unique enabled Reload control.")
