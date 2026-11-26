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
guard args.count == 10, ["profile", "probe", "press"].contains(args[1]),
      let pid = Int32(args[2]), let wid = Int(args[3]), let tid = Int(args[4]),
      args[7].range(of: "^[a-p]{32}$", options: .regularExpression) != nil,
      args[8].range(of: "^chrome://version/#bezbrowser-[a-f0-9-]+$", options: .regularExpression) != nil,
      AXIsProcessTrusted() else { finish("unavailable", "Chrome's native Accessibility interface is unavailable.") }
let mode = args[1], profile = args[5], directory = args[6], extensionId = args[7]
let expected = mode == "profile" ? args[8] : "chrome://extensions/?id=" + extensionId
let executable = URL(fileURLWithPath: args[9]).resolvingSymlinksInPath()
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
    var succeeded = false
    var failed = false
}
let reloadLabels = Set(["Reload", "Reload extension", "Перезагрузить", "Перезагрузить расширение"])
let completed = Set(["Reloaded", "Перезапущено.", "Перезагружено"])
let failures = Set(["Failed to load extension", "Ошибка загрузки", "Не удалось загрузить расширение"])
let skip = Set(["AXTabGroup", "AXToolbar", "AXMenuBar", "AXMenu", "AXTab", "AXPopUpButton"])
let absPath = mode == "profile" ? profile : directory
let pathForms = [absPath, (absPath as NSString).abbreviatingWithTildeInPath]

func collect() -> Evidence {
    var e = Evidence(), seen = 0
    func visit(_ el: AXUIElement, _ depth: Int, _ insideWebArea: Bool) {
        if depth > 45 || seen > 3500 { return }
        seen += 1
        let role = attr(el, "AXRole") as? String ?? ""
        if skip.contains(role) { return }
        let web = insideWebArea || role == "AXWebArea"
        if web {
            let text = ["AXTitle", "AXDescription", "AXValue"].compactMap { attr(el, $0) as? String }
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            if mode == "profile" {
                if text.contains(absPath) { e.path = true }
            } else {
                if role == "AXLink" && text.contains(where: { value in pathForms.contains(where: {
                    value == $0 || value.hasSuffix(" " + $0) || value.hasSuffix(": " + $0)
                }) }) { e.path = true }
                if role == "AXButton" && text.contains(where: reloadLabels.contains) &&
                    (attr(el, "AXEnabled") as? Bool) != false { e.buttons.append(el) }
                if text.contains(where: completed.contains) { e.succeeded = true }
                if text.contains(where: failures.contains) { e.failed = true }
            }
        }
        for child in attr(el, "AXChildren") as? [AXUIElement] ?? [] { visit(child, depth + 1, web) }
    }
    if let window = attr(root, "AXFocusedWindow") { visit(window as! AXUIElement, 0, false) }
    return e
}

let deadline = Date().addingTimeInterval(4)
while Date() < deadline {
    guard activePage() else { Thread.sleep(forTimeInterval: 0.10); continue }
    let view = collect()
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
