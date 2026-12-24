@preconcurrency import UserNotifications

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

/// Shows the notice in `json` and exits, for the engine to call while KerfL's window app is not running: macOS goes by
/// the app a program is part of, so the notification is KerfL's all the same. It starts no app, window or engine, and
/// exits with 1 when macOS did not take the notice, as when KerfL may not notify. The window app asks for that.
func showNoticeAndExit(_ json: String) -> Never {
    guard let fields = try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any] else { exit(1) }
    let notice = Notice(fields)
    let center = UNUserNotificationCenter.current()
    center.getNotificationSettings { settings in
        guard [.authorized, .provisional].contains(settings.authorizationStatus) else { exit(1) }
        center.add(notice.request) { error in exit(error == nil ? 0 : 1) }
    }
    dispatchMain()
}
