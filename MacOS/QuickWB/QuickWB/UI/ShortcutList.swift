import Foundation

/// What the shortcuts dialog lists (src/ui/shortcutlist.ts): every command of Keymap, which the user can rebind, and
/// the fixed keys and gestures that cannot be changed.
enum ShortcutList {
    /// The names of the tools in the toolbar and the menus (TOOL_LABELS).
    static func toolLabel(_ tool: ToolId) -> String {
        switch tool {
        case .select: "Select"
        case .hand: "Pan"
        case .pen: "Pen"
        case .pencil: "Pencil"
        case .highlighter: "Highlighter"
        case .eraser: "Eraser"
        case .rect: "Rectangle"
        case .ellipse: "Ellipse"
        case .diamond: "Diamond"
        case .arrow: "Arrow"
        case .line: "Line"
        case .text: "Text"
        case .note: "Sticky note"
        case .solve: "Solve"
        }
    }

    struct Info: Equatable, Sendable, Identifiable {
        let group: CommandGroup
        let label: String
        /// Default (or fixed) keys; alternatives separated by " / ".
        let keys: String
        /// Set for rows the user can rebind: they show Keymap.keysFor(command) instead of `keys`.
        var command: CommandId?
        var id: String { command?.rawValue ?? "fixed.\(group.rawValue).\(label)" }
    }

    private static let fixed = [
        Info(group: .edit, label: "Cut / Copy / Paste", keys: "Mod+X / Mod+C / Mod+V"),
        Info(group: .edit, label: "Finish text editing", keys: "Esc / Mod+Enter"),
        Info(group: .edit, label: "While typing: go to the style panel (Esc returns to the text)", keys: "Tab"),
        Info(group: .edit, label: "Nudge (10 px with Shift)", keys: "Arrow keys"),
        Info(group: .edit, label: "Cancel / Deselect", keys: "Esc"),
        Info(group: .view, label: "Pan", keys: "Middle drag / Space+Drag"),
        Info(group: .view, label: "Zoom", keys: "Mod+Scroll / Pinch"),
    ]

    static let shortcuts: [Info] =
        Keymap.commands.map { Info(group: $0.group, label: $0.label, keys: $0.defaults.joined(separator: " / "), command: $0.id) } + fixed

    /// A command's name without its remarks: "Lock selection (unlock: ...)" is "Lock selection".
    static func label(_ id: CommandId) -> String {
        let label = Keymap.command(id).label
        guard label.hasSuffix(")"), let open = label.range(of: " (") else { return label }
        return String(label[..<open.lowerBound])
    }

    /// The caps of "Mod+Shift+Z / Mod+Y": one list per alternative (keyCaps of src/ui/dialogs.ts).
    static func caps(_ keys: String) -> [[String]] {
        if keys.isEmpty { return [] }
        return keys.components(separatedBy: " / ").map { combo in
            // A trailing "+" is the plus key itself.
            let parts = combo == "+" ? ["+"] : combo.hasSuffix("++") ? combo.dropLast(2).components(separatedBy: "+") + ["+"] : combo.components(separatedBy: "+")
            // Modifiers in the order of macOS: Option, Shift, Command.
            let order = ["Alt", "Shift", "Mod"]
            return order.filter(parts.contains).map(cap) + parts.filter { !order.contains($0) }.map(cap)
        }
    }

    private static func cap(_ part: String) -> String {
        switch part {
        case "Mod": "⌘"
        case "Shift": "⇧"
        case "Alt": "⌥"
        case "Delete": "⌦"
        case "Backspace": "⌫"
        case "Enter": "Return"
        default: part
        }
    }
}
