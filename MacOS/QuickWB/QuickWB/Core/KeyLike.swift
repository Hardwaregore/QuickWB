import AppKit
import Carbon.HIToolbox

/// The parts of a key event that matter to the keymap, with the names a browser uses: `key` is what the key
/// types ("a", "?", "Enter", "ArrowLeft", " "), `code` the physical key ("KeyA", "Slash").
struct KeyLike: Equatable, Sendable {
    var key: String
    var code: String
    var meta = false
    var ctrl = false
    var alt = false
    var shift = false
    var `repeat` = false

    init(
        key: String, code: String = "", meta: Bool = false, ctrl: Bool = false, alt: Bool = false, shift: Bool = false,
        repeat: Bool = false
    ) {
        self.key = key; self.code = code; self.meta = meta; self.ctrl = ctrl; self.alt = alt; self.shift = shift; self.repeat = `repeat`
    }

    /// From a keyDown, keyUp or flagsChanged event.
    init(_ event: NSEvent) {
        let flags = event.modifierFlags
        code = KeyLike.codes[Int(event.keyCode)] ?? ""
        meta = flags.contains(.command)
        ctrl = flags.contains(.control)
        alt = flags.contains(.option)
        shift = flags.contains(.shift)
        guard event.type == .keyDown || event.type == .keyUp else {
            // (NSEvent has no characters for a modifier key and raises when asked.)
            key = KeyLike.named[code] ?? ""
            return
        }
        self.repeat = event.type == .keyDown && event.isARepeat
        key = KeyLike.named[code]
            ?? KeyLike.typed(event.characters, event.charactersIgnoringModifiers, meta: flags.contains(.command), ctrl: flags.contains(.control), shift: flags.contains(.shift))
    }

    /// With Cmd, `characters` follows the layout's own Cmd table (Latin letters on a Cyrillic layout, QWERTY on
    /// "Dvorak - QWERTY ⌘") but may leave Shift out; `ignoring` applies Shift and nothing else.
    static func typed(_ characters: String?, _ ignoring: String?, meta: Bool, ctrl: Bool, shift: Bool) -> String {
        let plain = characters ?? ""
        let shifted = ignoring ?? ""
        if ctrl { return shifted.isEmpty ? "Unidentified" : shifted }
        if meta, let c = plain.unicodeScalars.first, plain.unicodeScalars.count == 1 {
            if c.properties.isAlphabetic { return shift ? plain.uppercased() : plain }
            if shift, !shifted.isEmpty { return shifted }
        }
        // An accent waiting for its letter types nothing yet.
        return plain.isEmpty ? "Dead" : plain
    }

    /// Keys whose `key` is a name, by code.
    private static let named: [String: String] = {
        var m = [
            "Enter": "Enter", "NumpadEnter": "Enter", "Tab": "Tab", "Space": " ", "Backspace": "Backspace", "Escape": "Escape",
            "Delete": "Delete", "Home": "Home", "End": "End", "PageUp": "PageUp", "PageDown": "PageDown", "Insert": "Insert",
            "ArrowLeft": "ArrowLeft", "ArrowRight": "ArrowRight", "ArrowUp": "ArrowUp", "ArrowDown": "ArrowDown",
            "NumLock": "Clear", "ShiftLeft": "Shift", "ShiftRight": "Shift", "ControlLeft": "Control", "ControlRight": "Control",
            "AltLeft": "Alt", "AltRight": "Alt", "MetaLeft": "Meta", "MetaRight": "Meta", "CapsLock": "CapsLock", "Fn": "Fn",
        ]
        for i in 1...20 { m["F\(i)"] = "F\(i)" }
        return m
    }()

    /// DOM `code` of each virtual key code.
    private static let codes: [Int: String] = [
        kVK_ANSI_A: "KeyA", kVK_ANSI_B: "KeyB", kVK_ANSI_C: "KeyC", kVK_ANSI_D: "KeyD", kVK_ANSI_E: "KeyE", kVK_ANSI_F: "KeyF",
        kVK_ANSI_G: "KeyG", kVK_ANSI_H: "KeyH", kVK_ANSI_I: "KeyI", kVK_ANSI_J: "KeyJ", kVK_ANSI_K: "KeyK", kVK_ANSI_L: "KeyL",
        kVK_ANSI_M: "KeyM", kVK_ANSI_N: "KeyN", kVK_ANSI_O: "KeyO", kVK_ANSI_P: "KeyP", kVK_ANSI_Q: "KeyQ", kVK_ANSI_R: "KeyR",
        kVK_ANSI_S: "KeyS", kVK_ANSI_T: "KeyT", kVK_ANSI_U: "KeyU", kVK_ANSI_V: "KeyV", kVK_ANSI_W: "KeyW", kVK_ANSI_X: "KeyX",
        kVK_ANSI_Y: "KeyY", kVK_ANSI_Z: "KeyZ",
        kVK_ANSI_0: "Digit0", kVK_ANSI_1: "Digit1", kVK_ANSI_2: "Digit2", kVK_ANSI_3: "Digit3", kVK_ANSI_4: "Digit4",
        kVK_ANSI_5: "Digit5", kVK_ANSI_6: "Digit6", kVK_ANSI_7: "Digit7", kVK_ANSI_8: "Digit8", kVK_ANSI_9: "Digit9",
        kVK_ANSI_Keypad0: "Numpad0", kVK_ANSI_Keypad1: "Numpad1", kVK_ANSI_Keypad2: "Numpad2", kVK_ANSI_Keypad3: "Numpad3",
        kVK_ANSI_Keypad4: "Numpad4", kVK_ANSI_Keypad5: "Numpad5", kVK_ANSI_Keypad6: "Numpad6", kVK_ANSI_Keypad7: "Numpad7",
        kVK_ANSI_Keypad8: "Numpad8", kVK_ANSI_Keypad9: "Numpad9", kVK_ANSI_KeypadPlus: "NumpadAdd",
        kVK_ANSI_KeypadMinus: "NumpadSubtract", kVK_ANSI_KeypadMultiply: "NumpadMultiply", kVK_ANSI_KeypadDivide: "NumpadDivide",
        kVK_ANSI_KeypadDecimal: "NumpadDecimal", kVK_ANSI_KeypadEquals: "NumpadEqual", kVK_ANSI_KeypadEnter: "NumpadEnter",
        kVK_ANSI_KeypadClear: "NumLock",
        kVK_ANSI_Equal: "Equal", kVK_ANSI_Minus: "Minus", kVK_ANSI_LeftBracket: "BracketLeft", kVK_ANSI_RightBracket: "BracketRight",
        kVK_ANSI_Quote: "Quote", kVK_ANSI_Semicolon: "Semicolon", kVK_ANSI_Backslash: "Backslash", kVK_ANSI_Comma: "Comma",
        kVK_ANSI_Slash: "Slash", kVK_ANSI_Period: "Period", kVK_ANSI_Grave: "Backquote", kVK_ISO_Section: "IntlBackslash",
        kVK_JIS_Yen: "IntlYen", kVK_JIS_Underscore: "IntlRo",
        kVK_Return: "Enter", kVK_Tab: "Tab", kVK_Space: "Space", kVK_Delete: "Backspace", kVK_Escape: "Escape",
        kVK_ForwardDelete: "Delete", kVK_Home: "Home", kVK_End: "End", kVK_PageUp: "PageUp", kVK_PageDown: "PageDown",
        kVK_Help: "Insert", kVK_LeftArrow: "ArrowLeft", kVK_RightArrow: "ArrowRight", kVK_UpArrow: "ArrowUp",
        kVK_DownArrow: "ArrowDown",
        kVK_Shift: "ShiftLeft", kVK_RightShift: "ShiftRight", kVK_Control: "ControlLeft", kVK_RightControl: "ControlRight",
        kVK_Option: "AltLeft", kVK_RightOption: "AltRight", kVK_Command: "MetaLeft", kVK_RightCommand: "MetaRight",
        kVK_CapsLock: "CapsLock", kVK_Function: "Fn",
        kVK_F1: "F1", kVK_F2: "F2", kVK_F3: "F3", kVK_F4: "F4", kVK_F5: "F5", kVK_F6: "F6", kVK_F7: "F7", kVK_F8: "F8",
        kVK_F9: "F9", kVK_F10: "F10", kVK_F11: "F11", kVK_F12: "F12", kVK_F13: "F13", kVK_F14: "F14", kVK_F15: "F15",
        kVK_F16: "F16", kVK_F17: "F17", kVK_F18: "F18", kVK_F19: "F19", kVK_F20: "F20",
    ]
}
