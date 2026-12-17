// Prtl's hands and eyes in an iPhone simulator, for live previews (docs/plans/idea-to-live.md §2). It's a UI test that
// doesn't test anything: it opens the app, sends pictures of the screen to the Mac's Prtl agent (plugin/lib/live.mjs)
// over a local socket, and does what the owner's finger did on their phone. Built once per Xcode, kept in
// ~/.config/prtl/live.
//
// Wire, both ways: u32 length (big-endian) of what follows, u8 type, payload.
//   type 1 (to the Mac): u16 width, u16 height in points, then a JPEG        type 2: a JSON object
import Network
import UIKit
import XCTest

final class Driver: XCTestCase {
    private let env = ProcessInfo.processInfo.environment
    private var link: Link!
    private var app: XCUIApplication!
    /// Taps go through the home screen's process: it has no animations to wait for, so the app gets them at once.
    private let screen = XCUIApplication(bundleIdentifier: "com.apple.springboard")

    @MainActor func testDrive() throws {
        continueAfterFailure = true
        // Typing with nothing focused, or a control that went away, is the owner's business and not a failure.
        let lenient = XCTExpectedFailure.Options()
        lenient.isStrict = false
        XCTExpectFailure("Anything the owner tries may not work", options: lenient)

        guard let port = UInt16(env["PRTL_PORT"] ?? ""), let key = env["PRTL_KEY"], let bundle = env["PRTL_BUNDLE"] else { return XCTFail("Started without its settings") }
        link = Link(port: port)
        link.send(["t": "hi", "key": key])
        app = XCUIApplication(bundleIdentifier: bundle)
        if let args = env["PRTL_ARGS"]?.data(using: .utf8), let list = try? JSONDecoder().decode([String].self, from: args) { app.launchArguments = list }
        app.launch()
        let size = UIScreen.main.bounds.size
        link.send(["t": "ready", "w": size.width, "h": size.height])

        var last: Data?
        var credit = 2
        var quiet = 0
        while link.open {
            var acted = false
            while let m = link.next() {
                acted = true
                switch m["t"] as? String {
                case "ack": credit = min(2, credit + 1)
                case "quit": return
                default: perform(m, size)
                }
            }
            if credit > 0 {
                let picture = jpeg(size)
                if picture != last {
                    last = picture
                    credit -= 1
                    quiet = 0
                    link.send(frame: picture, size)
                } else { quiet += 1 }
            }
            // A still screen is looked at less often; a finger wakes it up.
            RunLoop.current.run(until: Date(timeIntervalSinceNow: acted || quiet < 20 ? 0.01 : 0.15))
        }
    }

    /// The screen at twice its points: sharp on a phone, a third of the bytes.
    private func jpeg(_ size: CGSize) -> Data {
        let image = XCUIScreen.main.screenshot().image
        let format = UIGraphicsImageRendererFormat()
        format.scale = 2
        format.opaque = true
        return UIGraphicsImageRenderer(size: size, format: format).jpegData(withCompressionQuality: 0.55) { _ in image.draw(in: CGRect(origin: .zero, size: size)) }
    }

    @MainActor private func perform(_ m: [String: Any], _ size: CGSize) {
        func point(_ x: Any?, _ y: Any?) -> XCUICoordinate {
            let dx = min(max((x as? Double) ?? 0, 0), 1) * size.width, dy = min(max((y as? Double) ?? 0, 0), 1) * size.height
            return screen.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: dx, dy: dy))
        }
        switch m["t"] as? String {
        case "tap": point(m["x"], m["y"]).tap()
        case "hold": point(m["x"], m["y"]).press(forDuration: 0.7)
        case "drag":
            let path = (m["path"] as? [[Double]] ?? []).filter { $0.count >= 3 }
            guard let a = path.first, let b = path.last, path.count > 1 else { return }
            let distance = hypot((b[0] - a[0]) * size.width, (b[1] - a[1]) * size.height)
            let seconds = max((b[2] - a[2]) / 1000, 0.05)
            point(a[0], a[1]).press(forDuration: 0.02, thenDragTo: point(b[0], b[1]), withVelocity: XCUIGestureVelocity(rawValue: min(max(distance / seconds, 120), 4000)), thenHoldForDuration: 0)
        case "type": if let text = m["text"] as? String { type(text) }
        case "key":
            switch m["key"] as? String {
            case "return": type("\n")
            case "delete": type(XCUIKeyboardKey.delete.rawValue)
            case "home": XCUIDevice.shared.press(.home)
            case "reload": app.launch()
            case "back": point(0.003, 0.5).press(forDuration: 0.02, thenDragTo: point(0.8, 0.5), withVelocity: .fast, thenHoldForDuration: 0)
            default: break
            }
        case "at": link.send(element(m, size))
        default: break
        }
    }

    /// Typing with no field selected ends a UI test, so look first.
    @MainActor private func type(_ text: String) {
        let focused = app.descendants(matching: .any).matching(NSPredicate(format: "hasKeyboardFocus == true")).firstMatch
        if focused.exists { focused.typeText(text) } else { link.send(["t": "note", "text": "Tap a field first, then type"]) }
    }

    /// What's under the finger: the smallest thing with a name, else the smallest thing.
    @MainActor private func element(_ m: [String: Any], _ size: CGSize) -> [String: Any] {
        let p = CGPoint(x: ((m["x"] as? Double) ?? 0) * size.width, y: ((m["y"] as? Double) ?? 0) * size.height)
        var named: (any XCUIElementSnapshot)?, any: (any XCUIElementSnapshot)?, trail: [String] = []
        // A finger is wider than a small label: the small thing just beside it, when only something big is under it.
        var near: (any XCUIElementSnapshot)?, nearTrail: [String] = []
        func area(_ e: any XCUIElementSnapshot) -> CGFloat { e.frame.width * e.frame.height }
        func walk(_ e: any XCUIElementSnapshot, _ path: [String]) {
            let path = e.identifier.isEmpty ? path : path + [e.identifier]
            if e.frame.contains(p), e.frame.width > 1, e.frame.height > 1 {
                if any == nil || area(e) <= area(any!) { any = e }
                let covers = area(e) > size.width * size.height * 0.6
                if !covers, !(e.label.isEmpty && e.identifier.isEmpty && (e.value as? String ?? "").isEmpty), named == nil || area(e) <= area(named!) {
                    named = e
                    trail = path
                }
            }
            if !e.frame.contains(p), !e.label.isEmpty, e.frame.width > 1, e.frame.height > 1, e.frame.height < 40, e.frame.insetBy(dx: -14, dy: -14).contains(p), near == nil || area(e) < area(near!) {
                near = e
                nearTrail = path
            }
            for child in e.children { walk(child, path) }
        }
        if let root = try? app.snapshot() { walk(root, []) }
        if let close = near, named == nil || (named!.elementType != .button && area(close) * 4 < area(named!)) {
            named = close
            trail = nearTrail
        }
        var out: [String: Any] = ["t": "element", "id": m["id"] ?? 0]
        guard let e = named ?? any else { return out.merging(["label": "this spot", "role": ""]) { a, _ in a } }
        let role = Self.role(e.elementType)
        let words = [e.label, e.value as? String ?? "", e.placeholderValue ?? ""].first { !$0.isEmpty }
        out["label"] = words ?? (role.isEmpty ? "this spot" : "this \(role)")
        out["role"] = role
        out["rect"] = [e.frame.minX / size.width, e.frame.minY / size.height, e.frame.width / size.width, e.frame.height / size.height].map { Double($0) }
        var detail = ["\(role.isEmpty ? "element" : role) at x \(Int(e.frame.minX)), y \(Int(e.frame.minY)), \(Int(e.frame.width))×\(Int(e.frame.height)) pt on a \(Int(size.width))×\(Int(size.height)) pt screen"]
        if !e.label.isEmpty { detail.append("accessibility label “\(e.label)”") }
        if !e.identifier.isEmpty { detail.append("identifier \(e.identifier)") }
        if trail.count > 1 || (trail.count == 1 && e.identifier.isEmpty) { detail.append("inside \(trail.filter { $0 != e.identifier }.joined(separator: " > "))") }
        out["detail"] = detail.joined(separator: ", ")
        return out
    }

    private static func role(_ t: XCUIElement.ElementType) -> String {
        switch t {
        case .button: "button"
        case .staticText: "text"
        case .image: "picture"
        case .textField, .secureTextField, .searchField, .textView: "field"
        case .switch, .toggle: "switch"
        case .cell: "row"
        case .navigationBar: "top bar"
        case .tabBar: "tab bar"
        case .link: "link"
        case .slider: "slider"
        case .keyboard, .key: "keyboard"
        case .alert: "alert"
        case .sheet: "sheet"
        default: ""
        }
    }
}

/// The socket to the Mac's agent. Reads on its own queue; the test takes messages one at a time.
private final class Link: @unchecked Sendable {
    private let connection: NWConnection
    private let queue = DispatchQueue(label: "prtl.link")
    private let lock = NSLock()
    private var inbox: [[String: Any]] = []
    private var closed = false

    init(port: UInt16) {
        connection = NWConnection(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: port)!, using: .tcp)
        connection.stateUpdateHandler = { [weak self] state in
            switch state {
            case .failed, .cancelled: self?.close()
            default: break
            }
        }
        connection.start(queue: queue)
        read()
    }

    var open: Bool { lock.withLock { !closed } }
    private func close() { lock.withLock { closed = true } }

    func next() -> [String: Any]? { lock.withLock { inbox.isEmpty ? nil : inbox.removeFirst() } }

    private func read() {
        connection.receive(minimumIncompleteLength: 4, maximumLength: 4) { [weak self] data, _, done, error in
            guard let self, let data, data.count == 4, !done, error == nil else { self?.close(); return }
            let length = Int(data.reduce(UInt32(0)) { $0 << 8 | UInt32($1) })
            guard length > 0, length < 1_000_000 else { self.close(); return }
            self.connection.receive(minimumIncompleteLength: length, maximumLength: length) { [weak self] body, _, _, error in
                guard let self, let body, body.count == length, error == nil else { self?.close(); return }
                if let m = try? JSONSerialization.jsonObject(with: body.dropFirst()) as? [String: Any] { self.lock.withLock { self.inbox.append(m) } }
                self.read()
            }
        }
    }

    private func send(type: UInt8, _ payload: Data) {
        var out = Data()
        withUnsafeBytes(of: UInt32(payload.count + 1).bigEndian) { out.append(contentsOf: $0) }
        out.append(type)
        out.append(payload)
        connection.send(content: out, completion: .contentProcessed { [weak self] error in if error != nil { self?.close() } })
    }

    func send(_ object: [String: Any]) {
        if let data = try? JSONSerialization.data(withJSONObject: object) { send(type: 2, data) }
    }

    func send(frame: Data, _ size: CGSize) {
        var payload = Data()
        withUnsafeBytes(of: UInt16(size.width).bigEndian) { payload.append(contentsOf: $0) }
        withUnsafeBytes(of: UInt16(size.height).bigEndian) { payload.append(contentsOf: $0) }
        payload.append(frame)
        send(type: 1, payload)
    }
}
