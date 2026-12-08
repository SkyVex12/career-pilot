// Exercise the packaged app through Launch Services and WindowServer on an isolated CI Mac.
import AppKit
import CoreGraphics

struct Failure: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

func until(_ message: String, _ condition: () -> Bool) throws {
    let deadline = Date().addingTimeInterval(15)
    while !condition() {
        if Date() >= deadline { throw Failure(message) }
        RunLoop.current.run(until: Date().addingTimeInterval(0.1))
    }
}

func launch(_ executable: URL, _ arguments: [String]) throws -> Process {
    let process = Process()
    process.executableURL = executable
    process.arguments = arguments
    try process.run()
    return process
}

func hasWorkspace(_ pid: pid_t) -> Bool {
    let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    let windows = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] ?? []
    return windows.contains { window in
        guard (window[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
              let bounds = window[kCGWindowBounds as String] as? [String: NSNumber] else { return false }
        return (bounds["Width"]?.doubleValue ?? 0) >= 395 && (bounds["Height"]?.doubleValue ?? 0) >= 235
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

    let main = try launch(executable, ["--background"])
    defer { if main.isRunning { main.terminate() } }
    let pid = main.processIdentifier
    try until("Background app did not finish launching") {
        NSRunningApplication(processIdentifier: pid)?.isFinishedLaunching == true
    }
    let duplicate = try launch(executable, ["--background"])
    try until("Second background launch did not yield to the existing process") { !duplicate.isRunning }
    guard main.isRunning, duplicate.terminationStatus == 0, !hasWorkspace(pid) else {
        throw Failure("Background launch showed a workspace or replaced the original process")
    }
    func reopen() throws {
        let open = try launch(URL(fileURLWithPath: "/usr/bin/open"), ["-a", url.path])
        try until("Launch Services open did not finish") { !open.isRunning }
        guard open.terminationStatus == 0 else { throw Failure("Could not open the bundle") }
        try until("Finder/Dock reopen did not show and focus the original process \(pid)") {
            main.isRunning && hasWorkspace(pid) && NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
        }
        print("Workspace visible and frontmost in original process \(pid)")
    }
    try reopen()
    guard let running = NSRunningApplication(processIdentifier: pid) else { throw Failure("App exited after reopen") }
    // Typing a shortcut requires Accessibility. The background launch above exercises the hidden window on every runner.
    if CGPreflightPostEventAccess() {
        for (key, action) in [(CGKeyCode(13), "Close Window"), (CGKeyCode(46), "Minimize")] {
            for down in [true, false] {
                guard let keyEvent = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: down) else {
                    throw Failure("Could not generate \(action)")
                }
                keyEvent.flags = .maskCommand
                keyEvent.postToPid(pid)
            }
            try until("\(action) did not hide the workspace") { !hasWorkspace(pid) }
            guard main.isRunning else { throw Failure("\(action) stopped the background process") }
            try reopen()
        }
    } else {
        print("Shortcut injection unavailable. Testing native application hide and Finder reopen.")
        guard running.hide() else { throw Failure("Could not hide the app") }
        try until("Hidden app still shows its workspace") { !hasWorkspace(pid) }
        try reopen()
    }
    guard running.terminate() else { throw Failure("Could not request explicit Quit") }
    try until("Explicit Quit left the app running") { !main.isRunning }
    print("Explicit Quit exited process \(pid)")
}

do {
    guard CommandLine.arguments.count == 2 else { throw Failure("Expected the packaged .app path") }
    try check(URL(fileURLWithPath: CommandLine.arguments[1]))
} catch {
    print("macOS app lifecycle: \(error.localizedDescription)")
    exit(1)
}
