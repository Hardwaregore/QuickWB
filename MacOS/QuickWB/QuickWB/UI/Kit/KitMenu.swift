import AppKit
import SwiftUI

/// One line of a menu (MenuEntry of src/ui/widgets.ts).
enum MenuEntry {
    case separator
    /// A title above a group of items.
    case heading(String)
    /// A sentence in the menu, wrapping.
    case note(String)
    case item(MenuItem)

    /// `keys`: a fixed hint ("Mod+C"); `command`: that command's current shortcut instead. `checked` present: an item
    /// with a check mark; `radio` with it: one of a set.
    static func item(
        _ label: String, icon: Icon? = nil, keys: String? = nil, command: CommandId? = nil, checked: Bool? = nil, radio: Bool = false,
        disabled: Bool = false, danger: Bool = false, tip: String? = nil, onSelect: @escaping @MainActor () -> Void
    ) -> MenuEntry {
        .item(MenuItem(label: label, icon: icon, keys: keys, command: command, checked: checked, radio: radio, disabled: disabled, danger: danger, tip: tip, submenu: nil, onSelect: onSelect))
    }

    static func submenu(_ label: String, icon: Icon? = nil, disabled: Bool = false, _ entries: [MenuEntry]) -> MenuEntry {
        .item(MenuItem(label: label, icon: icon, disabled: disabled, submenu: entries, onSelect: {}))
    }
}

struct MenuItem {
    var label: String
    var icon: Icon?
    var keys: String?
    var command: CommandId?
    var checked: Bool?
    var radio = false
    var disabled = false
    /// Destroys something. macOS menus draw such items like the others; the confirmation says it.
    var danger = false
    /// A tooltip, such as why the item is disabled.
    var tip: String?
    var submenu: [MenuEntry]?
    var onSelect: @MainActor () -> Void
}

/// Menu entries as an NSMenu.
@MainActor enum KitMenu {
    static func make(_ entries: [MenuEntry]) -> NSMenu {
        let menu = NSMenu()
        menu.autoenablesItems = false
        for entry in entries {
            switch entry {
            case .separator: menu.addItem(.separator())
            case .heading(let text): menu.addItem(.sectionHeader(title: text))
            case .note(let text): menu.addItem(noteItem(text))
            case .item(let item): menu.addItem(Item(item))
            }
        }
        return menu
    }

    /// Shows a menu with its top left at `point` (in `view`'s coordinates) and returns when it has closed. The
    /// chosen item has run by then.
    static func popUp(_ entries: [MenuEntry], at point: NSPoint, in view: NSView) {
        guard !entries.isEmpty else { return }
        let menu = make(entries)
        menu.appearance = view.effectiveAppearance
        menu.popUp(positioning: nil, at: point, in: view)
    }

    /// Shows a menu under `view` (a menu button).
    static func popUp(_ entries: [MenuEntry], under view: NSView) {
        popUp(entries, at: NSPoint(x: 0, y: view.isFlipped ? view.bounds.maxY + 5 : -5), in: view)
    }

    private final class Item: NSMenuItem {
        private let run: @MainActor () -> Void

        @MainActor init(_ item: MenuItem) {
            run = item.onSelect
            super.init(title: item.label, action: #selector(choose), keyEquivalent: "")
            target = self
            isEnabled = !item.disabled
            image = item.icon?.nsImage(size: 13)
            toolTip = item.tip
            if let checked = item.checked { state = checked ? .on : .off }
            if let entries = item.submenu {
                action = nil
                submenu = KitMenu.make(entries)
            }
            let binding = item.command.flatMap { Keymap.bindingsOf($0).first } ?? item.keys.map(Keymap.hintKeys) ?? ""
            if let shortcut = KeyText.menuShortcut(binding) {
                keyEquivalent = shortcut.key
                keyEquivalentModifierMask = shortcut.modifiers
            }
        }

        required init(coder: NSCoder) { fatalError("not from a nib") }

        @MainActor @objc private func choose() { run() }
    }

    private static func noteItem(_ text: String) -> NSMenuItem {
        let label = NSTextField(wrappingLabelWithString: text)
        label.font = .menuFont(ofSize: 11)
        label.textColor = .secondaryLabelColor
        label.isSelectable = false
        label.preferredMaxLayoutWidth = 220
        let size = label.sizeThatFits(NSSize(width: 220, height: 1000))
        label.frame = NSRect(x: 14, y: 4, width: 220, height: size.height)
        let box = NSView(frame: NSRect(x: 0, y: 0, width: 248, height: size.height + 8))
        box.addSubview(label)
        let item = NSMenuItem()
        item.title = text
        item.isEnabled = false
        item.view = box
        return item
    }
}

/// Key bindings ("Mod+Shift+Z", src/core/keymap.ts) as macOS writes them.
enum KeyText {
    private static let glyphs = [
        "Enter": "↩", "Delete": "⌦", "Backspace": "⌫", "Home": "↖", "End": "↘", "PageUp": "⇞", "PageDown": "⇟", "Escape": "⎋", "Tab": "⇥",
        "ArrowLeft": "←", "ArrowRight": "→", "ArrowUp": "↑", "ArrowDown": "↓",
    ]
    private static let keyEquivalents: [String: Int] = [
        "Delete": NSDeleteFunctionKey, "Backspace": 0x08, "Enter": 0x0D, "Tab": 0x09, "Escape": 0x1B, "Space": 0x20, "Home": NSHomeFunctionKey,
        "End": NSEndFunctionKey, "PageUp": NSPageUpFunctionKey, "PageDown": NSPageDownFunctionKey, "Insert": NSInsertFunctionKey,
        "ArrowLeft": NSLeftArrowFunctionKey, "ArrowRight": NSRightArrowFunctionKey, "ArrowUp": NSUpArrowFunctionKey, "ArrowDown": NSDownArrowFunctionKey,
    ]

    private static func split(_ binding: String) -> (mod: Bool, alt: Bool, shift: Bool, key: String)? {
        var rest = Substring(binding)
        func take(_ prefix: String) -> Bool {
            guard rest.hasPrefix(prefix), rest.count > prefix.count else { return false }
            rest = rest.dropFirst(prefix.count)
            return true
        }
        let mod = take("Mod+"), alt = take("Alt+"), shift = take("Shift+")
        return rest.isEmpty ? nil : (mod, alt, shift, String(rest))
    }

    /// "Mod+Shift+Z" -> "⇧⌘Z"; "Mod+Shift+Z / Mod+Y" -> "⇧⌘Z or ⌘Y"; "" -> "".
    static func display(_ bindings: String) -> String {
        bindings.components(separatedBy: " / ").compactMap { one in
            split(one).map { ($0.alt ? "⌥" : "") + ($0.shift ? "⇧" : "") + ($0.mod ? "⌘" : "") + (glyphs[$0.key] ?? $0.key) }
        }.joined(separator: " or ")
    }

    /// What to say in a tooltip: "Pen (P)".
    @MainActor static func tip(_ label: String, _ command: CommandId? = nil, keys: String? = nil) -> String {
        let shown = display(command.map(Keymap.keysFor) ?? keys.map(Keymap.hintKeys) ?? "")
        return shown.isEmpty ? label : "\(label) (\(shown))"
    }

    static func menuShortcut(_ bindings: String) -> (key: String, modifiers: NSEvent.ModifierFlags)? {
        guard let one = split(bindings.components(separatedBy: " / ")[0]) else { return nil }
        var modifiers: NSEvent.ModifierFlags = []
        if one.mod { modifiers.insert(.command) }
        if one.alt { modifiers.insert(.option) }
        if one.shift { modifiers.insert(.shift) }
        if let code = keyEquivalents[one.key] { return (String(UnicodeScalar(UInt32(code))!), modifiers) }
        if one.key.count > 1, one.key.first == "F", let n = Int(one.key.dropFirst()), (1...12).contains(n) {
            return (String(UnicodeScalar(UInt32(NSF1FunctionKey + n - 1))!), modifiers)
        }
        return one.key.count == 1 ? (one.key.lowercased(), modifiers) : nil
    }
}

/// Reaches the NSView behind a SwiftUI view, to open a menu or a picker at it.
@MainActor final class ViewAnchor { fileprivate(set) weak var view: NSView? }

struct ViewAnchorSetter: NSViewRepresentable {
    let anchor: ViewAnchor

    func makeNSView(context: Context) -> NSView { Marker() }
    func updateNSView(_ view: NSView, context: Context) { anchor.view = view }

    private final class Marker: NSView {
        override var isFlipped: Bool { true }
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
    }
}

/// A button that opens an NSMenu under itself. `entries` is asked each time it opens.
struct KitMenuButton<Label: View>: View {
    let name: String
    let entries: () -> [MenuEntry]
    @ViewBuilder let label: Label
    @State private var anchor = ViewAnchor()

    init(_ name: String, entries: @escaping () -> [MenuEntry], @ViewBuilder label: () -> Label) {
        self.name = name
        self.entries = entries
        self.label = label()
    }

    var body: some View {
        Button {
            guard let view = anchor.view else { return }
            // After the button has let go of the mouse, so that it does not stay pressed behind the menu.
            DispatchQueue.main.async { KitMenu.popUp(entries(), under: view) }
        } label: { label }
            .background(ViewAnchorSetter(anchor: anchor))
            .accessibilityLabel(name)
            .accessibilityAddTraits(.isButton)
            .accessibilityHint("Opens a menu")
    }
}

extension View {
    /// A menu for a right click or a control-click on this view; other clicks go through to it.
    func kitContextMenu(_ entries: @escaping () -> [MenuEntry]) -> some View { overlay(ContextMenuCatcher(entries: entries)) }
}

private struct ContextMenuCatcher: NSViewRepresentable {
    let entries: () -> [MenuEntry]

    func makeNSView(context: Context) -> Catcher { Catcher() }
    func updateNSView(_ view: Catcher, context: Context) { view.entries = entries }

    final class Catcher: NSView {
        var entries: () -> [MenuEntry] = { [] }
        override func hitTest(_ point: NSPoint) -> NSView? {
            guard let event = NSApp.currentEvent else { return nil }
            let wanted = event.type == .rightMouseDown || (event.type == .leftMouseDown && event.modifierFlags.contains(.control))
            return wanted ? super.hitTest(point) : nil
        }
        override func menu(for event: NSEvent) -> NSMenu? {
            let entries = entries()
            return entries.isEmpty ? nil : KitMenu.make(entries)
        }
    }
}
