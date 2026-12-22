import AppKit
import XCTest
@testable import QuickWB

/// Plays what Tools/parity/web.mjs did on the web board in the real app and keeps the state after every step, for
/// Tools/parity/compare.mjs. (Tools/parity/run.sh does all of it.)
@MainActor final class AppE2EParityTests: XCTestCase {
    private var names: [String: String] = [:]
    private var menus: [JSONValue] = []
    /// Stands for the user's.
    private var clipboard: NSPasteboard!

    func testReplay() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let base = env["PARITY_URL"], let seeds = env["PARITY_SEEDS"] else { throw XCTSkip("Tools/parity/run.sh runs this") }
        continueAfterFailure = true
        _ = try AppDriver.run()
        clipboard = NSPasteboard.ioInstead()
        ClipboardIO.pasteboard = clipboard
        for seed in seeds.split(separator: ",") {
            let (data, _) = try await URLSession.shared.data(from: URL(string: "\(base)web-\(seed).json")!)
            let steps = try XCTUnwrap(JSONValue(parsing: data)["steps"]?.arrayValue)
            try await AppDriver.fresh()
            names = [:]
            let d = try await AppDriver.openBoard(.board(id: nil))
            _ = state(d)
            clipboard.clearContents()
            var out: [JSONValue] = []
            for step in steps {
                do { try await play(step, d) } catch { out.append(["error": .string("\(error)")]); break }
                out.append(state(d))
            }
            AppDriver.keep("app-\(seed).json", Data(JSONValue.array(out).jsonString().utf8))
            await d.close()
        }
        try await AppDriver.fresh()
    }

    private func name(_ id: String) -> String {
        if let known = names[id] { return known }
        let new = "n\(names.count)"
        names[id] = new
        return new
    }

    private func state(_ d: AppDriver) -> JSONValue {
        let s = d.store
        var out: [String: JSONValue] = [:]
        out["els"] = .array(s.elements.items.map { el in
            var o = el.json.objectValue ?? [:]
            o["id"] = .string(name(el.id))
            if let g = el.group { o["group"] = .string(name(g)) }
            return .object(o)
        })
        out["sel"] = .array(s.selection.map(name).sorted().map { .string($0) })
        out["tool"] = .string(s.tool.rawValue)
        out["locked"] = .bool(s.toolLocked)
        out["edit"] = s.editingId.map { .string(name($0)) } ?? .null
        out["cam"] = ["x": .number(s.camera.x), "y": .number(s.camera.y), "z": .number(s.camera.z)]
        if let at = d.app.tools?.pointerWorld() { out["pointer"] = [.number((at.x - s.camera.x) * s.camera.z), .number((at.y - s.camera.y) * s.camera.z)] }
        if let input = d.window.firstResponder as? EditorTextView {
            let r = input.selectedRange(), box = input.convert(input.bounds, to: nil)
            out["caret"] = [.number(Double(r.location)), .number(Double(r.location + r.length))]
            out["value"] = .string(input.text)
            out["box"] = [.number(box.minX), .number(900 - box.maxY), .number(box.width), .number(box.height)]
        }
        let place = d.app.chrome.pieces.values.first { $0.kind == .panel }?.frame.cg.insetBy(dx: -4, dy: -4) ?? .zero
        let panel = d.controls().filter { $0.frame.width > 0 && $0.role != "AXScrollArea" && place.contains($0.frame) }
        out["panel"] = .array(panel.map { [.string($0.role), .string($0.label), .string($0.value), .bool($0.enabled), .bool($0.element.responds(to: NSSelectorFromString("isAccessibilitySelected")) && $0.element.value(forKey: "accessibilitySelected") as? Bool == true)] })
        out["menu"] = .array(menus)
        menus = []
        out["undo"] = .bool(s.canUndo)
        out["redo"] = .bool(s.canRedo)
        out["mode"] = .string(s.mode == .export ? "export" : "board")
        return .object(out)
    }

    private func point(_ v: JSONValue?) -> Point {
        let a = v?.arrayValue ?? []
        return Point(a[0].doubleValue!, a[1].doubleValue!)
    }

    private func play(_ op: JSONValue, _ d: AppDriver) async throws {
        if let wait = op["wait"]?.doubleValue { try await Task.sleep(for: .milliseconds(Int(wait))) }
        var flags: NSEvent.ModifierFlags = []
        for m in op["m"]?.arrayValue ?? [] { flags.insert(["cmd": .command, "shift": .shift, "alt": .option][m.stringValue!]!) }
        // (Playwright's mouse goes there first, as everybody's does.)
        if let to = op["p"] ?? op["path"]?.arrayValue?.first { await d.move(point(to)) }
        switch op["op"]?.stringValue {
        case "key": await d.key(op["k"]!.stringValue!)
        case "clip": await d.key("cmd+" + op["k"]!.stringValue!)
        case "type": await d.type(op["t"]!.stringValue!)
        case "style":
            let label = op["l"]!.stringValue!
            let all = d.controls().filter { $0.label == label && $0.frame.width > 0 && !["History and zoom"].contains($0.label) }
            guard let c = all.first else { throw AppDriver.Stuck(what: "no control \(label)") }
            await d.move(c.center)
            await d.click(c.center)
        case "click": await d.click(point(op["p"]), flags, count: Int(op["n"]!.doubleValue!))
        case "drag": await d.drag(op["path"]!.arrayValue!.map { point($0) }, flags)
        case "menu":
            FakeFront.menu = nil
            await d.rightClick(point(op["p"]))
            let menu = d.menu
            menus = (menu?.items ?? []).filter { !$0.isSeparatorItem && !$0.isHidden }.map { [.string($0.title), .bool($0.isEnabled), .bool($0.state == .on)] }
            if let choose = op["choose"]?.stringValue {
                guard let item = menu?.items.first(where: { !$0.title.isEmpty && choose.hasPrefix($0.title) && ($0.title.count >= choose.count - 5) }) else {
                    throw AppDriver.Stuck(what: "no line \(choose) in \(menu?.items.map(\.title) ?? [])")
                }
                item.menu!.performActionForItem(at: item.menu!.index(of: item))
            }
            FakeFront.menu = nil
            await d.settle(60)
        default: break
        }
    }
}
