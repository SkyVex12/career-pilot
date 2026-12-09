// Exercise the packaged app through Launch Services and WindowServer on an isolated CI Mac.
import AppKit
import ApplicationServices
import CoreGraphics

struct Failure: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

func until(_ message: @autoclosure () -> String, timeout: TimeInterval = 15, _ condition: () -> Bool) throws {
    let deadline = Date().addingTimeInterval(timeout)
    while !condition() {
        if Date() >= deadline { throw Failure(message()) }
        RunLoop.current.run(until: Date().addingTimeInterval(0.1))
    }
}

func launch(_ executable: URL, _ arguments: [String], output: FileHandle? = nil) throws -> Process {
    let process = Process()
    process.executableURL = executable
    process.arguments = arguments
    if let output {
        process.standardOutput = output
        process.standardError = output
    }
    try process.run()
    return process
}

struct WorkspaceWindow: CustomStringConvertible {
    let id: Int
    let frame: CGRect
    var description: String { "window \(id) \(frame)" }
}

func workspace(_ pid: pid_t) -> WorkspaceWindow? {
    let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    let windows = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] ?? []
    for window in windows {
        guard (window[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
              let id = (window[kCGWindowNumber as String] as? NSNumber)?.intValue,
              let bounds = window[kCGWindowBounds as String] as? [String: NSNumber],
              let x = bounds["X"], let y = bounds["Y"], let w = bounds["Width"], let h = bounds["Height"],
              w.doubleValue >= 395 && h.doubleValue >= 235 else { continue }
        return WorkspaceWindow(id: id, frame: CGRect(x: x.doubleValue, y: y.doubleValue, width: w.doubleValue, height: h.doubleValue))
    }
    return nil
}

func describeReopen(_ pid: pid_t, log: URL, sampleURL: URL) -> String {
    let app = NSRunningApplication(processIdentifier: pid)
    let front = NSWorkspace.shared.frontmostApplication
    let startup = (try? String(contentsOf: log, encoding: .utf8)) ?? ""
    let windows = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    var report = [
        "Original PID \(pid), AppKit finished launching \(app?.isFinishedLaunching == true), active \(app?.isActive == true), hidden \(app?.isHidden == true)",
        "Frontmost \(front?.localizedName ?? "unknown") (\(front?.processIdentifier ?? -1)), Tauri reached workspace setup \(startup.contains(", stealth "))"
    ]
    for window in windows {
        let ownerPID = (window[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value
        let owner = window[kCGWindowOwnerName as String] as? String ?? "unknown"
        if ownerPID == pid || ownerPID == front?.processIdentifier || owner.localizedCaseInsensitiveContains("security") {
            let onScreen = (window[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue == true
            let bounds = window[kCGWindowBounds as String] as? [String: NSNumber] ?? [:]
            report.append("\(owner) (\(ownerPID ?? -1)) window \(window[kCGWindowNumber as String] ?? "?"), on screen \(onScreen), bounds \(bounds)")
        }
    }
    if let sample = try? launch(URL(fileURLWithPath: "/usr/bin/sample"), [String(pid), "1", "10", "-file", sampleURL.path]) {
        sample.waitUntilExit()
        if let contents = try? String(contentsOf: sampleURL, encoding: .utf8) {
            let lines = contents.components(separatedBy: .newlines)
            if let main = lines.firstIndex(where: { $0.contains("com.apple.main-thread") }) {
                report += Array(lines[main...].prefix(45))
            }
        }
    }
    report.append("App startup output:\n" + startup.suffix(4000))
    return report.joined(separator: "\n")
}

func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var result: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &result) == .success ? result : nil
}

func webButton(_ app: AXUIElement, name: String) -> AXUIElement? {
    let windows = attribute(app, kAXWindowsAttribute) as? [AXUIElement] ?? []
    var stack = windows.map { ($0, false) }
    var visited = Set<CFHashCode>()
    while let (node, inWebView) = stack.popLast(), visited.count < 600 {
        guard visited.insert(CFHash(node)).inserted else { continue }
        let role = attribute(node, kAXRoleAttribute) as? String
        let web = inWebView || role == "AXWebArea"
        if web && role == kAXButtonRole,
           [kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute].contains(where: { attribute(node, $0) as? String == name }) {
            return node
        }
        let children = attribute(node, kAXChildrenAttribute) as? [AXUIElement] ?? []
        stack.append(contentsOf: children.reversed().map { ($0, web) })
    }
    return nil
}

func pressTitleButton(_ name: String, pid: pid_t, window: WorkspaceWindow) throws {
    let app = AXUIElementCreateApplication(pid)
    if AXIsProcessTrusted() {
        AXUIElementSetMessagingTimeout(app, 0.4)
        let end = Date().addingTimeInterval(8)
        while Date() < end {
            if let button = webButton(app, name: name) {
                let status = AXUIElementPerformAction(button, kAXPressAction as CFString)
                print("WebKit AXPress '\(name)' on \(window): \(status.rawValue)")
                if status == .success { return }
                break
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.2))
        }
    }
    // On runners without WebKit accessibility, click the actual toolbar. At the native
    // default width its trailing controls are 35 CSS points wide in a 42-point header.
    guard window.frame.width >= 720, NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
          workspace(pid)?.id == window.id else { throw Failure("Cannot target '\(name)' on \(window)") }
    let inset: CGFloat = name == "Close window" ? 18.5 : 88.5
    let point = CGPoint(x: window.frame.maxX - inset, y: window.frame.minY + 22)
    print("Clicking '\(name)' at \(point) on \(window); AX trusted: \(AXIsProcessTrusted())")
    let source = CGEventSource(stateID: .hidSystemState)
    // A just-restored WKWebView can still be mounting. Never send another click after the window hides.
    for _ in 0..<10 {
        guard let current = workspace(pid) else { return }
        guard current.id == window.id, NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else {
            throw Failure("Window or frontmost app changed before the title-bar click")
        }
        for type: CGEventType in [.mouseMoved, .leftMouseDown, .leftMouseUp] {
            guard let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: .left) else {
                throw Failure("Could not generate title-bar mouse event")
            }
            event.setIntegerValueField(.mouseEventClickState, value: 1)
            event.post(tap: .cghidEventTap)
            RunLoop.current.run(until: Date().addingTimeInterval(0.04))
        }
        RunLoop.current.run(until: Date().addingTimeInterval(0.6))
    }
}

func pressCommand(_ key: CGKeyCode) throws {
    let source = CGEventSource(stateID: .hidSystemState)
    for (code, down, command) in [(CGKeyCode(55), true, true), (key, true, true), (key, false, true), (CGKeyCode(55), false, false)] {
        guard let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else {
            throw Failure("Could not generate Command shortcut")
        }
        if code == 55 { event.type = .flagsChanged }
        event.flags = command ? .maskCommand : []
        event.post(tap: .cghidEventTap)
        RunLoop.current.run(until: Date().addingTimeInterval(0.04))
    }
}

func check(_ url: URL) throws {
    guard ProcessInfo.processInfo.environment["GITHUB_ACTIONS"] == "true",
          let bundle = Bundle(url: url), let identifier = bundle.bundleIdentifier, let executable = bundle.executableURL,
          NSRunningApplication.runningApplications(withBundleIdentifier: identifier).isEmpty else {
        throw Failure("This check requires an isolated macOS runner and an unused app bundle.")
    }
    let files = FileManager.default
    let support = try files.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
    let config = support.appendingPathComponent(identifier)
    try files.createDirectory(at: config, withIntermediateDirectories: true)
    let preferences = config.appendingPathComponent("background.json")
    try Data(#"{"keep_running":true,"launch_at_login":false}"#.utf8).write(to: preferences, options: .withoutOverwriting)
    defer { try? files.removeItem(at: preferences) }

    let diagnosticDir = files.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try files.createDirectory(at: diagnosticDir, withIntermediateDirectories: true)
    defer { try? files.removeItem(at: diagnosticDir) }
    let appLog = diagnosticDir.appendingPathComponent("app.log")
    try Data().write(to: appLog)
    let output = try FileHandle(forWritingTo: appLog)
    defer { try? output.close() }
    let main = try launch(executable, ["--background"], output: output)
    defer { if main.isRunning { main.terminate() } }
    let pid = main.processIdentifier
    try until("Background app did not finish launching") {
        NSRunningApplication(processIdentifier: pid)?.isFinishedLaunching == true
    }
    let duplicate = try launch(executable, ["--background"])
    try until("Second background launch did not yield to the existing process") { !duplicate.isRunning }
    guard main.isRunning, duplicate.terminationStatus == 0, workspace(pid) == nil else {
        throw Failure("Background launch showed a workspace or replaced the original process")
    }
    func reopen() throws {
        let open = try launch(URL(fileURLWithPath: "/usr/bin/open"), ["-a", url.path])
        try until("Launch Services open did not finish") { !open.isRunning }
        guard open.terminationStatus == 0 else { throw Failure("Could not open the bundle") }
        try until("Finder/Dock reopen did not show and focus the original process \(pid)\n" +
            describeReopen(pid, log: appLog, sampleURL: diagnosticDir.appendingPathComponent("main.sample"))) {
            main.isRunning && workspace(pid) != nil && NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
        }
        print("Workspace visible and frontmost in original process \(pid)")
    }
    try reopen()
    guard let running = NSRunningApplication(processIdentifier: pid) else { throw Failure("App exited after reopen") }
    guard CGPreflightPostEventAccess() else {
        throw Failure("The isolated Mac runner needs event posting to exercise the app's real window controls")
    }
    for action in ["Close window", "Minimize window", "Command-W", "Command-M"] {
        guard let window = workspace(pid), NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else {
            throw Failure("Original app is not frontmost before \(action)")
        }
        if action == "Command-W" || action == "Command-M" {
            print("Posting \(action) to frontmost process \(pid), \(window)")
            try pressCommand(action == "Command-W" ? 13 : 46)
        } else {
            try pressTitleButton(action, pid: pid, window: window)
        }
        try until("\(action) left \(String(describing: workspace(pid))) on screen; original \(window), frontmost PID \(NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1)") {
            workspace(pid) == nil
        }
        guard main.isRunning else { throw Failure("\(action) exited the original background process \(pid)") }
        print("\(action) hid \(window) with process \(pid) still running")
        try reopen()
    }
    guard running.terminate() else { throw Failure("Could not request explicit Quit") }
    try until("Explicit Quit left the app running") { !main.isRunning }
    print("Explicit Quit exited process \(pid)")
}

// Use the installed app's own WKWebView and native playback check under its real identity.
func checkPackagedPlayback(_ url: URL) throws {
    let env = ProcessInfo.processInfo.environment
    guard env["GITHUB_ACTIONS"] == "true", env["RUNNER_ENVIRONMENT"] == "github-hosted",
          let bundle = Bundle(url: url), bundle.bundleIdentifier == "com.copilot.desktop",
          NSRunningApplication.runningApplications(withBundleIdentifier: "com.copilot.desktop").isEmpty else {
        throw Failure("Packaged playback requires a disposable Mac with no other CoRuby running.")
    }
    guard AXIsProcessTrusted() else {
        print("::notice::Packaged playback unverified: the runner cannot operate the app's accessibility controls.")
        return
    }
    let open = try launch(URL(fileURLWithPath: "/usr/bin/open"), [url.path])
    open.waitUntilExit()
    guard open.terminationStatus == 0 else { throw Failure("Launch Services could not open the installed app.") }
    var instance: NSRunningApplication?
    try until("Installed CoRuby did not open") {
        instance = NSRunningApplication.runningApplications(withBundleIdentifier: "com.copilot.desktop")
            .first { $0.bundleURL?.resolvingSymlinksInPath() == url.resolvingSymlinksInPath() }
        return instance?.isFinishedLaunching == true
    }
    guard let running = instance else { throw Failure("The installed app exited.") }
    defer { _ = running.terminate() }
    let app = AXUIElementCreateApplication(running.processIdentifier)
    AXUIElementSetMessagingTimeout(app, 0.5)
    var playback: AXUIElement?
    try until("The installed app did not expose its playback Test button") {
        playback = webButton(app, name: "Plays a short tone on this device to check the app hears it")
        return playback != nil
    }
    guard let button = playback, AXUIElementPerformAction(button, kAXPressAction as CFString) == .success else {
        throw Failure("Could not press the app's playback Test button.")
    }
    try until("The installed app produced no playback verdict", timeout: 65) {
        webButton(app, name: "Session audio test: Ready") != nil ||
        webButton(app, name: "Session audio test: Check device") != nil ||
        NSWorkspace.shared.frontmostApplication?.bundleIdentifier == "com.apple.SecurityAgent" ||
        NSWorkspace.shared.frontmostApplication?.bundleIdentifier == "com.apple.UserNotificationCenter"
    }
    if webButton(app, name: "Session audio test: Ready") != nil {
        print("PACKAGED_AUDIO_VERIFIED: installed CoRuby heard playback after one press of Test.")
    } else if webButton(app, name: "System audio settings") != nil ||
                ["com.apple.SecurityAgent", "com.apple.UserNotificationCenter"].contains(NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? "") {
        print("::notice::Packaged playback unverified: macOS requires recording permission for the installed app on this runner.")
    } else {
        throw Failure("The installed app reported a playback failure.")
    }
}

do {
    let args = Array(CommandLine.arguments.dropFirst())
    if args.count == 2 && args[0] == "--playback" {
        try checkPackagedPlayback(URL(fileURLWithPath: args[1], isDirectory: true))
    } else if args.count == 1 {
        try check(URL(fileURLWithPath: args[0]))
    } else {
        throw Failure("Expected [--playback] and the packaged .app path")
    }
} catch {
    print("macOS app lifecycle: \(error.localizedDescription)")
    exit(1)
}
