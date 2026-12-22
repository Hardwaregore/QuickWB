import AppKit
import SwiftUI

/// Changing the key bindings (`rebinder` of src/ui/dialogs.ts): press a shortcut, then the new keys. A key in use is
/// offered for reassignment, a key of the system is refused, a tool can be set to Hold.
@MainActor @Observable final class ShortcutRebinder {
    /// The command whose new keys are awaited.
    private(set) var capturing: CommandId?
    struct Conflict: Equatable { let id: CommandId; let binding: String; let other: CommandId }
    /// The pressed keys belong to another command: Reassign or Cancel.
    private(set) var conflict: Conflict?
    private(set) var status = ""

    static func shown(_ id: CommandId) -> String { KeyText.display(Keymap.keysFor(id)) }
    private func label(_ id: CommandId) -> String { ShortcutList.label(id) }

    private func say(_ text: String) {
        status = text
        AccessibilityNotification.Announcement(text).post()
    }

    static func rowLabel(_ id: CommandId, capturing: Bool) -> String {
        let label = ShortcutList.label(id)
        if capturing { return "Press the new shortcut for \(label). Escape cancels." }
        let now = shown(id)
        return "Change shortcut for \(label), now \(now.isEmpty ? "not set" : now)"
    }

    /// A press on a command's keys: waits for the new ones, or gives up when it was waiting.
    func toggle(_ id: CommandId) {
        if capturing == id { return stop() }
        conflict = nil
        capturing = id
        say("Press the new shortcut for \(label(id)). Escape cancels.")
    }

    func stop() { capturing = nil }

    /// Escape while the question about a key in use is open.
    func cancelConflict() {
        conflict = nil
        say("Nothing changed.")
    }

    /// A key while `capturing` or a question is open. False: the key is not for this.
    func key(_ key: KeyLike) -> Bool {
        if conflict != nil, key.key == "Escape" {
            cancelConflict()
            return true
        }
        guard let id = capturing else { return false }
        // Tab is never a shortcut: give up and let the focus move.
        if key.key == "Tab" {
            stop()
            return false
        }
        if key.key == "Escape" {
            stop()
            say("Nothing changed.")
            return true
        }
        if key.repeat { return true }
        switch Keymap.captureBinding(key) {
        case nil: break
        case .refused(let why): say("\(why) Press other keys, or Escape to cancel.")
        case .binding(let binding):
            stop()
            if let other = Keymap.boundTo(binding, id) {
                conflict = Conflict(id: id, binding: binding, other: other)
                say("\(KeyText.display(binding)) is used by \(label(other)). Reassign it to \(label(id))?")
            } else {
                assign(id, binding)
            }
        }
        return true
    }

    func reassign() {
        guard let conflict else { return }
        self.conflict = nil
        assign(conflict.id, conflict.binding)
    }

    private func assign(_ id: CommandId, _ binding: String) {
        let other = Keymap.boundTo(binding, id)
        Keymap.saveOverrides(Keymap.assignBinding(Keymap.currentOverrides(), id, binding))
        let left = other.map { o in " \(label(o)) \(Self.shown(o).isEmpty ? "now has no shortcut" : "keeps \(Self.shown(o))")." } ?? ""
        say("\(label(id)) is now \(KeyText.display(binding)).\(left)")
    }

    func reset(_ id: CommandId) {
        stop()
        conflict = nil
        let (overrides, lost) = Keymap.resetBinding(Keymap.currentOverrides(), id)
        Keymap.saveOverrides(overrides)
        let taken = lost.isEmpty ? "" : " Taken back from \(lost.map(label).joined(separator: ", "))."
        say("\(label(id)) is back to \(Self.shown(id).isEmpty ? "no shortcut" : Self.shown(id)).\(taken)")
    }

    func resetAll() {
        stop()
        conflict = nil
        Keymap.resetKeymap()
        say("All shortcuts are back to their defaults.")
    }

    func toggleHold(_ id: CommandId) {
        stop()
        conflict = nil
        let on = !Keymap.isHold(id)
        Keymap.setHold(id, on)
        say(on ? "\(label(id)) is active while its key is held. The tool from before returns on release." : "\(label(id)) stays active after its key is pressed.")
    }
}

/// Every shortcut, each changed by pressing the new keys. In the "Keyboard shortcuts" dialog and in Settings.
struct ShortcutsList: View {
    let rebinder: ShortcutRebinder

    var body: some View {
        HStack(alignment: .top, spacing: 28) {
            column([.tools, .view])
            column([.edit, .file])
        }
        .background(KeyCapture(rebinder: rebinder))
        .onDisappear { rebinder.stop() }
    }

    private func column(_ groups: [CommandGroup]) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(groups, id: \.self) { group in
                Text(group.rawValue).font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.ink2)
                    .padding(.top, 14).padding(.bottom, 4).accessibilityAddTraits(.isHeader)
                let rows = ShortcutList.shortcuts.filter { $0.group == group }
                ForEach(rows) { row in
                    if let id = row.command { CommandRow(rebinder: rebinder, id: id, label: row.label) } else { FixedRow(info: row) }
                    if row != rows.last { Rectangle().fill(Theme.surface2).frame(height: 1) }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct FixedRow: View {
    let info: ShortcutList.Info

    var body: some View {
        HStack(spacing: 12) {
            Text(info.label).fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading)
            KeyCaps(keys: info.keys).padding(.trailing, 5)
        }
        .frame(minHeight: 32)
        .accessibilityElement(children: .combine)
    }
}

private struct CommandRow: View {
    let rebinder: ShortcutRebinder
    let id: CommandId
    let label: String
    @State private var hovered = false

    var body: some View {
        _ = ChromeWatch.shared.keys
        let keys = Keymap.keysFor(id)
        let capturing = rebinder.capturing == id
        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 2) {
                Text(label).fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading).padding(.trailing, 10)
                if Keymap.holdable(id) { HoldButton(on: Keymap.isHold(id), label: ShortcutList.label(id)) { rebinder.toggleHold(id) } }
                Button { rebinder.toggle(id) } label: {
                    Group {
                        if capturing { Text("Press keys…").font(.system(size: 12, weight: .medium)).foregroundStyle(Theme.link) }
                        else if keys.isEmpty { Text("Not set").font(.system(size: 12, weight: .medium)).foregroundStyle(Theme.ink2) }
                        else { KeyCaps(keys: keys) }
                    }
                    .padding(.horizontal, 4)
                    .frame(minWidth: 28, minHeight: 28)
                    .background(hovered && !capturing ? Theme.surface2 : .clear, in: .rect(cornerRadius: Theme.radiusSmall))
                    .overlay {
                        let shape = RoundedRectangle(cornerRadius: Theme.radiusSmall)
                        if capturing { shape.strokeBorder(Theme.accent, style: StrokeStyle(lineWidth: 1, dash: [4, 3])) } else if hovered { shape.strokeBorder(Theme.border) }
                    }
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .onHover { hovered = $0 }
                .accessibilityLabel(ShortcutRebinder.rowLabel(id, capturing: capturing))
                if Keymap.currentOverrides()[id] != nil {
                    Kit.IconButton("Reset \(ShortcutList.label(id)) to default", icon: .undo, size: 11) { rebinder.reset(id) }
                }
            }
            .frame(minHeight: 32)
            if let conflict = rebinder.conflict, conflict.id == id {
                HStack(spacing: 6) {
                    Spacer(minLength: 0)
                    Text("\(KeyText.display(conflict.binding)) is used by \(ShortcutList.label(conflict.other)).").font(.system(size: 12))
                    Kit.Button("Reassign", kind: .primary, small: true) { rebinder.reassign() }.keyboardShortcut(.defaultAction)
                    Kit.Button("Cancel", small: true) { rebinder.cancelConflict() }
                }
                .padding(.vertical, 5)
            }
        }
    }
}

private struct HoldButton: View {
    let on: Bool
    let label: String
    let action: () -> Void
    @State private var hovered = false

    var body: some View {
        Button(action: action) {
            Text("Hold").font(.system(size: 11, weight: on ? .medium : .regular))
                .foregroundStyle(on ? Theme.accentInk : hovered ? Theme.ink : Theme.ink3)
                .padding(.horizontal, 7)
                .frame(height: 20)
                .background(on ? Theme.accent : hovered ? Theme.surface2 : .clear, in: .capsule)
                .overlay { Capsule().strokeBorder(on ? Theme.accent : Theme.border).allowsHitTesting(false) }
                .contentShape(.capsule)
        }
        .buttonStyle(.plain)
        .onHover { hovered = $0 }
        .padding(.trailing, 2)
        .help("Use \(label) only while its key is held")
        .accessibilityLabel("Hold \(label)")
        .accessibilityAddTraits(on ? .isSelected : [])
    }
}

/// "⇧ ⌘ Z / ⌘ Y": one cap per key.
struct KeyCaps: View {
    let keys: String

    var body: some View {
        let combos = ShortcutList.caps(keys)
        HStack(spacing: 5) {
            ForEach(combos.indices, id: \.self) { i in
                if i > 0 { Text("/").font(.system(size: 12)).foregroundStyle(Theme.ink2) }
                HStack(spacing: 3) {
                    ForEach(combos[i].indices, id: \.self) { j in
                        Text(combos[i][j])
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(Theme.ink)
                            .padding(.horizontal, 5)
                            .frame(minWidth: 20, minHeight: 19)
                            .background(Theme.surface2, in: .rect(cornerRadius: 5))
                            .overlay { RoundedRectangle(cornerRadius: 5).strokeBorder(Theme.border).allowsHitTesting(false) }
                    }
                }
            }
        }
        .fixedSize()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(KeyText.display(keys))
    }
}

/// Takes every key of the window while a new shortcut is awaited, those of the menu bar included, and gives up when the
/// mouse goes down elsewhere or the window is left.
private struct KeyCapture: NSViewRepresentable {
    let rebinder: ShortcutRebinder

    func makeNSView(context: Context) -> CaptureView { CaptureView() }
    func updateNSView(_ view: CaptureView, context: Context) { view.rebinder = rebinder }

    final class CaptureView: NSView {
        weak var rebinder: ShortcutRebinder?
        private var monitor: Any?

        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            remove()
            NotificationCenter.default.removeObserver(self)
            guard let window else { return }
            NotificationCenter.default.addObserver(self, selector: #selector(left), name: NSWindow.didResignKeyNotification, object: window)
            monitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown]) { [weak self] event in
                let used = MainActor.assumeIsolated {
                    guard let self, event.window === self.window, let rebinder = self.rebinder else { return false }
                    return rebinder.key(KeyLike(event))
                }
                return used ? nil : event
            }
        }

        override func viewWillMove(toWindow newWindow: NSWindow?) {
            super.viewWillMove(toWindow: newWindow)
            if newWindow == nil { remove() }
        }

        private func remove() {
            if let monitor { NSEvent.removeMonitor(monitor) }
            monitor = nil
        }

        @objc private func left() { rebinder?.stop() }
    }
}

/// The dialog of "Keyboard shortcuts" (initHelp of src/ui/dialogs.ts).
struct ShortcutsView: View {
    var size = NSSize(width: 760, height: 720)
    let done: () -> Void
    @State private var rebinder = ShortcutRebinder()

    static let hint = "Select a shortcut to change it, then press the new keys. Turn on Hold to use a tool only while its key is down, such as an eraser on the side button of a pen."

    static func navigationText(_ wheel: WheelMode) -> String {
        let scroll = wheel == .auto ? "A mouse wheel zooms, a trackpad scroll pans" : wheel == .zoom ? "Scrolling zooms" : "Scrolling pans"
        return "\(scroll) (Menu > Scroll wheel); over a PDF, scrolling moves through it. Middle-drag or Space-drag pans; pinch or ⌘+scroll zooms."
    }

    /// Opens the dialog in the board's window (once).
    @MainActor static func show(in window: WindowModel) {
        guard !window.modals.contains(where: { $0.name == name }) else { return }
        let size = size(in: window.nsWindow?.contentView?.bounds.size)
        window.present(name) { handle in ShortcutsView(size: size) { handle.close() } }
    }

    /// Inside its window, below the title bar.
    static func size(in room: NSSize?) -> NSSize {
        guard let room else { return NSSize(width: 760, height: 720) }
        return NSSize(width: min(760, max(680, room.width - 40)), height: min(720, max(400, room.height - WindowMetrics.titleBar - 20)))
    }
    private static let name = "shortcuts"

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("Keyboard shortcuts").font(.system(size: 15, weight: .semibold)).accessibilityAddTraits(.isHeader)
                Spacer()
                Kit.IconButton("Close", icon: .close, size: 12, action: done).keyboardShortcut(.cancelAction)
            }
            Text(Self.navigationText(ChromeWatch.shared.wheelMode)).foregroundStyle(Theme.ink2).lineSpacing(2).fixedSize(horizontal: false, vertical: true).padding(.top, 4)
            Text(Self.hint).fontWeight(.medium).lineSpacing(2).fixedSize(horizontal: false, vertical: true).padding(.top, 6)
            ScrollView { ShortcutsList(rebinder: rebinder).padding(.trailing, 12) }.padding(.trailing, -12).padding(.top, 4)
            ShortcutsFoot(rebinder: rebinder) { Kit.Button("Done", kind: .primary) { done() } }
        }
        .padding(.horizontal, 20)
        .padding(.top, 18)
        .font(.kitBody)
        .foregroundStyle(Theme.ink)
        .frame(width: size.width, height: size.height)
    }
}

/// What just happened, "Reset all", and the buttons at the end.
struct ShortcutsFoot<Buttons: View>: View {
    let rebinder: ShortcutRebinder
    @ViewBuilder let buttons: Buttons

    var body: some View {
        _ = ChromeWatch.shared.keys
        return VStack(spacing: 0) {
            Kit.Hairline().padding(.horizontal, -20)
            HStack(spacing: 8) {
                Text(rebinder.status).font(.system(size: 12)).foregroundStyle(Theme.ink2).lineLimit(2).frame(maxWidth: .infinity, alignment: .leading)
                Kit.Button("Reset all", disabled: !Keymap.keymapChanged()) { rebinder.resetAll() }
                buttons
            }
            .frame(minHeight: 50)
        }
    }
}
