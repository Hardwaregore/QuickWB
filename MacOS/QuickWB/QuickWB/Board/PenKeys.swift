import AppKit
import Observation

/// Keys that a tablet's driver sends for the side buttons of its pen (Wacom's settings call that a keystroke). The driver
/// posts them itself, which is how they are told from the keyboard's.
///
/// The last two are remembered, one for each button. It matters for pens such as the Wacom One's: a button that is held
/// while the pen comes near makes it look like the other end of a pen, an eraser, and the driver sends no key at all.
@MainActor @Observable final class PenKeys {
    static let shared = PenKeys()
    static let key = "quickwb.penkeys"

    /// Newest last.
    private(set) var recent: [KeyLike]

    init() {
        guard case .array(let stored)? = LocalStorage.json(Self.key) else {
            recent = []
            return
        }
        recent = stored.suffix(2).compactMap { json in
            guard let key = json["key"]?.stringValue, !key.isEmpty else { return nil }
            func flag(_ name: String) -> Bool { json[name]?.boolValue ?? false }
            return KeyLike(key: key, code: json["code"]?.stringValue ?? "", meta: flag("meta"), ctrl: flag("ctrl"), alt: flag("alt"), shift: flag("shift"))
        }
    }

    /// Did a program make this key event, and not a keyboard?
    static func isPosted(_ e: NSEvent) -> Bool { (e.cgEvent?.getIntegerValueField(.eventSourceUnixProcessID) ?? 0) != 0 }

    /// The key of a side button: posted while a pen is near its tablet.
    static func isPens(_ e: NSEvent) -> Bool { PenInput.shared.inProximity && isPosted(e) }

    func saw(_ key: KeyLike) {
        var key = key
        key.repeat = false
        if recent.last == key { return }
        recent = (recent.filter { $0 != key } + [key]).suffix(2)
        LocalStorage.setJSON(.array(recent.map { k in
            ["key": .string(k.key), "code": .string(k.code), "meta": .bool(k.meta), "ctrl": .bool(k.ctrl), "alt": .bool(k.alt), "shift": .bool(k.shift)]
        }), Self.key)
    }

    func forget() {
        recent = []
        LocalStorage.remove(Self.key)
    }

    /// Space, or a shortcut of the hand tool.
    static func pans(_ key: KeyLike) -> Bool {
        if key.key == " " { return !key.meta && !key.ctrl }
        return Keymap.matchCommand(key, Keymap.currentBindings()) == .toolHand
    }

    /// One of the buttons pans.
    var pan: Bool { recent.contains(where: Self.pans) }

    /// The key and what it does here, "Space (Pan)": for the settings.
    static func describe(_ key: KeyLike) -> String {
        let name = key.key == " " ? "Space" : Keymap.eventBindings(key).first.map(KeyText.display) ?? key.key
        let does = pans(key) ? "Pan" : Keymap.matchCommand(key, Keymap.currentBindings()).map(ShortcutList.label)
        return "\(name) (\(does ?? "no shortcut"))"
    }
}
