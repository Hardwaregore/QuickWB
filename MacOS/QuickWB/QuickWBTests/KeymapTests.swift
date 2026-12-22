import AppKit
import Carbon.HIToolbox
import XCTest
@testable import QuickWB

@MainActor
final class KeymapTests: XCTestCase {
    private static let browser = "That shortcut belongs to the browser or the system."
    private static let system = "That shortcut belongs to the system."

    override func setUp() async throws {
        AppPrefs.useDefaults(TestSupport.settings("keymap"))
        Keymap.resetKeymapCache()
    }

    override func tearDown() async throws {
        AppPrefs.useDefaults(TestSupport.settings("keymap"))
        Keymap.resetKeymapCache()
    }

    private func overrides(_ v: JSONValue?) throws -> Keymap.Overrides {
        var out: Keymap.Overrides = [:]
        for (key, list) in try XCTUnwrap(v?.objectValue) {
            out[try XCTUnwrap(CommandId(rawValue: key))] = list.arrayValue?.compactMap(\.stringValue)
        }
        return out
    }

    // MARK: Against the web's keymap

    func testCommandsAreTheWebs() throws {
        let want = try XCTUnwrap(Fixtures.json("keymap")["commands"]?.arrayValue)
        XCTAssertEqual(Keymap.commands.count, want.count)
        for (c, w) in zip(Keymap.commands, want) {
            XCTAssertEqual(c.id.rawValue, w["id"]?.stringValue)
            XCTAssertEqual(c.group.rawValue, w["group"]?.stringValue)
            XCTAssertEqual(c.label, w["label"]?.stringValue)
            XCTAssertEqual(JSONValue(c.defaults), w["defaults"])
            for b in c.defaults {
                XCTAssertEqual(Keymap.canonicalBinding(b), b)
                XCTAssertNil(Keymap.reservedReason(b))
            }
        }
        for tool in ToolId.allCases { XCTAssertEqual(CommandId.tool(tool).tool, tool) }
    }

    /// Every chord the web app refuses is refused here too, except these.
    func testReservedKeys() throws {
        var freed = Set<String>()
        for pair in try XCTUnwrap(Fixtures.json("keymap")["reserved"]?.arrayValue).compactMap(\.arrayValue) {
            let text = try XCTUnwrap(pair[0].stringValue)
            let reason = Keymap.reservedReason(text)
            if pair[1].stringValue == Self.browser {
                if reason == nil { freed.insert(text) } else { XCTAssertEqual(reason, Self.system, text) }
            } else {
                XCTAssertEqual(reason, pair[1].stringValue, text)
            }
        }
        var want = Set<String>()
        for key in ["F1", "F3", "F5", "F6", "F7", "F10", "F12"] {
            for mod in ["", "Mod+"] { for alt in ["", "Alt+"] { for shift in ["", "Shift+"] { want.insert(mod + alt + shift + key) } } }
        }
        for key in ["T", "R", "P", "1", "2", "7", "8", "9", "PageUp", "PageDown"] { want.formUnion(["Mod+" + key, "Mod+Shift+" + key]) }
        want.formUnion(["3", "4", "5", "6", "L", "F", "J"].map { "Mod+" + $0 })
        want.formUnion(["I", "J", "C", "Delete", "Backspace"].map { "Mod+Shift+" + $0 })
        for key in ["I", "J", "C", "U"] { want.formUnion(["Mod+Alt+" + key, "Mod+Alt+Shift+" + key]) }
        for key in ["D", "E", "F", "Home", "F4"] { want.formUnion(["Alt+" + key, "Alt+Shift+" + key]) }
        XCTAssertEqual(freed.subtracting(want), [])
        XCTAssertEqual(want.subtracting(freed), [])
    }

    func testBindingTextsMatchTheWeb() throws {
        for c in try XCTUnwrap(Fixtures.json("keymap")["canonical"]?.arrayValue).compactMap(\.arrayValue) {
            let text = try XCTUnwrap(c[0].stringValue)
            // (As scalars: Swift calls composed and decomposed accents equal.)
            XCTAssertEqual(Keymap.canonicalBinding(text).map { Array($0.unicodeScalars) }, c[1].stringValue.map { Array($0.unicodeScalars) }, text.debugDescription)
            let m = Keymap.bindingModifiers(text)
            XCTAssertEqual(["mod": .bool(m.mod), "alt": .bool(m.alt), "shift": .bool(m.shift)], c[2], text.debugDescription)
        }
    }

    func testEventsMatchTheWeb() throws {
        var freed = 0
        let events = try XCTUnwrap(Fixtures.json("keymap")["events"]?.arrayValue)
        XCTAssertGreaterThan(events.count, 1500)
        for c in events {
            let raw = try XCTUnwrap(c["e"]?.arrayValue)
            let flags = try XCTUnwrap(raw[2].intValue)
            let e = KeyLike(
                key: raw[0].stringValue ?? "", code: raw[1].stringValue ?? "", meta: flags & 1 != 0, ctrl: flags & 2 != 0, alt: flags & 4 != 0, shift: flags & 8 != 0)
            XCTAssertEqual(JSONValue(Keymap.eventBindings(e)), c["all"], "\(e)")
            let match = Keymap.matchBinding(e, Keymap.resolveBindings(try overrides(c["overrides"])))
            XCTAssertEqual(match?.id.rawValue, c["match"]?["id"]?.stringValue, "\(e)")
            XCTAssertEqual(match?.binding, c["match"]?["binding"]?.stringValue, "\(e)")

            let captured = c["captured"]
            switch Keymap.captureBinding(e) {
            case nil: XCTAssertEqual(captured, .null, "\(e)")
            case .binding(let b)?:
                if let want = captured?["binding"]?.stringValue {
                    XCTAssertEqual(b, want, "\(e)")
                } else {
                    XCTAssertEqual(captured?["refused"]?.stringValue, Self.browser, "\(e)")
                    XCTAssertEqual(c["freed"], true, "\(e) \(b)")
                    XCTAssertNil(Keymap.reservedReason(b))
                    freed += 1
                }
            case .refused(let why)?:
                XCTAssertEqual(why == Self.system ? Self.browser : why, captured?["refused"]?.stringValue, "\(e)")
            }
        }
        XCTAssertGreaterThan(freed, 10)
    }

    func testStoredKeymapsMatchTheWeb() throws {
        for (n, c) in try XCTUnwrap(Fixtures.json("keymap")["sanitized"]?.arrayValue).enumerated() {
            let got = Keymap.sanitizeOverrides(c["in"])
            XCTAssertEqual(got, try overrides(c["overrides"]), "case \(n)")
            XCTAssertEqual(JSONValue(Keymap.sanitizeHolds(c["in"]).map(\.rawValue)), c["holds"], "case \(n)")
            XCTAssertEqual(Keymap.resolveBindings(got), try overrides(c["bindings"]), "case \(n)")
        }
    }

    func testAssigningAndResettingMatchTheWeb() throws {
        for (n, steps) in try XCTUnwrap(Fixtures.json("keymap")["edits"]?.arrayValue).enumerated() {
            var o: Keymap.Overrides = [:]
            for (k, step) in try XCTUnwrap(steps.arrayValue).enumerated() {
                let id = try XCTUnwrap(CommandId(rawValue: step["id"]?.stringValue ?? ""))
                if let binding = step["binding"]?.stringValue {
                    o = Keymap.assignBinding(o, id, binding)
                } else {
                    let r = Keymap.resetBinding(o, id)
                    o = r.overrides
                    XCTAssertEqual(JSONValue(r.lost.map(\.rawValue).sorted()), step["lost"], "\(n).\(k)")
                }
                XCTAssertEqual(o, try overrides(step["overrides"]), "\(n).\(k)")
            }
        }
    }

    // MARK: The saved keymap

    func testSavedKeymap() {
        var calls = 0
        let off = Keymap.onKeymapChange { calls += 1 }
        XCTAssertEqual(Keymap.hintKeys("Mod+D"), "Mod+D")
        XCTAssertEqual(Keymap.hintKeys("Mod+C"), "Mod+C")
        XCTAssertEqual(Keymap.keysFor(.redo), "Mod+Shift+Z / Mod+Y")
        XCTAssertEqual(Keymap.hintKeys("Mod+Shift+Z / Mod+Y"), "Mod+Shift+Z")
        XCTAssertFalse(Keymap.keymapChanged())

        Keymap.saveOverrides(Keymap.assignBinding([:], .duplicate, "J"))
        XCTAssertEqual(Keymap.bindingsOf(.duplicate), ["J"])
        XCTAssertEqual(Keymap.hintKeys("Mod+D"), "J")
        XCTAssertEqual(Keymap.boundTo("J"), .duplicate)
        XCTAssertNil(Keymap.boundTo("J", .duplicate))
        Keymap.saveOverrides(Keymap.assignBinding([:], .tool(.pen), "Mod+D"))
        XCTAssertEqual(Keymap.hintKeys("Mod+D"), "")
        XCTAssertEqual(calls, 2)

        Keymap.setHold(.undo, true)
        XCTAssertFalse(Keymap.isHold(.undo))
        XCTAssertEqual(calls, 2)
        Keymap.setHold(.tool(.eraser), true)
        Keymap.setHold(.tool(.eraser), true)
        XCTAssertEqual(calls, 3)
        Keymap.saveOverrides(Keymap.assignBinding([:], .tool(.eraser), "F8"))
        XCTAssertEqual(AppPrefs.readStored(Keymap.keymapKey), ["bindings": ["tool.eraser": ["F8"]], "hold": ["tool.eraser"]])
        Keymap.resetKeymapCache()
        XCTAssertTrue(Keymap.isHold(.tool(.eraser)))
        XCTAssertEqual(Keymap.bindingsOf(.tool(.eraser)), ["F8"])
        Keymap.setHold(.tool(.eraser), false)
        XCTAssertEqual(AppPrefs.readStored(Keymap.keymapKey), ["bindings": ["tool.eraser": ["F8"]]])
        Keymap.resetKeymap()
        XCTAssertFalse(Keymap.keymapChanged())
        XCTAssertEqual(calls, 6)
        off()
        Keymap.setHold(.tool(.hand), true)
        XCTAssertTrue(Keymap.keymapChanged())
        XCTAssertEqual(calls, 6)
    }

    // MARK: Real events

    /// An event as the system would send it; nothing is posted.
    private func event(_ code: Int, _ characters: String, _ ignoring: String, _ flags: NSEvent.ModifierFlags = [], type: NSEvent.EventType = .keyDown, again: Bool = false) throws -> KeyLike {
        KeyLike(try XCTUnwrap(NSEvent.keyEvent(
            with: type, location: .zero, modifierFlags: flags, timestamp: 0, windowNumber: 0, context: nil,
            characters: characters, charactersIgnoringModifiers: ignoring, isARepeat: again, keyCode: UInt16(code))))
    }

    func testKeysOfEvents() throws {
        XCTAssertEqual(try event(kVK_ANSI_A, "a", "a"), KeyLike(key: "a", code: "KeyA"))
        XCTAssertEqual(try event(kVK_ANSI_A, "A", "A", .shift, again: true), KeyLike(key: "A", code: "KeyA", shift: true, repeat: true))
        XCTAssertEqual(try event(kVK_ANSI_Slash, "?", "?", .shift), KeyLike(key: "?", code: "Slash", shift: true))
        // Cmd+Shift+Z: characters are often lower case.
        XCTAssertEqual(try event(kVK_ANSI_Z, "z", "Z", [.command, .shift]), KeyLike(key: "Z", code: "KeyZ", meta: true, shift: true))
        XCTAssertEqual(try event(kVK_ANSI_Equal, "=", "+", [.command, .shift]), KeyLike(key: "+", code: "Equal", meta: true, shift: true))
        // Cmd on a Cyrillic layout types the Latin letter.
        XCTAssertEqual(try event(kVK_ANSI_Z, "z", "я", .command), KeyLike(key: "z", code: "KeyZ", meta: true))
        XCTAssertEqual(try event(kVK_ANSI_K, "˚", "k", .option), KeyLike(key: "˚", code: "KeyK", alt: true))
        XCTAssertEqual(try event(kVK_ANSI_E, "", "e", .option).key, "Dead")
        XCTAssertEqual(try event(kVK_ANSI_C, "\u{3}", "c", .control), KeyLike(key: "c", code: "KeyC", ctrl: true))
        XCTAssertEqual(try event(kVK_Escape, "\u{1b}", "\u{1b}", type: .keyUp), KeyLike(key: "Escape", code: "Escape"))
        XCTAssertEqual(try event(kVK_Delete, "\u{7f}", "\u{7f}").key, "Backspace")
        XCTAssertEqual(try event(kVK_ForwardDelete, "\u{f728}", "\u{f728}", .function).key, "Delete")
        XCTAssertEqual(try event(kVK_LeftArrow, "\u{f702}", "\u{f702}", [.function, .numericPad]), KeyLike(key: "ArrowLeft", code: "ArrowLeft"))
        XCTAssertEqual(try event(kVK_ANSI_KeypadEnter, "\u{3}", "\u{3}", .numericPad).key, "Enter")
        XCTAssertEqual(try event(kVK_F8, "\u{f70b}", "\u{f70b}", .function).key, "F8")
        XCTAssertEqual(try event(kVK_Space, " ", " ").key, " ")
        XCTAssertEqual(try event(200, "", "").code, "")

        // Modifier keys, which have no characters.
        let cg = try XCTUnwrap(CGEvent(keyboardEventSource: nil, virtualKey: CGKeyCode(kVK_Shift), keyDown: true))
        cg.type = .flagsChanged
        cg.flags = .maskShift
        XCTAssertEqual(KeyLike(try XCTUnwrap(NSEvent(cgEvent: cg))), KeyLike(key: "Shift", code: "ShiftLeft", shift: true))
    }

    func testEventsRunCommands() throws {
        let bindings = Keymap.resolveBindings([:])
        func run(_ e: KeyLike) -> CommandId? { Keymap.matchCommand(e, bindings) }
        XCTAssertEqual(run(try event(kVK_ANSI_Z, "z", "Z", [.command, .shift])), .redo)
        XCTAssertEqual(run(try event(kVK_ANSI_Z, "z", "z", .command)), .undo)
        XCTAssertEqual(run(try event(kVK_ANSI_Equal, "=", "+", [.command, .shift])), .zoomIn)
        XCTAssertEqual(run(try event(kVK_ANSI_1, "!", "!", .shift)), .zoomToFit)
        XCTAssertEqual(run(try event(kVK_ANSI_RightBracket, "}", "}", .shift)), .front)
        XCTAssertEqual(run(try event(kVK_ANSI_Slash, "?", "?", .shift)), .help)
        XCTAssertEqual(run(try event(kVK_Delete, "\u{7f}", "\u{7f}")), .delete)
        XCTAssertNil(run(try event(kVK_ANSI_C, "c", "c", .command)))
        XCTAssertNil(run(try event(kVK_ANSI_Z, "\u{1a}", "z", .control)))
    }
}
