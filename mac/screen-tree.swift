import CoreGraphics

/// How KerfL Screen turns an app's windows into text. It is apart from the calls to macOS, so that a test can walk a tree of its own.

/// Something with a kind, words and a place in a tree: an element of an app, or a stand-in for one in a test.
protocol TreeElement: Hashable {
    var role: String { get }
    /// The words it shows, each once. What is typed in a secure field is not among them.
    var words: [String] { get }
    var box: CGRect? { get }
    /// The elements in it. They are of its own type, which Swift does not let a protocol say of a class such as AXUIElement.
    associatedtype Inner
    var inner: [Inner] { get }
}

/// The elements worth a line even when they have no words.
let rolesWithALine: Set<String> = [
    "AXButton", "AXTextField", "AXTextArea", "AXLink", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXMenuItem", "AXMenuButton",
    "AXRow", "AXCell", "AXTab", "AXWindow", "AXSecureTextField", "AXComboBox", "AXSearchField",
]

struct TreeText<Element: TreeElement> {
    var lines: [String] = []
    var ids: [String: Element] = [:]
    var truncated = false
}

/// The windows as indented text: each element's role, its words, its id for press and type, and its box in screen points.
///
/// The elements of an app need not form a tree: macOS can name the app itself as its own window and its own child. So the
/// walk never goes into `app`, nor into an element it is already inside. One that stands in two places is shown in both.
func treeText<Element: TreeElement>(of windows: [Element], in app: Element, maxNodes: Int, maxChars: Int) -> TreeText<Element> where Element.Inner == Element {
    var text = TreeText<Element>()
    var visited = 0
    var chars = 0
    var around: Set<Element> = [app]
    func walk(_ element: Element, _ depth: Int) {
        if around.contains(element) { return }
        if visited >= maxNodes || chars >= maxChars || depth > 60 { text.truncated = true; return }
        visited += 1
        let role = element.role
        let words = element.words
        var nextDepth = depth
        if !words.isEmpty || rolesWithALine.contains(role) {
            let id = "e\(text.ids.count + 1)"
            text.ids[id] = element
            var line = String(repeating: "  ", count: min(depth, 30)) + "[\(id)] \(role.replacingOccurrences(of: "AX", with: ""))"
            if !words.isEmpty { line += " " + words.map { "\"\($0.replacingOccurrences(of: "\n", with: " ⏎ ").prefix(600))\"" }.joined(separator: " ") }
            if let box = element.box { line += " @\(Int(box.minX)),\(Int(box.minY)) \(Int(box.width))×\(Int(box.height))" }
            text.lines.append(line)
            chars += line.count + 1
            nextDepth = depth + 1
        }
        around.insert(element)
        for child in element.inner { walk(child, nextDepth) }
        around.remove(element)
    }
    for window in windows { walk(window, 0) }
    return text
}

/// Why a read found nothing, and what to do. While the screen is locked macOS keeps what is in every app's windows to itself:
/// asked for the windows, the focused window, the children or what is at a point, it answers with the app itself (macOS 27.2).
func nothingToRead(screenIsLocked: Bool, appStandsForItsWindows: Bool) -> String {
    if screenIsLocked { return "The Mac's screen is locked, and macOS does not show what is in an app's windows until the user unlocks it: carry on with what does not need this app, and read it again once the screen is unlocked." }
    if appStandsForItsWindows { return "macOS names the app itself in place of its windows, as it does while the screen is locked, so there is nothing to read in it now: try again in a moment, and use computer_screenshot if that stays so." }
    return "The app shows nothing through accessibility. Use computer_screenshot instead."
}
