// Run from apps/desktop with the built dist served on a loopback HTTP port.
import AppKit
import WebKit

@MainActor
final class PageNavigation: NSObject, WKNavigationDelegate {
    private var completion: CheckedContinuation<Void, Error>?

    func load(_ view: WKWebView, url: URL) async throws {
        view.navigationDelegate = self
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            completion = continuation
            view.load(URLRequest(url: url))
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        completion?.resume()
        completion = nil
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        completion?.resume(throwing: error)
        completion = nil
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        completion?.resume(throwing: error)
        completion = nil
    }
}

struct WorkspaceCase {
    let width: Int
    let height: Int
    let account: String
    let stages: [String]
}

@MainActor
func checkWorkspace(origin: URL, output: URL) async throws -> Bool {
    let fixture = try String(contentsOfFile: "scripts/workspace-webkit-fixture.js", encoding: .utf8)
    let cases = [
        WorkspaceCase(width: 640, height: 560, account: "signed-out", stages: ["onboarding"]),
        WorkspaceCase(width: 720, height: 560, account: "signed-out", stages: ["onboarding"]),
        WorkspaceCase(width: 800, height: 700, account: "signed-out", stages: ["onboarding"]),
        WorkspaceCase(width: 800, height: 700, account: "signed-in", stages: ["tour", "session", "direct-audio-start", "microphone-recovery", "audio"]),
        WorkspaceCase(width: 1100, height: 800, account: "signed-in", stages: ["tour", "session", "calendar", "agents", "history", "settings", "account"]),
        WorkspaceCase(width: 640, height: 460, account: "signed-in", stages: ["tour", "session", "support"]),
        WorkspaceCase(width: 640, height: 400, account: "signed-in", stages: ["overlay"]),
        WorkspaceCase(width: 420, height: 520, account: "signed-in", stages: ["overlay-reading"]),
        WorkspaceCase(width: 900, height: 520, account: "signed-in", stages: ["overlay-reading"]),
    ]
    try FileManager.default.createDirectory(at: output, withIntermediateDirectories: true)
    var results: [[String: Any]] = []
    var passed = true
    for layout in cases {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController.addUserScript(WKUserScript(source: fixture, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        let frame = NSRect(x: 0, y: 0, width: CGFloat(layout.width), height: CGFloat(layout.height))
        let view = WKWebView(frame: frame, configuration: config)
        let window = NSWindow(contentRect: frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = view
        window.orderFrontRegardless()
        var url = URLComponents(url: origin, resolvingAgainstBaseURL: false)!
        url.queryItems = [URLQueryItem(name: "account", value: layout.account)]
        if layout.stages.first?.hasPrefix("overlay") == true { url.fragment = "overlay" }
        if layout.stages == ["overlay-reading"] { url.queryItems?.append(URLQueryItem(name: "reading", value: "1")) }
        let navigation = PageNavigation()
        try await navigation.load(view, url: url.url!)
        for stage in layout.stages {
            let id = "\(layout.width)x\(layout.height)-\(layout.account)-\(stage)"
            do {
                let result = try await view.callAsyncJavaScript("""
                    return await (stage.startsWith('overlay') ? window.inspectOverlay() : window.inspectWorkspace(stage));
                    """, arguments: ["stage": stage], in: nil, contentWorld: .page)
                guard let report = result as? [String: Any], let problems = report["problems"] as? [String],
                      let size = report["viewport"] as? [Int] else {
                    throw NSError(domain: "Layout", code: 1, userInfo: [NSLocalizedDescriptionKey: "Missing measurements for \(id)"])
                }
                let dimensionsMatch = size == [layout.width, layout.height]
                passed = passed && problems.isEmpty && dimensionsMatch
                results.append(report)
                let data = try JSONSerialization.data(withJSONObject: report, options: [.sortedKeys])
                print("\(id) \(String(decoding: data, as: UTF8.self))")
                if !dimensionsMatch { print("Unexpected CSS viewport \(size) for \(id)") }
                let image = try await view.takeSnapshot(configuration: nil)
                guard let tiff = image.tiffRepresentation, let bitmap = NSBitmapImageRep(data: tiff),
                      let png = bitmap.representation(using: .png, properties: [:]) else {
                    throw NSError(domain: "Layout", code: 2, userInfo: [NSLocalizedDescriptionKey: "Could not encode \(id).png"])
                }
                try png.write(to: output.appendingPathComponent(id + ".png"))
            } catch {
                passed = false
                let problem = "\(id): \(error)"
                results.append(["stage": stage, "problems": [problem]])
                print(problem)
            }
        }
        window.orderOut(nil)
        window.close()
    }
    let summary: [String: Any] = [
        "os": ProcessInfo.processInfo.operatingSystemVersionString,
        "webkit": Bundle(for: WKWebView.self).infoDictionary?["CFBundleVersion"] ?? "unknown",
        "results": results,
    ]
    try JSONSerialization.data(withJSONObject: summary, options: [.prettyPrinted, .sortedKeys])
        .write(to: output.appendingPathComponent("layout.json"))
    return passed
}

guard CommandLine.arguments.count == 3, let origin = URL(string: CommandLine.arguments[1]) else {
    print("Usage: swift scripts/workspace-webkit.swift <loopback-origin> <output-directory>")
    exit(2)
}
let output = URL(fileURLWithPath: CommandLine.arguments[2], isDirectory: true)
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
Task { @MainActor in
    do {
        let success = try await checkWorkspace(origin: origin, output: output)
        exit(success ? 0 : 1)
    } catch {
        print("Workspace WebKit test could not finish: \(error)")
        exit(1)
    }
}
app.run()
