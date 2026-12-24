import AVFoundation
import Cocoa
import Speech
@preconcurrency import UserNotifications
import WebKit

let agentLabel = "app.kerfl.engine"
let home = FileManager.default.homeDirectoryForCurrentUser
let kerflHome = home.appendingPathComponent(".kerfl")
let logURL = kerflHome.appendingPathComponent("engine.log")
let agentPlistURL = home.appendingPathComponent("Library/LaunchAgents/\(agentLabel).plist")
let launchDomain = "gui/\(getuid())"
let launchService = "\(launchDomain)/\(agentLabel)"
let debug = ProcessInfo.processInfo.environment["KERFL_APP_DEBUG"] != nil

func note(_ message: String) {
    guard debug else { return }
    print("[kerfl-app] \(message)")
    fflush(stdout)
}

/// The port the engine listens on, read from `~/.kerfl/config.json` the same way the engine reads it.
func enginePort() -> Int {
    guard let data = try? Data(contentsOf: kerflHome.appendingPathComponent("config.json")),
          let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let port = object["port"] as? Int else { return 4455 }
    return port
}

@discardableResult
func launchctl(_ arguments: [String]) -> (status: Int32, output: String) {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/bin/launchctl")
    process.arguments = arguments
    let pipe = Pipe()
    process.standardOutput = pipe
    process.standardError = pipe
    do { try process.run() } catch { return (-1, "\(error)") }
    let data = pipe.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()
    return (process.terminationStatus, String(decoding: data, as: UTF8.self))
}

func engineIsRunning() -> Bool {
    let result = launchctl(["print", launchService])
    return result.status == 0 && result.output.contains("state = running")
}

func waitUntil(_ seconds: Double, _ condition: () -> Bool) -> Bool {
    let deadline = Date().addingTimeInterval(seconds)
    while Date() < deadline {
        if condition() { return true }
        Thread.sleep(forTimeInterval: 0.2)
    }
    return condition()
}

func loginShell() -> String {
    if let entry = getpwuid(getuid()), let shell = entry.pointee.pw_shell { return String(cString: shell) }
    return "/bin/zsh"
}

/// Registers the engine with launchd so it runs on its own: it starts at login, keeps running when this
/// window app quits, and comes back if it crashes. It starts through the login shell, so the agents it runs
/// find the same programs a Terminal tab does. Returns an error message, or nil when the engine is up.
func startEngine() -> String? {
    guard let engine = Bundle.main.url(forResource: "kerfl-engine", withExtension: nil)?.path else {
        return "The engine is missing from the app. Rebuild it with `bun run app`."
    }
    let files = FileManager.default
    try? files.createDirectory(at: kerflHome, withIntermediateDirectories: true)
    try? files.createDirectory(at: agentPlistURL.deletingLastPathComponent(), withIntermediateDirectories: true)
    let plist: [String: Any] = [
        "Label": agentLabel,
        "ProgramArguments": [loginShell(), "-l", "-i", "-c", "exec \"$0\"", engine],
        "EnvironmentVariables": ["NODE_ENV": "production"],
        "WorkingDirectory": home.path,
        "RunAtLoad": true,
        "KeepAlive": ["SuccessfulExit": false],
        "ProcessType": "Interactive",
        "StandardOutPath": logURL.path,
        "StandardErrorPath": logURL.path,
    ]
    guard let data = try? PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0) else {
        return "Could not write the engine's launch file."
    }
    if (try? Data(contentsOf: agentPlistURL)) != data {
        note("writing \(agentPlistURL.path)")
        launchctl(["bootout", launchService])
        _ = waitUntil(15) { launchctl(["print", launchService]).status != 0 }
        do { try data.write(to: agentPlistURL) } catch { return "Could not write \(agentPlistURL.path): \(error.localizedDescription)" }
    }
    if launchctl(["print", launchService]).status != 0 {
        let loaded = launchctl(["bootstrap", launchDomain, agentPlistURL.path])
        note("bootstrap: \(loaded.status) \(loaded.output)")
        if loaded.status != 0 { return "launchd would not load the engine: \(loaded.output)" }
    }
    if !engineIsRunning() { launchctl(["kickstart", launchService]) }
    return nil
}

/// Stops the engine. Open terminals end and what was said in them is copied into the chat first.
func stopEngine() {
    launchctl(["kill", "SIGTERM", launchService])
    _ = waitUntil(10) { !engineIsRunning() }
}

func colorFromHex(_ hex: Int) -> NSColor {
    NSColor(srgbRed: CGFloat((hex >> 16) & 0xff) / 255, green: CGFloat((hex >> 8) & 0xff) / 255, blue: CGFloat(hex & 0xff) / 255, alpha: 1)
}

/// The page's sidebar colour, so the title bar and the moment before the page draws match it.
let sideColor = NSColor(name: nil) { appearance in
    appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? colorFromHex(0x181716) : colorFromHex(0xf3f2ef)
}

/// Gives the page what a browser would and the app window lacks: copying through the Mac's clipboard, a
/// `SpeechRecognition` that listens through macOS, shaped like the browser's so the page's dictation code runs
/// unchanged, and `kerflApp.notify` for macOS notifications. The app reports each transcript as a single result
/// holding everything heard so far.
let bridgeScript = """
(() => {
  const post = (message) => window.webkit.messageHandlers.kerfl.postMessage(message);
  let active = null;
  class MacSpeechRecognition {
    constructor() { this.continuous = false; this.interimResults = false; this.lang = ""; this.onresult = null; this.onerror = null; this.onend = null; }
    start() { active = this; post({ type: "speech-start", lang: this.lang || navigator.language }); }
    stop() { post({ type: "speech-stop" }); }
    abort() { post({ type: "speech-stop" }); }
  }
  window.SpeechRecognition = MacSpeechRecognition;
  window.webkitSpeechRecognition = MacSpeechRecognition;
  window.__kerflSpeech = (update) => {
    const recognition = active;
    if (!recognition) return;
    if (typeof update.text === "string") {
      const result = [{ transcript: update.text }];
      result.isFinal = Boolean(update.final);
      recognition.onresult?.({ resultIndex: 0, results: [result] });
    }
    if (update.error) recognition.onerror?.({ error: update.error, message: update.message });
    if (update.end) { active = null; recognition.onend?.(); }
  };
  window.kerflApp = {
    notify: (title, body, session, key, always) =>
      post({ type: "notify", title: String(title), body: String(body), session: session ? String(session) : "", id: key ? String(key) : "", always: Boolean(always) }),
  };
  const writeText = (text) => { post({ type: "copy", text: String(text) }); return Promise.resolve(); };
  try {
    if (navigator.clipboard) navigator.clipboard.writeText = writeText;
    else Object.defineProperty(navigator, "clipboard", { value: { writeText } });
  } catch {}
})();
"""

func waitingPage(_ title: String, _ detail: String) -> String {
    """
    <!doctype html><meta charset="utf-8"><style>
    :root { color-scheme: light dark; }
    body { margin: 0; height: 100vh; display: grid; place-items: center; font: 15px/1.5 -apple-system, sans-serif;
           background: #f3f2ef; color: #1b1a18; }
    @media (prefers-color-scheme: dark) { body { background: #181716; color: #edece7; } }
    div { max-width: 460px; text-align: center; } p { opacity: .65; white-space: pre-wrap; }
    </style><div><h2>\(title)</h2><p>\(detail)</p></div>
    """
}

/// Copies microphone audio into the request. Built outside the main actor because the audio engine calls it on
/// its own thread.
func feeding(_ request: SFSpeechAudioBufferRecognitionRequest) -> AVAudioNodeTapBlock {
    { buffer, _ in request.append(buffer) }
}

/// Hands each recognizer callback to `handle` on the main queue. Built outside the main actor because the
/// recognizer calls it on a queue of its own.
func onMainQueue(_ handle: @escaping @MainActor (String?, Bool, NSError?) -> Void) -> (SFSpeechRecognitionResult?, Error?) -> Void {
    { result, error in
        let text = result?.bestTranscription.formattedString
        let isFinal = result?.isFinal ?? false
        let failure = error as NSError?
        DispatchQueue.main.async { MainActor.assumeIsolated { handle(text, isFinal, failure) } }
    }
}

/// Listens through the microphone and turns speech into text with macOS's recognizer, on the Mac itself where
/// the language allows. Each update carries the whole transcript so far; `end` comes last, once.
@MainActor
final class Dictation {
    struct Update: Encodable {
        var text: String?
        var final = false
        var error: String?
        var message: String?
        var end = false
    }

    private let engine = AVAudioEngine()
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private var lastText = ""
    private let send: (Update) -> Void

    init(send: @escaping (Update) -> Void) { self.send = send }

    func start(language: String) {
        if task != nil { return }
        SFSpeechRecognizer.requestAuthorization { status in
            DispatchQueue.main.async {
                guard status == .authorized else {
                    return self.fail("not-allowed", "Speech recognition is off for KerfL. Turn it on in System Settings → Privacy & Security → Speech Recognition, then try again.")
                }
                AVCaptureDevice.requestAccess(for: .audio) { granted in
                    DispatchQueue.main.async {
                        guard granted else {
                            return self.fail("not-allowed", "KerfL can't use the microphone. Turn it on in System Settings → Privacy & Security → Microphone, then try again.")
                        }
                        self.listen(language: language)
                    }
                }
            }
        }
    }

    func stop() {
        guard task != nil else { return }
        stopAudio()
        request?.endAudio()
    }

    private func listen(language: String) {
        let recognizer = SFSpeechRecognizer(locale: Locale(identifier: language)) ?? SFSpeechRecognizer()
        guard let recognizer, recognizer.isAvailable else {
            return fail("service-not-allowed", "Speech recognition isn't available for this language right now.")
        }
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.channelCount > 0, format.sampleRate > 0 else {
            return fail("audio-capture", "No microphone was found.")
        }
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        if recognizer.supportsOnDeviceRecognition { request.requiresOnDeviceRecognition = true }
        input.installTap(onBus: 0, bufferSize: 1024, format: format, block: feeding(request))
        engine.prepare()
        do {
            try engine.start()
        } catch {
            input.removeTap(onBus: 0)
            return fail("audio-capture", "The microphone would not start: \(error.localizedDescription)")
        }
        self.request = request
        lastText = ""
        task = recognizer.recognitionTask(with: request, resultHandler: onMainQueue { [weak self] text, isFinal, failure in
            self?.heard(text, isFinal: isFinal, error: failure)
        })
    }

    private func heard(_ text: String?, isFinal: Bool, error: NSError?) {
        guard task != nil else { return }
        if let text {
            lastText = text
            send(Update(text: text, final: isFinal))
        }
        guard isFinal || error != nil else { return }
        if let error, !isFinal {
            if lastText.isEmpty {
                send(Update(error: "no-speech"))
            } else {
                send(Update(text: lastText, final: true))
                note("speech ended: \(error.domain) \(error.code) \(error.localizedDescription)")
            }
        }
        finish()
    }

    private func fail(_ code: String, _ message: String) {
        note("dictation: \(message)")
        send(Update(error: code, message: message))
        finish()
    }

    private func stopAudio() {
        if engine.isRunning { engine.stop() }
        engine.inputNode.removeTap(onBus: 0)
    }

    private func finish() {
        stopAudio()
        task?.cancel()
        task = nil
        request = nil
        send(Update(end: true))
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, UNUserNotificationCenterDelegate {
    var window: NSWindow!
    var webView: WKWebView!
    let base = URL(string: "http://127.0.0.1:\(enginePort())/")!
    var waiting = false
    /// The session a clicked notification is about, until the page is there to open it.
    var clickedSession: String?
    var pageIsThere = false
    lazy var dictation = Dictation { [weak self] update in self?.sendSpeech(update) }

    func sendSpeech(_ update: Dictation.Update) {
        guard let data = try? JSONEncoder().encode(update), let json = String(data: data, encoding: .utf8) else { return }
        webView.evaluateJavaScript("window.__kerflSpeech?.(\(json))")
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        UNUserNotificationCenter.current().delegate = self
        buildMenu()
        buildWindow()
        connect(starting: true)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        window.makeKeyAndOrderFront(nil)
        return true
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        sender.orderOut(nil)
        return false
    }

    func buildWindow() {
        let config = WKWebViewConfiguration()
        let content = WKUserContentController()
        content.addUserScript(WKUserScript(source: bridgeScript, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        content.add(self, name: "kerfl")
        config.userContentController = content
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")

        webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.setValue(false, forKey: "drawsBackground")
        if #available(macOS 13.3, *) { webView.isInspectable = true }

        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1400, height: 900),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "KerfL"
        window.minSize = NSSize(width: 860, height: 560)
        window.titlebarAppearsTransparent = true
        window.backgroundColor = sideColor
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.contentView = webView
        window.center()
        window.setFrameAutosaveName("KerfL main window")
        window.makeKeyAndOrderFront(nil)
    }

    /// Shows a waiting page, makes sure the engine is running, then opens the page once the engine answers.
    func connect(starting: Bool) {
        if waiting { return }
        waiting = true
        webView.loadHTMLString(waitingPage("Starting KerfL…", ""), baseURL: nil)
        let base = self.base
        DispatchQueue.global().async {
            let problem = starting ? startEngine() : nil
            let up = problem == nil && waitUntil(30) { Self.answers(base) }
            DispatchQueue.main.async {
                self.waiting = false
                if up {
                    self.webView.load(URLRequest(url: base))
                } else {
                    let detail = problem ?? "The engine did not answer at \(base.absoluteString).\nIts log is at \(logURL.path) (KerfL menu → Open Engine Log)."
                    self.webView.loadHTMLString(waitingPage("KerfL could not start", detail), baseURL: nil)
                }
            }
        }
    }

    nonisolated static func answers(_ base: URL) -> Bool {
        var request = URLRequest(url: base.appendingPathComponent("api/state"))
        request.timeoutInterval = 2
        let done = DispatchSemaphore(value: 0)
        var ok = false
        URLSession.shared.dataTask(with: request) { _, response, _ in
            ok = (response as? HTTPURLResponse)?.statusCode == 200
            done.signal()
        }.resume()
        _ = done.wait(timeout: .now() + 3)
        return ok
    }

    func isOwnPage(_ url: URL?) -> Bool {
        guard let url else { return false }
        if ["about", "data", "blob"].contains(url.scheme ?? "") { return true }
        return ["127.0.0.1", "localhost"].contains(url.host ?? "") && url.port == base.port
    }

    // MARK: Menu actions

    /// A menu item that runs the page's own shortcut for `key`, so the menu and the keyboard do the same thing.
    func pageShortcut(_ title: String, key: String) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: #selector(runPageShortcut(_:)), keyEquivalent: key)
        item.representedObject = key
        item.target = self
        return item
    }

    @objc func runPageShortcut(_ sender: NSMenuItem) {
        guard let key = sender.representedObject as? String, let data = try? JSONEncoder().encode(key), let json = String(data: data, encoding: .utf8) else { return }
        window.makeKeyAndOrderFront(nil)
        webView.evaluateJavaScript("window.__kerflShortcut?.(\(json))")
    }

    @objc func reload(_ sender: Any?) {
        if Self.answers(base) { webView.reload() } else { connect(starting: true) }
    }

    @objc func restartEngine(_ sender: Any?) {
        webView.loadHTMLString(waitingPage("Restarting the engine…", "Open terminals end, and what was said in them is copied into the chat."), baseURL: nil)
        DispatchQueue.global().async {
            stopEngine()
            DispatchQueue.main.async { self.connect(starting: true) }
        }
    }

    @objc func quitAndStopEngine(_ sender: Any?) {
        DispatchQueue.global().async {
            stopEngine()
            DispatchQueue.main.async { NSApp.terminate(nil) }
        }
    }

    @objc func openLog(_ sender: Any?) {
        NSWorkspace.shared.open(logURL)
    }

    @objc func openInBrowser(_ sender: Any?) {
        NSWorkspace.shared.open(webView.url.flatMap { isOwnPage($0) && $0.scheme == "http" ? $0 : nil } ?? base)
    }

    @objc func zoomIn(_ sender: Any?) { webView.pageZoom = min(webView.pageZoom + 0.1, 2) }
    @objc func zoomOut(_ sender: Any?) { webView.pageZoom = max(webView.pageZoom - 0.1, 0.6) }
    @objc func actualSize(_ sender: Any?) { webView.pageZoom = 1 }

    func buildMenu() {
        let main = NSMenu()

        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "About KerfL", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Restart Engine", action: #selector(restartEngine(_:)), keyEquivalent: "")
        appMenu.addItem(withTitle: "Open Engine Log", action: #selector(openLog(_:)), keyEquivalent: "")
        appMenu.addItem(withTitle: "Open in Browser", action: #selector(openInBrowser(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Hide KerfL", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let hideOthers = appMenu.addItem(withTitle: "Hide Others", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
        hideOthers.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(withTitle: "Show All", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Quit KerfL (engine keeps running)", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let quitAll = appMenu.addItem(withTitle: "Quit KerfL and Stop Engine", action: #selector(quitAndStopEngine(_:)), keyEquivalent: "q")
        quitAll.keyEquivalentModifierMask = [.command, .option]
        main.addItem(withTitle: "KerfL", action: nil, keyEquivalent: "").submenu = appMenu

        let file = NSMenu(title: "File")
        file.addItem(pageShortcut("New Session", key: "n"))
        file.addItem(pageShortcut("Search Sessions", key: "k"))
        main.addItem(withTitle: "File", action: nil, keyEquivalent: "").submenu = file

        let edit = NSMenu(title: "Edit")
        edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        let redo = edit.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        edit.addItem(.separator())
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        let pastePlain = edit.addItem(withTitle: "Paste and Match Style", action: #selector(NSTextView.pasteAsPlainText(_:)), keyEquivalent: "v")
        pastePlain.keyEquivalentModifierMask = [.command, .option, .shift]
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        edit.addItem(.separator())
        edit.addItem(pageShortcut("Find in Conversation", key: "f"))
        main.addItem(withTitle: "Edit", action: nil, keyEquivalent: "").submenu = edit

        let view = NSMenu(title: "View")
        view.addItem(pageShortcut("Show or Hide Sidebar", key: "b"))
        view.addItem(pageShortcut("Show or Hide Session Details", key: "\\"))
        view.addItem(pageShortcut("Keyboard Shortcuts", key: "/"))
        view.addItem(.separator())
        view.addItem(withTitle: "Reload", action: #selector(reload(_:)), keyEquivalent: "r")
        view.addItem(.separator())
        view.addItem(withTitle: "Actual Size", action: #selector(actualSize(_:)), keyEquivalent: "0")
        view.addItem(withTitle: "Zoom In", action: #selector(zoomIn(_:)), keyEquivalent: "=")
        view.addItem(withTitle: "Zoom Out", action: #selector(zoomOut(_:)), keyEquivalent: "-")
        view.addItem(.separator())
        let fullScreen = view.addItem(withTitle: "Enter Full Screen", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
        fullScreen.keyEquivalentModifierMask = [.command, .control]
        main.addItem(withTitle: "View", action: nil, keyEquivalent: "").submenu = view

        let windows = NSMenu(title: "Window")
        windows.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windows.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windows.addItem(withTitle: "Zoom", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        windows.addItem(.separator())
        windows.addItem(withTitle: "Bring All to Front", action: #selector(NSApplication.arrangeInFront(_:)), keyEquivalent: "")
        main.addItem(withTitle: "Window", action: nil, keyEquivalent: "").submenu = windows
        NSApp.windowsMenu = windows

        NSApp.mainMenu = main
    }

    // MARK: Page bridge

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard isOwnPage(message.frameInfo.request.url) || message.frameInfo.securityOrigin.host == "127.0.0.1",
              let body = message.body as? [String: Any], let type = body["type"] as? String else { return }
        switch type {
        case "copy":
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(body["text"] as? String ?? "", forType: .string)
        case "speech-start":
            dictation.start(language: body["lang"] as? String ?? Locale.current.identifier)
        case "speech-stop":
            dictation.stop()
        case "notify":
            notify(Notice(body), always: body["always"] as? Bool ?? false)
        default:
            break
        }
    }

    // MARK: Notifications

    /// Shows a macOS notification, asking for permission the first time. With KerfL in front it is left out, unless
    /// `always` says that the page does not show what it is about.
    func notify(_ notice: Notice, always: Bool) {
        if !always && NSApp.isActive && window.isVisible { return }
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { granted, _ in
            if granted { UNUserNotificationCenter.current().add(notice.request) }
        }
    }

    /// Clicking a notification brings KerfL forward on the session it was about. macOS starts KerfL for it when needed.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        let session = response.notification.request.content.userInfo["session"] as? String ?? ""
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                NSApp.activate(ignoringOtherApps: true)
                self.window.makeKeyAndOrderFront(nil)
                if !session.isEmpty { self.clickedSession = session }
                self.openClickedSession()
            }
        }
        completionHandler()
    }

    func openClickedSession() {
        guard pageIsThere, let session = clickedSession, let data = try? JSONEncoder().encode(session), let json = String(data: data, encoding: .utf8) else { return }
        clickedSession = nil
        webView.evaluateJavaScript("window.__kerflOpenSession?.(\(json))")
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .sound])
    }

    // MARK: Navigation

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        if isOwnPage(action.request.url) || action.request.url == nil {
            decisionHandler(.allow)
        } else {
            if let url = action.request.url { NSWorkspace.shared.open(url) }
            decisionHandler(.cancel)
        }
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        pageIsThere = false
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard webView.url?.scheme == "http" else { return }
        pageIsThere = true
        openClickedSession()
        guard debug else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { self.debugProbe() }
    }

    /// With KERFL_APP_DEBUG set, prints what the page sees and saves a picture of it beside the engine log.
    func debugProbe() {
        let probe = "JSON.stringify({ speech: window.SpeechRecognition?.name, bridge: typeof window.__kerflSpeech, clipboard: typeof navigator.clipboard?.writeText, sessions: document.getElementById('session-list')?.childElementCount, accounts: document.querySelectorAll('#panel .account').length })"
        webView.evaluateJavaScript(probe) { result, error in note("page: \(result ?? error ?? "nothing")") }
        webView.takeSnapshot(with: nil) { image, error in
            guard let image, let tiff = image.tiffRepresentation, let png = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]) else {
                note("snapshot failed: \(error?.localizedDescription ?? "no image")")
                return
            }
            let url = kerflHome.appendingPathComponent("app-snapshot.png")
            try? png.write(to: url)
            note("snapshot: \(url.path)")
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        note("load failed: \(error.localizedDescription)")
        connect(starting: true)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        webView.reload()
    }

    // MARK: Page dialogs and new windows

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url { NSWorkspace.shared.open(url) }
        return nil
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor () -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.beginSheetModal(for: window) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        alert.beginSheetModal(for: window) { completionHandler($0 == .alertFirstButtonReturn) }
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor (String?) -> Void) {
        let alert = NSAlert()
        alert.messageText = prompt
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 300, height: 24))
        field.stringValue = defaultText ?? ""
        alert.accessoryView = field
        alert.window.initialFirstResponder = field
        alert.beginSheetModal(for: window) { completionHandler($0 == .alertFirstButtonReturn ? field.stringValue : nil) }
    }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping @MainActor (WKPermissionDecision) -> Void) {
        decisionHandler(origin.host == "127.0.0.1" ? .grant : .deny)
    }
}

// The engine shows a notification this way while the window app is not running.
if CommandLine.arguments.count == 3, CommandLine.arguments[1] == "--notify" { showNoticeAndExit(CommandLine.arguments[2]) }

MainActor.assumeIsolated {
    let app = NSApplication.shared
    let delegate = AppDelegate()
    app.delegate = delegate
    app.setActivationPolicy(.regular)
    app.run()
}
