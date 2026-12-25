@preconcurrency import UserNotifications
import WebKit

/// A macOS notification about a session. A click on it opens the session; one with the same `key` as an earlier one
/// takes its place.
struct Notice {
    var title: String
    var body: String
    var session: String
    var key: String

    /// Reads what the page and the engine send: `id` is the key, and all but the title may be left out.
    init(_ fields: [String: Any]) {
        title = fields["title"] as? String ?? "KerfL"
        body = fields["body"] as? String ?? ""
        session = fields["session"] as? String ?? ""
        key = fields["id"] as? String ?? ""
    }

    var request: UNNotificationRequest {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        if !session.isEmpty {
            content.userInfo = ["session": session]
            content.threadIdentifier = session
        }
        return UNNotificationRequest(identifier: key.isEmpty ? UUID().uuidString : key, content: content, trigger: nil)
    }
}

/// Why macOS did not take a notice. `allowed` is false when it does not let KerfL notify at all.
struct Refusal {
    var reason: String
    var allowed: Bool
}

func statusName(_ status: UNAuthorizationStatus) -> String {
    switch status {
    case .notDetermined: return "not determined"
    case .denied: return "denied"
    case .authorized: return "authorized"
    case .provisional: return "provisional"
    default: return "unknown (\(status.rawValue))"
    }
}

/// Hands the notice to macOS, and `done` what came of it: nil when macOS took it. It does not ask the user for permission.
func post(_ notice: Notice, done: @escaping (Refusal?) -> Void) {
    let center = UNUserNotificationCenter.current()
    center.getNotificationSettings { settings in
        let status = settings.authorizationStatus
        guard [.authorized, .provisional].contains(status) else { return done(Refusal(reason: statusName(status), allowed: false)) }
        center.add(notice.request) { error in
            guard let error = error as NSError? else { return done(nil) }
            let forbidden = error.domain == UNErrorDomain && error.code == UNError.Code.notificationsNotAllowed.rawValue
            done(Refusal(reason: "\(error.localizedDescription) (\(error.domain) \(error.code))", allowed: !forbidden))
        }
    }
}

/// What KerfL's page sees as `window.kerflApp`: it shows notices, and says what became of each.
@MainActor
final class NoticeBridge: NSObject, WKScriptMessageHandlerWithReply {
    static let name = "kerflNotices"
    /// `notify` resolves with why macOS did not take the notice, and with nothing when it did or when the notice was left
    /// out. `notifyStatus` resolves with macOS's word for whether KerfL may notify, such as "denied".
    static let script = """
    window.kerflApp = {
      notify: (title, body, session, key, always) =>
        window.webkit.messageHandlers.\(name).postMessage({ title: String(title), body: String(body), session: session ? String(session) : "", id: key ? String(key) : "", always: Boolean(always) }),
      notifyStatus: () => window.webkit.messageHandlers.\(name).postMessage("status"),
    };
    """

    private let inFront: () -> Bool

    init(inFront: @escaping () -> Bool) { self.inFront = inFront }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage, replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void) {
        guard message.frameInfo.securityOrigin.host == "127.0.0.1" else { return replyHandler(nil, "Only KerfL's own page can notify.") }
        if let fields = message.body as? [String: Any] {
            notify(Notice(fields), always: fields["always"] as? Bool ?? false) { refusal in
                let answer = refusal.map { ["reason": $0.reason, "allowed": $0.allowed] as [String: Any] }
                DispatchQueue.main.async { replyHandler(answer, nil) }
            }
        } else {
            UNUserNotificationCenter.current().getNotificationSettings { settings in
                let status = statusName(settings.authorizationStatus)
                DispatchQueue.main.async { replyHandler(status, nil) }
            }
        }
    }

    /// Shows a macOS notification, asking for permission the first time. With KerfL in front it is left out, unless
    /// `always` says that the page does not show what it is about.
    private func notify(_ notice: Notice, always: Bool, done: @escaping (Refusal?) -> Void) {
        if !always && inFront() { return done(nil) }
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in post(notice, done: done) }
    }
}

func exit(_ code: Int32, saying problem: String) -> Never {
    FileHandle.standardError.write(Data((problem + "\n").utf8))
    exit(code)
}

/// Shows the notice in `json` and exits, for the engine to call while KerfL's window app is not running: macOS goes by
/// the app a program is part of, so the notification is KerfL's all the same. It starts no app, window or engine. When
/// macOS did not take the notice it says why on standard error, and exits with 1 if KerfL may not notify, which the
/// window app asks for, or with 2 for anything else.
func showNoticeAndExit(_ json: String) -> Never {
    guard let fields = try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any] else { exit(2, saying: "not a notice in JSON") }
    post(Notice(fields)) { refusal in
        guard let refusal else { exit(0) }
        exit(refusal.allowed ? 2 : 1, saying: refusal.reason)
    }
    dispatchMain()
}

/// Prints what macOS lets KerfL's notifications do and exits, starting no app, window or engine.
func showStatusAndExit() -> Never {
    UNUserNotificationCenter.current().getNotificationSettings { settings in
        let word = { (setting: UNNotificationSetting) in [.enabled: "on", .disabled: "off"][setting] ?? "not supported" }
        let style = [UNAlertStyle.none: "none", .banner: "banner", .alert: "alert"][settings.alertStyle] ?? "unknown"
        print("""
        authorization: \(statusName(settings.authorizationStatus))
        alerts: \(word(settings.alertSetting)), shown as: \(style)
        sound: \(word(settings.soundSetting))
        notification center: \(word(settings.notificationCenterSetting))
        """)
        exit(0)
    }
    dispatchMain()
}
