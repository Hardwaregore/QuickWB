import Foundation

/// The commands that can have a keyboard shortcut. Raw values are what the web app stores.
enum CommandId: String, Sendable, CaseIterable {
    case toolSelect = "tool.select"
    case toolHand = "tool.hand"
    case toolPen = "tool.pen"
    case toolPencil = "tool.pencil"
    case toolHighlighter = "tool.highlighter"
    case toolEraser = "tool.eraser"
    case toolRect = "tool.rect"
    case toolEllipse = "tool.ellipse"
    case toolDiamond = "tool.diamond"
    case toolArrow = "tool.arrow"
    case toolLine = "tool.line"
    case toolText = "tool.text"
    case toolNote = "tool.note"
    case toolSolve = "tool.solve"
    case insertFiles, insertGraph, toggleToolLock
    case undo, redo, duplicate, delete, selectAll, lock, group, ungroup, editText, handwritingToLatex
    case forward, backward, front, back
    case zoomIn, zoomOut, zoomReset, zoomToFit
    case home, openBoard, saveBoard, export, help

    static func tool(_ tool: ToolId) -> CommandId { CommandId(rawValue: "tool." + tool.rawValue)! }

    /// The tool of a tool command, else nil.
    var tool: ToolId? { rawValue.hasPrefix("tool.") ? ToolId(rawValue: String(rawValue.dropFirst(5))) : nil }
}

enum CommandGroup: String, Sendable, CaseIterable { case tools = "Tools", edit = "Edit", view = "View", file = "File" }

struct Command: Sendable, Identifiable {
    let id: CommandId
    let group: CommandGroup
    let label: String
    let defaults: [String]
}

/// src/core/keymap.ts: keyboard commands, their default bindings, the user's own bindings (UserDefaults,
/// validated) and the matcher that turns a key event into a command.
///
/// A binding is a string: "[Mod+][Alt+][Shift+]Key", e.g. "V", "Mod+Shift+Z", "Shift+]", "?", "Delete".
/// "Mod" = Cmd. Key is the character the key types (letters upper case), so non-QWERTY layouts keep their own
/// letters. Symbols carry no Shift ("?" not "Shift+/"), except digits and brackets, which are read from the
/// physical key.
///
/// Fixed (not commands): Escape, Tab, Space (pan), the arrows (nudge), and copy / cut / paste.
///
/// A tool command can also be set to "hold": its tool is active only while the key is down, and the tool from
/// before returns on release. Made for the side button of a pen. Stored beside the bindings.
enum Keymap {
    /// Commands whose bindings the user changed. An empty list = no shortcut.
    typealias Overrides = [CommandId: [String]]
    /// The bindings in force, for every command.
    typealias Bindings = [CommandId: [String]]

    static let commands: [Command] = {
        func cmd(_ id: CommandId, _ group: CommandGroup, _ label: String, _ defaults: String...) -> Command {
            Command(id: id, group: group, label: label, defaults: defaults)
        }
        return [
            cmd(.toolSelect, .tools, "Select", "V"),
            cmd(.toolHand, .tools, "Pan", "H"),
            cmd(.toolPen, .tools, "Pen", "P"),
            cmd(.toolPencil, .tools, "Pencil", "Shift+P"),
            cmd(.toolHighlighter, .tools, "Highlighter", "M"),
            cmd(.toolEraser, .tools, "Eraser", "E"),
            cmd(.toolRect, .tools, "Rectangle", "R"),
            cmd(.toolEllipse, .tools, "Ellipse", "O"),
            cmd(.toolDiamond, .tools, "Diamond", "D"),
            cmd(.toolArrow, .tools, "Arrow", "A"),
            cmd(.toolLine, .tools, "Line", "L"),
            cmd(.toolText, .tools, "Text", "T"),
            cmd(.toolNote, .tools, "Sticky note", "N"),
            cmd(.toolSolve, .tools, "Solve", "S"),
            cmd(.insertFiles, .tools, "Insert image / file", "I"),
            cmd(.insertGraph, .tools, "Insert graph", "G"),
            cmd(.toggleToolLock, .tools, "Keep tool active", "Q"),

            cmd(.undo, .edit, "Undo", "Mod+Z"),
            cmd(.redo, .edit, "Redo", "Mod+Shift+Z", "Mod+Y"),
            cmd(.duplicate, .edit, "Duplicate", "Mod+D"),
            cmd(.delete, .edit, "Delete", "Delete", "Backspace"),
            cmd(.selectAll, .edit, "Select all", "Mod+A"),
            cmd(.lock, .edit, "Lock selection (unlock: right-click it, or Menu > Unlock all)", "Mod+Shift+L"),
            cmd(.group, .edit, "Group selection", "Mod+G"),
            cmd(.ungroup, .edit, "Ungroup selection", "Mod+Shift+G"),
            cmd(.editText, .edit, "Edit text of selection", "Enter"),
            cmd(.handwritingToLatex, .edit, "Turn handwriting into LaTeX"),
            cmd(.forward, .edit, "Bring forward", "]"),
            cmd(.backward, .edit, "Send backward", "["),
            cmd(.front, .edit, "Bring to front", "Shift+]"),
            cmd(.back, .edit, "Send to back", "Shift+["),

            cmd(.zoomIn, .view, "Zoom in", "Mod+="),
            cmd(.zoomOut, .view, "Zoom out", "Mod+-"),
            cmd(.zoomReset, .view, "Zoom to 100%", "Mod+0"),
            cmd(.zoomToFit, .view, "Zoom to fit", "Shift+1"),

            cmd(.home, .file, "Home — all boards"),
            cmd(.openBoard, .file, "Open board", "Mod+O"),
            cmd(.saveBoard, .file, "Save board to file", "Mod+S"),
            cmd(.export, .file, "Export PNG / PDF", "Mod+E"),
            cmd(.help, .file, "Keyboard shortcuts", "?"),
        ]
    }()

    private static let byId = Dictionary(uniqueKeysWithValues: commands.map { ($0.id, $0) })

    static func command(_ id: CommandId) -> Command { byId[id]! }

    // MARK: - Bindings

    private struct Chord {
        var mod = false
        var alt = false
        var shift = false
        var key = ""
        var text: String { (mod ? "Mod+" : "") + (alt ? "Alt+" : "") + (shift ? "Shift+" : "") + key }
    }

    /// Keys with a name rather than a character. Some are only listed so that they can be refused with a reason.
    private static let named: [String: String] = {
        let names = [
            "Enter", "Delete", "Backspace", "Home", "End", "PageUp", "PageDown", "Insert", "Escape", "Tab", "Space",
            "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown",
        ] + (1...12).map { "F\($0)" }
        return Dictionary(uniqueKeysWithValues: names.map { ($0.lowercased(), $0) })
    }()

    /// The stored form of a key: a named key, or one character (letters upper case). Nil otherwise.
    private static func normalKey(_ key: String) -> String? {
        if key == " " { return "Space" }
        let scalars = key.unicodeScalars
        guard scalars.count == 1, let c = scalars.first else { return named[key.lowercased()] }
        // Control characters and spaces of any kind are not bindable.
        switch c.properties.generalCategory {
        case .control, .format, .surrogate, .privateUse, .unassigned, .spaceSeparator, .lineSeparator, .paragraphSeparator: return nil
        default: break
        }
        let upper = c.properties.uppercaseMapping
        return upper.unicodeScalars.count == 1 ? upper : key
    }

    private static func parseBinding(_ text: String) -> Chord? {
        // (By scalar: a combining accent as the key must not merge with the "+" before it.)
        var rest = Substring(text).unicodeScalars
        func take(_ prefix: String) -> Bool {
            guard rest.starts(with: prefix.unicodeScalars) else { return false }
            rest = rest.dropFirst(prefix.count)
            return true
        }
        var c = Chord()
        c.mod = take("Mod+")
        c.alt = take("Alt+")
        c.shift = take("Shift+")
        guard let key = normalKey(String(rest)) else { return nil }
        c.key = key
        return c
    }

    /// `text` in its stored form, or nil when it is not a binding at all.
    static func canonicalBinding(_ text: String) -> String? { parseBinding(text)?.text }

    /// Why a binding may not be used (system or app keys), or nil when it may.
    ///
    /// Shorter than the web app's list, which also keeps clear of what browsers use: F1, F3, F5-F7, F10, F12,
    /// Cmd+T / R / P / L / F / J, Cmd+1-9, Cmd+Page Up / Down, Cmd+Shift+I / J / C / Delete / Backspace,
    /// Cmd+Option+I / J / C / U and Option+D / E / F / Home / F4 are free here. Kept: F11 (show desktop), hide,
    /// minimise, close, new, quit / log out, settings, the next window, and the screenshot keys Cmd+Shift+3-6.
    static func reservedReason(_ binding: String) -> String? {
        guard let c = parseBinding(binding) else { return "That key cannot be used." }
        let key = c.key
        if key == "Escape" { return "Escape cancels and deselects." }
        if key == "Tab" { return "Tab moves between controls." }
        if key == "Space" { return "Space pans the board." }
        if key.hasPrefix("Arrow") { return "Arrow keys nudge the selection." }
        let system = "That shortcut belongs to the system."
        if key == "F11" { return system }
        if c.mod && !c.alt {
            if !c.shift, ["C", "X", "V"].contains(key) { return "Copy, cut and paste keep the system shortcuts." }
            if ["W", "N", "Q", ",", "`"].contains(key) { return system }
            if !c.shift, ["H", "M"].contains(key) { return system }
            if c.shift, ["3", "4", "5", "6"].contains(key) { return system }
        }
        return nil
    }

    // MARK: - Events

    /// The digit of a "Digit3" / "Numpad3" code, or the letter of a "KeyA" one.
    private static func codeDigit(_ code: String, _ prefixes: [String] = ["Digit", "Numpad"]) -> String? {
        guard let last = code.utf8.last, (0x30...0x39).contains(last), prefixes.contains(String(code.dropLast())) else { return nil }
        return String(code.suffix(1))
    }

    /// The letter or digit printed on the physical key (Option changes what `key` says).
    private static func codeKey(_ code: String) -> String? {
        if code.utf8.count == 4, code.hasPrefix("Key"), let last = code.utf8.last, (0x41...0x5A).contains(last) { return String(code.suffix(1)) }
        return codeDigit(code)
    }

    private static let shiftedSymbol = ["+": "=", "_": "-", "!": "1", "{": "[", "}": "]"]

    /// Bindings this event may stand for, best first: the typed key with its exact modifiers, then without Shift
    /// (so Shift+V still picks Select and Mod+Shift+S still saves), then the same for what the physical key stands
    /// for on layouts that type something else there (zoom keys, digits, brackets). Empty for events with Control,
    /// whose combinations belong to the system.
    static func eventBindings(_ e: KeyLike) -> [String] {
        if e.ctrl { return [] }
        var keys = [normalKey((e.alt ? codeKey(e.code) : nil) ?? e.key), shiftedSymbol[e.key]]
        if e.meta || e.shift {
            if e.code == "Equal" || e.code == "NumpadAdd" { keys.append("=") }
            if e.code == "Minus" || e.code == "NumpadSubtract" { keys.append("-") }
            keys.append(codeDigit(e.code))
        }
        if !e.meta {
            if e.code == "BracketRight" { keys.append("]") }
            if e.code == "BracketLeft" { keys.append("[") }
        }
        var out: [String] = []
        for key in keys {
            guard let key else { continue }
            for shift in e.shift ? [true, false] : [false] {
                let text = Chord(mod: e.meta, alt: e.alt, shift: shift, key: key).text
                if !out.contains(text) { out.append(text) }
            }
        }
        return out
    }

    private static let modifierKeys: Set<String> = [
        "Shift", "Control", "Alt", "Meta", "AltGraph", "CapsLock", "NumLock", "ScrollLock", "Fn", "OS", "Super", "Hyper",
    ]

    enum Capture: Equatable, Sendable {
        case binding(String)
        case refused(String)
    }

    /// What pressing this would bind, for the shortcuts dialog. Nil for a bare modifier (keep waiting).
    static func captureBinding(_ e: KeyLike) -> Capture? {
        if modifierKeys.contains(e.key) { return nil }
        if e.ctrl { return .refused("Control shortcuts belong to macOS; use ⌘ instead.") }
        var shift = e.shift
        var key = (e.alt ? codeKey(e.code) : nil) ?? e.key
        if shift {
            if let digit = codeDigit(e.code, ["Digit"]) { key = digit } else if key == "{" { key = "[" } else if key == "}" { key = "]" }
        }
        guard let normal = normalKey(key) else { return .refused("That key cannot be used.") }
        // Other symbols already say whether Shift was held.
        if shift, normal.unicodeScalars.count == 1, let c = normal.unicodeScalars.first, !keepsShift(c) { shift = false }
        let binding = Chord(mod: e.meta, alt: e.alt, shift: shift, key: normal).text
        if let reason = reservedReason(binding) { return .refused(reason) }
        return .binding(binding)
    }

    /// Letters, numbers and brackets.
    private static func keepsShift(_ c: Unicode.Scalar) -> Bool {
        switch c.properties.generalCategory {
        case .uppercaseLetter, .lowercaseLetter, .titlecaseLetter, .modifierLetter, .otherLetter, .decimalNumber, .letterNumber, .otherNumber:
            return true
        default: return c == "[" || c == "]"
        }
    }

    // MARK: - Overrides

    private static let maxBindings = 4

    /// Stored overrides are untrusted: unknown commands, bad or reserved keys and repeats are dropped.
    static func sanitizeOverrides(_ raw: JSONValue?) -> Overrides {
        var out: Overrides = [:]
        guard case .object(let stored)? = raw?["bindings"] else { return out }
        var claimed = Set<String>()
        for c in commands {
            guard case .array(let list)? = stored[c.id.rawValue] else { continue }
            var kept: [String] = []
            for item in list.prefix(maxBindings) {
                guard case .string(let text) = item, !Serialize.longer(text, than: 40), let binding = canonicalBinding(text),
                    !claimed.contains(binding), reservedReason(binding) == nil
                else { continue }
                claimed.insert(binding)
                kept.append(binding)
            }
            // A list that held only junk says nothing; an empty one says "no shortcut".
            if !kept.isEmpty || list.isEmpty { out[c.id] = kept }
        }
        return out
    }

    /// The bindings in force: the user's, then every default the user has not given to something else.
    static func resolveBindings(_ overrides: Overrides) -> Bindings {
        let claimed = Set(overrides.values.joined())
        return Dictionary(uniqueKeysWithValues: commands.map { c in
            (c.id, overrides[c.id] ?? c.defaults.filter { !claimed.contains($0) })
        })
    }

    struct Match: Equatable, Sendable {
        let id: CommandId
        /// The binding that matched, e.g. "Shift+E".
        let binding: String
    }

    /// The command an event runs under these bindings and the binding it matched, or nil.
    static func matchBinding(_ e: KeyLike, _ bindings: Bindings) -> Match? {
        for candidate in eventBindings(e) {
            for c in commands where bindings[c.id]?.contains(candidate) == true { return Match(id: c.id, binding: candidate) }
        }
        return nil
    }

    /// The command an event runs under these bindings, or nil.
    static func matchCommand(_ e: KeyLike, _ bindings: Bindings) -> CommandId? { matchBinding(e, bindings)?.id }

    /// The modifiers a binding asks for (all false for text that is no binding).
    static func bindingModifiers(_ binding: String) -> (mod: Bool, alt: Bool, shift: Bool) {
        let c = parseBinding(binding) ?? Chord()
        return (c.mod, c.alt, c.shift)
    }

    /// Drop `binding` from every command but `keep`, as overrides.
    private static func takeAway(_ overrides: inout Overrides, _ binding: String, _ keep: CommandId) {
        for (id, list) in resolveBindings(overrides) where id != keep && list.contains(binding) {
            overrides[id] = list.filter { $0 != binding }
        }
    }

    /// Forget overrides that say what the defaults say anyway.
    private static func prune(_ overrides: Overrides) -> Overrides {
        overrides.filter { command($0.key).defaults != $0.value }
    }

    /// `overrides` with `binding` as the one shortcut of `id`, taken from whatever had it.
    static func assignBinding(_ overrides: Overrides, _ id: CommandId, _ binding: String) -> Overrides {
        var next = overrides
        takeAway(&next, binding, id)
        next[id] = [binding]
        return prune(next)
    }

    /// `overrides` with `id` back on its defaults, which are taken back from other commands (`lost`).
    static func resetBinding(_ overrides: Overrides, _ id: CommandId) -> (overrides: Overrides, lost: [CommandId]) {
        var next = overrides
        next[id] = nil
        var lost: [CommandId] = []
        for binding in command(id).defaults {
            for c in commands {
                guard let list = next[c.id], list.contains(binding) else { continue }
                next[c.id] = list.filter { $0 != binding }
                lost.append(c.id)
            }
        }
        return (prune(next), lost)
    }

    // MARK: - Hold

    /// Commands that can be "active while held": the tools.
    static func holdable(_ id: CommandId) -> Bool { id.tool != nil }

    /// Stored hold commands are untrusted: anything that is not a holdable command is dropped.
    static func sanitizeHolds(_ raw: JSONValue?) -> [CommandId] {
        guard case .array(let stored)? = raw?["hold"] else { return [] }
        let names = Set(stored.compactMap(\.stringValue))
        return commands.map(\.id).filter { holdable($0) && names.contains($0.rawValue) }
    }

    // MARK: - State

    static let keymapKey = "quickwb.keymap"

    @MainActor private static var cached: (overrides: Overrides, bindings: Bindings, holds: Set<CommandId>)?
    @MainActor private static var listeners: [(id: Int, call: @MainActor () -> Void)] = []
    @MainActor private static var nextListener = 0

    @MainActor private static func state() -> (overrides: Overrides, bindings: Bindings, holds: Set<CommandId>) {
        if let cached { return cached }
        let stored = AppPrefs.readStored(keymapKey)
        let overrides = sanitizeOverrides(stored)
        let read = (overrides, resolveBindings(overrides), Set(sanitizeHolds(stored)))
        cached = read
        return read
    }

    @MainActor private static func save(_ overrides: Overrides, _ holds: Set<CommandId>) {
        cached = (overrides, resolveBindings(overrides), holds)
        let bindings = Dictionary(uniqueKeysWithValues: overrides.map { ($0.key.rawValue, JSONValue($0.value)) })
        var stored: JSONObject = ["bindings": .object(bindings)]
        if !holds.isEmpty { stored["hold"] = JSONValue(commands.map(\.id).filter(holds.contains).map(\.rawValue)) }
        AppPrefs.writeStored(keymapKey, .object(stored))
        for listener in listeners { listener.call() }
    }

    @MainActor static func currentOverrides() -> Overrides { state().overrides }
    @MainActor static func currentBindings() -> Bindings { state().bindings }
    @MainActor static func saveOverrides(_ overrides: Overrides) { save(overrides, state().holds) }

    /// Is this command active only while its key is held?
    @MainActor static func isHold(_ id: CommandId) -> Bool { state().holds.contains(id) }

    @MainActor static func setHold(_ id: CommandId, _ hold: Bool) {
        if !holdable(id) || isHold(id) == hold { return }
        var holds = state().holds
        if hold { holds.insert(id) } else { holds.remove(id) }
        save(state().overrides, holds)
    }

    /// Is anything different from the defaults (a binding or a hold)?
    @MainActor static func keymapChanged() -> Bool { !state().overrides.isEmpty || !state().holds.isEmpty }

    /// Every binding back to its default and no command on hold.
    @MainActor static func resetKeymap() { save([:], []) }

    /// Returns an unsubscribe function.
    @discardableResult
    @MainActor static func onKeymapChange(_ fn: @escaping @MainActor () -> Void) -> @MainActor () -> Void {
        nextListener += 1
        let id = nextListener
        listeners.append((id, fn))
        return { listeners.removeAll { $0.id == id } }
    }

    /// Forget what was read (tests).
    @MainActor static func resetKeymapCache() { cached = nil }

    @MainActor static func bindingsOf(_ id: CommandId) -> [String] { currentBindings()[id] ?? [] }

    /// All current bindings of a command, "Mod+Shift+Z / Mod+Y" ('' = none).
    @MainActor static func keysFor(_ id: CommandId) -> String { bindingsOf(id).joined(separator: " / ") }

    /// The command that has this binding now, other than `except`.
    @MainActor static func boundTo(_ binding: String, _ except: CommandId? = nil) -> CommandId? {
        let bindings = currentBindings()
        return commands.first { $0.id != except && bindings[$0.id]?.contains(binding) == true }?.id
    }

    /// Menus and tooltips outside the keymap write their key hints as the default binding ('Mod+D'). Gives back
    /// what that command is bound to now ('' = nothing); hints that are no command's default ('Mod+C') are
    /// returned as they are.
    @MainActor static func hintKeys(_ hint: String) -> String {
        guard let owner = commands.first(where: { $0.defaults.first == hint || (!$0.defaults.isEmpty && $0.defaults.joined(separator: " / ") == hint) })
        else { return hint }
        return bindingsOf(owner.id).first ?? ""
    }
}
