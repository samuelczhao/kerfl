import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ScreenCaptureKit
import XPC

/// KerfL Screen: the engine's hands and eyes on this Mac. It reads one JSON request per line on stdin and writes
/// one JSON reply per line on stdout, so only the process that started it can use it. macOS grants Screen Recording
/// and Accessibility to this app on its own, so the grants survive rebuilds of KerfL itself. For that it has to be
/// installed outside KerfL.app: for Screen Recording macOS goes by the outermost app around a program, and for
/// Accessibility by the program's own, so inside KerfL.app the two would be filed under two different apps.

let ownEnv = "KERFL_SCREEN_OWN"

/// Starts this program again as its own responsible process, so macOS asks about and checks KerfL Screen's
/// permissions instead of those of the engine that started it. The copy shares stdin, stdout and stderr.
func relaunchOnOwnBehalf() {
    if ProcessInfo.processInfo.environment[ownEnv] == "1" { return }
    guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_spawnattrs_setdisclaim") else { return }
    typealias Disclaim = @convention(c) (UnsafeMutablePointer<posix_spawnattr_t?>, Int32) -> Int32
    let disclaim = unsafeBitCast(symbol, to: Disclaim.self)
    var attributes: posix_spawnattr_t?
    posix_spawnattr_init(&attributes)
    defer { posix_spawnattr_destroy(&attributes) }
    guard disclaim(&attributes, 1) == 0 else { return }
    let path = Bundle.main.executablePath ?? CommandLine.arguments[0]
    var environment = ProcessInfo.processInfo.environment
    environment[ownEnv] = "1"
    let argv = CommandLine.arguments.map { strdup($0) } + [nil]
    let envp = environment.map { strdup("\($0.key)=\($0.value)") } + [nil]
    var pid: pid_t = 0
    let status = posix_spawn(&pid, path, nil, &attributes, argv, envp)
    guard status == 0 else { return }
    signal(SIGTERM) { _ in exit(0) }
    var exitStatus: Int32 = 0
    while waitpid(pid, &exitStatus, 0) == -1 && errno == EINTR {}
    exit((exitStatus >> 8) & 0xff)
}

struct Failure: Error { let message: String; init(_ message: String) { self.message = message } }

let output = FileHandle.standardOutput
let outputLock = NSLock()

func send(_ object: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: object, options: []) else { return }
    outputLock.lock()
    output.write(data)
    output.write(Data([0x0a]))
    outputLock.unlock()
}

func reply(_ id: Any, _ result: Result<[String: Any], Error>) {
    switch result {
    case .success(let value): send(["id": id, "ok": true, "result": value])
    case .failure(let error): send(["id": id, "ok": false, "error": (error as? Failure)?.message ?? "\(error)"])
    }
}

// MARK: Permissions and apps

/// How macOS answers for one of its permissions: "granted", "refused" while it is switched off, and "unknown" when it has
/// no answer that counts. That is so before it was ever asked, and also when what it has on record is for a build with
/// another signature. Only a private call tells the last two from "refused"; without it that is "unknown" as well.
/// It asks nothing of the user. For Accessibility macOS adds a row that is switched off when there is none; see `enlist`.
func standing(_ service: String, isAllowed: Bool) -> String {
    if isAllowed { return "granted" }
    typealias Preflight = @convention(c) (CFString, CFDictionary?) -> Int32
    guard let tcc = dlopen("/System/Library/PrivateFrameworks/TCC.framework/TCC", RTLD_LAZY), let symbol = dlsym(tcc, "TCCAccessPreflight") else { return "unknown" }
    return unsafeBitCast(symbol, to: Preflight.self)(service as CFString, nil) == 1 ? "refused" : "unknown"
}

func permissions() -> [String: Any] {
    [
        "screen": standing("kTCCServiceScreenCapture", isAllowed: CGPreflightScreenCaptureAccess()),
        "accessibility": standing("kTCCServiceAccessibility", isAllowed: AXIsProcessTrusted()),
    ]
}

/// Has macOS put KerfL Screen in the list of one permission, switched off, if it is not there yet. It shows the user nothing.
/// Whether it did has to be looked up: macOS does not answer.
///
/// Its public request, `CGRequestScreenCaptureAccess`, does not do that for sure. macOS adds the row only when it shows its own
/// window, and shows one such window at a time, for all apps: while an older one waits unanswered, maybe on another space, the
/// request waits behind it, without a window or a row. So this sends macOS what `AXIsProcessTrusted` sends it for Accessibility.
func enlist(_ permission: String) throws -> [String: Any] {
    switch permission {
    case "screen":
        let warner = xpc_connection_create_mach_service("com.apple.universalaccessAuthWarn", nil, 0)
        xpc_connection_set_event_handler(warner) { _ in }
        xpc_connection_resume(warner)
        let message = xpc_dictionary_create(nil, nil, 0)
        xpc_dictionary_set_int64(message, "pid", Int64(getpid()))
        xpc_dictionary_set_int64(message, "responsiblePid", Int64(getpid()))
        xpc_dictionary_set_string(message, "responsiblePidPath", Bundle.main.executablePath ?? CommandLine.arguments[0])
        xpc_dictionary_set_int64(message, "accessType", 3) // Screen Recording
        xpc_dictionary_set_int64(message, "displayType", 2) // add the row, show no window
        xpc_connection_send_message(warner, message)
        let sent = DispatchSemaphore(value: 0)
        xpc_connection_send_barrier(warner) { sent.signal() }
        _ = sent.wait(timeout: .now() + 2)
        xpc_connection_cancel(warner)
    case "accessibility": _ = AXIsProcessTrusted()
    default: throw Failure("Unknown permission: \(permission)")
    }
    return [:]
}

/// Has macOS ask the user for one permission, in a window of its own. macOS does so only while its answer is "unknown", and only
/// once no other app's window of that kind is open; see `enlist`.
func askFor(_ permission: String) throws -> [String: Any] {
    switch permission {
    case "screen": _ = CGRequestScreenCaptureAccess()
    case "accessibility": _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
    default: throw Failure("Unknown permission: \(permission)")
    }
    return permissions()
}

func needAccessibility() throws {
    if !AXIsProcessTrusted() { throw Failure("accessibility_missing") }
}

func needScreen() throws {
    if !CGPreflightScreenCaptureAccess() { throw Failure("screen_missing") }
}

/// Asks macOS about apps on the main thread. Asked from any other thread, NSWorkspace keeps answering with the apps
/// and the front app of the first time it was asked: an app opened later is missing, and one that quit is still there.
func onMain<T>(_ ask: () -> T) -> T {
    Thread.isMainThread ? ask() : DispatchQueue.main.sync(execute: ask)
}

func runningApps() -> [String: Any] {
    onMain {
        let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let apps = NSWorkspace.shared.runningApplications
            .filter { $0.activationPolicy == .regular }
            .map { app -> [String: Any] in
                ["name": app.localizedName ?? "", "bundleId": app.bundleIdentifier ?? "", "pid": Int(app.processIdentifier), "front": app.processIdentifier == front, "hidden": app.isHidden]
            }
        return ["apps": apps]
    }
}

func isListed(_ pid: pid_t) -> Bool {
    onMain { NSWorkspace.shared.runningApplications.contains { $0.processIdentifier == pid } }
}

func installedApp(_ wanted: String) -> URL? {
    if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: wanted) { return url }
    let name = wanted.hasSuffix(".app") ? wanted : "\(wanted).app"
    let folders = ["/Applications", "/System/Applications", "/System/Applications/Utilities", "\(NSHomeDirectory())/Applications"]
    for folder in folders {
        let url = URL(fileURLWithPath: folder).appendingPathComponent(name)
        if FileManager.default.fileExists(atPath: url.path) { return url }
    }
    return nil
}

func installedInfo(_ wanted: String) throws -> [String: Any] {
    guard let url = installedApp(wanted), let bundle = Bundle(url: url) else { throw Failure("No installed app called \(wanted).") }
    let name = (bundle.object(forInfoDictionaryKey: "CFBundleDisplayName") ?? bundle.object(forInfoDictionaryKey: "CFBundleName")) as? String
    return ["name": name ?? url.deletingPathExtension().lastPathComponent, "bundleId": bundle.bundleIdentifier ?? "", "path": url.path]
}

/// Opens the app and answers once macOS lists it and has it in front, which is a moment after it says the app is open,
/// so the next request finds it. If another app keeps the front, it answers after two seconds and says so.
func openApp(_ wanted: String, done: @escaping (Result<[String: Any], Error>) -> Void) {
    guard let url = installedApp(wanted) else { return done(.failure(Failure("No installed app called \(wanted)."))) }
    let configuration = NSWorkspace.OpenConfiguration()
    configuration.activates = true
    NSWorkspace.shared.openApplication(at: url, configuration: configuration) { app, error in
        if let error { return done(.failure(Failure("Could not open \(wanted): \(error.localizedDescription)"))) }
        let pid = app?.processIdentifier ?? 0
        let deadline = Date().addingTimeInterval(2)
        while !(isListed(pid) && frontPid() == pid) && Date() < deadline { Thread.sleep(forTimeInterval: 0.02) }
        done(.success(["pid": Int(pid), "name": app?.localizedName ?? wanted, "front": frontPid() == pid]))
    }
}

func frontPid() -> pid_t? { onMain { NSWorkspace.shared.frontmostApplication?.processIdentifier } }

/// Brings the app to the front through accessibility, which works from a background process, and waits for it.
func bringToFront(_ pid: pid_t) throws {
    if frontPid() == pid { return }
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetAttributeValue(app, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
    onMain { if let running = NSRunningApplication(processIdentifier: pid), running.isHidden { running.unhide() } }
    let deadline = Date().addingTimeInterval(2)
    while Date() < deadline {
        if frontPid() == pid { return }
        Thread.sleep(forTimeInterval: 0.05)
    }
    onMain { _ = NSRunningApplication(processIdentifier: pid)?.activate() }
    Thread.sleep(forTimeInterval: 0.3)
    if frontPid() != pid { throw Failure("Could not bring the app to the front.") }
}

// MARK: Windows and screenshots

struct WindowInfo { let id: CGWindowID; let pid: pid_t; let owner: String; let layer: Int; let bounds: CGRect; let title: String }

/// On-screen windows, front to back.
func onScreenWindows() -> [WindowInfo] {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return [] }
    return list.compactMap { entry in
        guard let id = entry[kCGWindowNumber as String] as? CGWindowID,
              let pid = entry[kCGWindowOwnerPID as String] as? pid_t,
              let boundsDict = entry[kCGWindowBounds as String] as? NSDictionary,
              let bounds = CGRect(dictionaryRepresentation: boundsDict) else { return nil }
        let alpha = entry[kCGWindowAlpha as String] as? Double ?? 1
        if alpha <= 0.01 { return nil }
        return WindowInfo(id: id, pid: pid, owner: entry[kCGWindowOwnerName as String] as? String ?? "", layer: entry[kCGWindowLayer as String] as? Int ?? 0, bounds: bounds, title: entry[kCGWindowName as String] as? String ?? "")
    }
}

func appWindows(_ pid: pid_t) -> [[String: Any]] {
    onScreenWindows().filter { $0.pid == pid && $0.layer == 0 && $0.bounds.width > 40 && $0.bounds.height > 40 }.map {
        ["id": Int($0.id), "title": $0.title, "x": $0.bounds.minX, "y": $0.bounds.minY, "width": $0.bounds.width, "height": $0.bounds.height]
    }
}

func screenshot(pid: pid_t, windowId: CGWindowID?, maxEdge: Int, done: @escaping (Result<[String: Any], Error>) -> Void) {
    do { try needScreen() } catch { return done(.failure(error)) }
    Task {
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
            let mine = content.windows.filter { $0.owningApplication?.processID == pid && $0.windowLayer == 0 && $0.frame.width > 40 && $0.frame.height > 40 }
            let order = onScreenWindows().map(\.id)
            let window: SCWindow?
            if let windowId {
                window = mine.first { $0.windowID == windowId }
            } else {
                window = mine.min { (order.firstIndex(of: $0.windowID) ?? Int.max) < (order.firstIndex(of: $1.windowID) ?? Int.max) }
            }
            guard let window else { throw Failure("That app has no window to capture. Open one first.") }
            let filter = SCContentFilter(desktopIndependentWindow: window)
            let scale = CGFloat(filter.pointPixelScale)
            var width = window.frame.width * scale
            var height = window.frame.height * scale
            let shrink = min(1, CGFloat(maxEdge) / max(width, height))
            width = (width * shrink).rounded()
            height = (height * shrink).rounded()
            let configuration = SCStreamConfiguration()
            configuration.width = Int(width)
            configuration.height = Int(height)
            configuration.showsCursor = false
            let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
            let bitmap = NSBitmapImageRep(cgImage: image)
            guard let jpeg = bitmap.representation(using: .jpeg, properties: [.compressionFactor: 0.8]) else { throw Failure("Could not encode the screenshot.") }
            done(.success([
                "image": jpeg.base64EncodedString(),
                "width": image.width,
                "height": image.height,
                "windowId": Int(window.windowID),
                "title": window.title ?? "",
                "frame": ["x": window.frame.minX, "y": window.frame.minY, "width": window.frame.width, "height": window.frame.height],
            ]))
        } catch {
            done(.failure(error))
        }
    }
}

// MARK: Accessibility tree

var elementsByPid: [pid_t: [String: AXUIElement]] = [:]

func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

func stringAttribute(_ element: AXUIElement, _ name: String) -> String? {
    guard let value = attribute(element, name) else { return nil }
    if let text = value as? String { return text.isEmpty ? nil : text }
    if let number = value as? NSNumber { return number.stringValue }
    return nil
}

func frame(_ element: AXUIElement) -> CGRect? {
    guard let position = attribute(element, kAXPositionAttribute), let size = attribute(element, kAXSizeAttribute) else { return nil }
    var point = CGPoint.zero
    var extent = CGSize.zero
    guard CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
    AXValueGetValue(position as! AXValue, .cgPoint, &point)
    AXValueGetValue(size as! AXValue, .cgSize, &extent)
    return CGRect(origin: point, size: extent)
}

func isSecure(_ element: AXUIElement) -> Bool {
    stringAttribute(element, kAXRoleAttribute) == "AXSecureTextField" || stringAttribute(element, kAXSubroleAttribute) == "AXSecureTextField"
}

func elements(_ element: AXUIElement, _ name: String) -> [AXUIElement] {
    (attribute(element, name) as? [AXUIElement]) ?? []
}

extension AXUIElement: TreeElement {
    var role: String { stringAttribute(self, kAXRoleAttribute) ?? "?" }
    var words: [String] {
        let secure = isSecure(self)
        var words: [String] = []
        for name in [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute, kAXPlaceholderValueAttribute, kAXHelpAttribute] {
            if name == kAXValueAttribute && secure { words.append("(secure field)"); continue }
            if let text = stringAttribute(self, name), !words.contains(text) { words.append(text) }
        }
        return words
    }
    var box: CGRect? { frame(self) }
    var inner: [AXUIElement] { elements(self, kAXChildrenAttribute) }
}

/// Whether the user's screen is locked. macOS has no documented name for this, so without an answer it counts as not locked.
func screenIsLocked() -> Bool {
    (CGSessionCopyCurrentDictionary() as? [String: Any])?["CGSSessionScreenIsLocked"] as? Bool ?? false
}

/// The app's windows as text, the focused one first. When there is nothing to read in them, it says why.
func readTree(pid: pid_t, maxNodes: Int, maxChars: Int) throws -> [String: Any] {
    try needAccessibility()
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 3)
    AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    var windows = elements(app, kAXWindowsAttribute)
    if windows.allSatisfy({ $0 == app }) {
        Thread.sleep(forTimeInterval: 0.4)
        windows = elements(app, kAXWindowsAttribute)
    }
    if let focused = attribute(app, kAXFocusedWindowAttribute), CFGetTypeID(focused) == AXUIElementGetTypeID() {
        let focusedWindow = focused as! AXUIElement
        windows.removeAll { $0 == focusedWindow }
        windows.insert(focusedWindow, at: 0)
    }
    let text = treeText(of: windows, in: app, maxNodes: maxNodes, maxChars: maxChars)
    elementsByPid[pid] = text.ids
    if text.lines.isEmpty { throw Failure(nothingToRead(screenIsLocked: screenIsLocked(), appStandsForItsWindows: windows.contains(app))) }
    return ["text": text.lines.joined(separator: "\n"), "elements": text.ids.count, "truncated": text.truncated]
}

func element(_ pid: pid_t, _ id: String) throws -> AXUIElement {
    guard let found = elementsByPid[pid]?[id] else { throw Failure("No element \(id) from the last read of this app. Read it again.") }
    return found
}

func press(pid: pid_t, id: String) throws -> [String: Any] {
    try needAccessibility()
    let target = try element(pid, id)
    let result = AXUIElementPerformAction(target, kAXPressAction as CFString)
    if result != .success { throw Failure("That element cannot be pressed (\(result.rawValue)). Click its position instead.") }
    return ["pressed": id]
}

func elementCenter(pid: pid_t, id: String) throws -> CGPoint {
    let target = try element(pid, id)
    guard let box = frame(target), box.width > 0, box.height > 0 else { throw Failure("That element has no position on screen.") }
    return CGPoint(x: box.midX, y: box.midY)
}

func focusElement(pid: pid_t, id: String) throws {
    let target = try element(pid, id)
    if isSecure(target) { throw Failure("That is a password field. KerfL does not type into password fields.") }
    AXUIElementSetAttributeValue(target, kAXFocusedAttribute as CFString, kCFBooleanTrue)
}

// MARK: Input

/// Whether a click at this point would land in the app: its own window or menu is topmost there, or the point is
/// on the menu bar itself (not another app's menu-bar icon) while the app is in front.
func pointBelongs(_ point: CGPoint, to pid: pid_t) -> Bool {
    guard let top = onScreenWindows().first(where: { $0.bounds.contains(point) }) else { return false }
    if top.pid == pid { return true }
    guard top.owner == "Window Server", frontPid() == pid else { return false }
    let menuBarHeight: CGFloat = DispatchQueue.main.sync {
        guard let primary = NSScreen.screens.first else { return 0 }
        return primary.frame.maxY - primary.visibleFrame.maxY
    }
    return point.y >= 0 && point.y < menuBarHeight
}

func focusedIsSecure() -> Bool {
    let system = AXUIElementCreateSystemWide()
    guard let focused = attribute(system, kAXFocusedUIElementAttribute), CFGetTypeID(focused) == AXUIElementGetTypeID() else { return false }
    return isSecure(focused as! AXUIElement)
}

let source = CGEventSource(stateID: .hidSystemState)

func modifierFlags(_ names: [String]) throws -> CGEventFlags {
    var flags: CGEventFlags = []
    for name in names {
        switch name.lowercased() {
        case "cmd", "command", "meta", "super": flags.insert(.maskCommand)
        case "shift": flags.insert(.maskShift)
        case "alt", "option", "opt": flags.insert(.maskAlternate)
        case "ctrl", "control": flags.insert(.maskControl)
        case "fn": flags.insert(.maskSecondaryFn)
        default: throw Failure("Unknown modifier: \(name)")
        }
    }
    return flags
}

func click(pid: pid_t, at point: CGPoint, button: String, count: Int, modifiers: [String]) throws -> [String: Any] {
    try needAccessibility()
    try bringToFront(pid)
    guard pointBelongs(point, to: pid) else { throw Failure("Another window covers that point, or it is outside the app. Take a new screenshot.") }
    let flags = try modifierFlags(modifiers)
    let (down, up, mouse): (CGEventType, CGEventType, CGMouseButton) = switch button {
    case "right": (.rightMouseDown, .rightMouseUp, .right)
    case "middle": (.otherMouseDown, .otherMouseUp, .center)
    default: (.leftMouseDown, .leftMouseUp, .left)
    }
    CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left)?.post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: 0.03)
    for index in 1...max(1, min(count, 3)) {
        for type in [down, up] {
            let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: mouse)
            event?.setIntegerValueField(.mouseEventClickState, value: Int64(index))
            event?.flags = flags
            event?.post(tap: .cghidEventTap)
            Thread.sleep(forTimeInterval: 0.02)
        }
    }
    return ["clicked": ["x": point.x, "y": point.y]]
}

func scroll(pid: pid_t, at point: CGPoint, dx: Int32, dy: Int32) throws -> [String: Any] {
    try needAccessibility()
    try bringToFront(pid)
    guard pointBelongs(point, to: pid) else { throw Failure("Another window covers that point, or it is outside the app. Take a new screenshot.") }
    CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left)?.post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: 0.03)
    CGEvent(scrollWheelEvent2Source: source, units: .line, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0)?.post(tap: .cghidEventTap)
    return ["scrolled": ["dx": dx, "dy": dy]]
}

func typeText(pid: pid_t, text: String) throws -> [String: Any] {
    try needAccessibility()
    try bringToFront(pid)
    if focusedIsSecure() { throw Failure("The focused field is a password field. KerfL does not type into password fields.") }
    let lines = text.components(separatedBy: "\n")
    for (index, line) in lines.enumerated() {
        let units = Array(line.utf16)
        var start = 0
        while start < units.count {
            let chunk = Array(units[start..<min(start + 16, units.count)])
            for keyDown in [true, false] {
                let event = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: keyDown)
                event?.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
                event?.post(tap: .cghidEventTap)
            }
            Thread.sleep(forTimeInterval: 0.012)
            start += 16
        }
        if index < lines.count - 1 { _ = try pressKeys(pid: pid, keys: "shift+return", front: false) }
    }
    return ["typed": text.count]
}

let keyCodes: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13, "e": 14, "r": 15,
    "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29,
    "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "return": 36, "enter": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41,
    "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50, "delete": 51, "backspace": 51,
    "escape": 53, "esc": 53, "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101,
    "f10": 109, "f11": 103, "f12": 111, "home": 115, "pageup": 116, "forwarddelete": 117, "end": 119, "pagedown": 121,
    "left": 123, "right": 124, "down": 125, "up": 126,
]

/// Presses one or more key combinations, such as "cmd+f" or "cmd+a delete", separated by spaces.
func pressKeys(pid: pid_t, keys: String, front: Bool = true) throws -> [String: Any] {
    try needAccessibility()
    if front { try bringToFront(pid) }
    let combos = keys.split(separator: " ").map(String.init)
    if combos.isEmpty { throw Failure("No keys given.") }
    for combo in combos {
        let parts = combo.split(separator: "+").map { $0.lowercased() }
        guard let last = parts.last, let code = keyCodes[last] else { throw Failure("Unknown key in \(combo).") }
        let flags = try modifierFlags(Array(parts.dropLast()))
        for keyDown in [true, false] {
            let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: keyDown)
            event?.flags = flags
            event?.post(tap: .cghidEventTap)
            Thread.sleep(forTimeInterval: 0.015)
        }
        Thread.sleep(forTimeInterval: 0.03)
    }
    return ["pressed": keys]
}

// MARK: Requests

func number(_ value: Any?) -> Double? { (value as? NSNumber)?.doubleValue }

func pidOf(_ request: [String: Any]) throws -> pid_t {
    guard let pid = number(request["pid"]), pid > 0 else { throw Failure("pid is required.") }
    return pid_t(pid)
}

func pointOf(_ request: [String: Any], _ pid: pid_t) throws -> CGPoint {
    if let id = request["element"] as? String { return try elementCenter(pid: pid, id: id) }
    guard let x = number(request["x"]), let y = number(request["y"]) else { throw Failure("x and y, or element, are required.") }
    return CGPoint(x: x, y: y)
}

let work = DispatchQueue(label: "kerfl.screen.work")
/** Requests still being answered, so the helper finishes them before it exits. */
let inFlight = DispatchGroup()

func handle(_ request: [String: Any]) {
    let id = request["id"] ?? NSNull()
    let op = request["op"] as? String ?? ""
    inFlight.enter()
    let done: (Result<[String: Any], Error>) -> Void = { reply(id, $0); inFlight.leave() }
    if op == "screenshot" {
        do {
            let pid = try pidOf(request)
            let windowId = number(request["windowId"]).map { CGWindowID($0) }
            screenshot(pid: pid, windowId: windowId, maxEdge: Int(number(request["maxEdge"]) ?? 1456), done: done)
        } catch { done(.failure(error)) }
        return
    }
    if op == "open" {
        openApp(request["app"] as? String ?? "", done: done)
        return
    }
    work.async {
        done(Result {
            switch op {
            case "status": return permissions()
            case "enlist": return try enlist(request["permission"] as? String ?? "")
            case "ask": return try DispatchQueue.main.sync { try askFor(request["permission"] as? String ?? "") }
            case "apps": return runningApps()
            case "installed": return try installedInfo(request["app"] as? String ?? "")
            case "windows": return ["windows": appWindows(try pidOf(request))]
            case "front": return ["pid": Int(frontPid() ?? 0)]
            case "read": return try readTree(pid: try pidOf(request), maxNodes: Int(number(request["maxNodes"]) ?? 3000), maxChars: Int(number(request["maxChars"]) ?? 60000))
            case "press": return try press(pid: try pidOf(request), id: request["element"] as? String ?? "")
            case "focus":
                let pid = try pidOf(request)
                try focusElement(pid: pid, id: request["element"] as? String ?? "")
                return ["focused": true]
            case "click":
                let pid = try pidOf(request)
                return try click(pid: pid, at: try pointOf(request, pid), button: request["button"] as? String ?? "left", count: Int(number(request["count"]) ?? 1), modifiers: request["modifiers"] as? [String] ?? [])
            case "scroll":
                let pid = try pidOf(request)
                return try scroll(pid: pid, at: try pointOf(request, pid), dx: Int32(number(request["dx"]) ?? 0), dy: Int32(number(request["dy"]) ?? 0))
            case "type":
                let pid = try pidOf(request)
                if let element = request["element"] as? String { try focusElement(pid: pid, id: element) }
                return try typeText(pid: pid, text: request["text"] as? String ?? "")
            case "key": return try pressKeys(pid: try pidOf(request), keys: request["keys"] as? String ?? "")
            case "front_app":
                let pid = try pidOf(request)
                try bringToFront(pid)
                return ["front": true]
            default: throw Failure("Unknown op: \(op)")
            }
        })
    }
}

@main
enum KerfLScreen {
    static func main() {
        relaunchOnOwnBehalf()
        signal(SIGPIPE, SIG_IGN)
        let reader = Thread {
            while let line = readLine() {
                guard let data = line.data(using: .utf8), let request = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { continue }
                handle(request)
            }
            _ = inFlight.wait(timeout: .now() + 30)
            exit(0)
        }
        reader.start()
        send(["ready": true, "pid": Int(getpid())])
        RunLoop.main.run()
    }
}
