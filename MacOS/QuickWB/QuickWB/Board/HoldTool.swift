import Foundation

@MainActor struct HoldHost {
    var tool: () -> ToolId
    /// May refuse (view only, Solve not available): then nothing is held.
    var setTool: (ToolId) -> Void
    /// A gesture (drag, stroke) is in progress.
    var busy: () -> Bool
    /// Text is being edited.
    var editing: () -> Bool
}

/// What is known of a key press or release.
struct HoldKey: Equatable, Sendable {
    var code = ""
    var key = ""
    var mod = false
    var alt = false
    var shift = false
}

/// "Hold" tool shortcuts (src/ui/holdtool.ts, Keymap.isHold): the tool is active while its key is down and the tool from
/// before returns on release. Made for the side button of a pen: hold it to erase, let go to draw again.
///
///  - The key is followed by its physical key (`code`), so letting go of Shift first does not hide the release. Letting
///    go of a modifier the binding needs ends the hold too: AppKit sends no keyUp to views for a key released while Cmd
///    is down.
///  - Released in the middle of a stroke: the stroke is finished with the held tool, then the earlier tool returns
///    (changing the tool cancels a gesture).
///  - While the key is down the tool stays, as with "Keep tool active": a shape drawn with it does not switch to the
///    select tool for good.
///  - A tool the user picked some other way in the meantime is left alone, and so is text that is being typed.
@MainActor final class HoldTool {
    private struct Held {
        let tool: ToolId
        let previous: ToolId
        let code: String
        let key: String
        /// Modifiers the binding needs.
        let mod: Bool
        let alt: Bool
        let shift: Bool
        /// The key went up during a gesture: restore when the gesture ends.
        var released = false

        func isSame(_ k: HoldKey) -> Bool {
            !code.isEmpty && !k.code.isEmpty ? code == k.code : key.lowercased() == k.key.lowercased()
        }
    }

    private let host: HoldHost
    private var held: Held?
    /// The held tool was drawing when the pointer went up (see pointerEnding).
    private var drawing = false

    init(_ host: HoldHost) { self.host = host }

    var active: Bool { held != nil }

    /// The key of a hold command went down. `needs` are the modifiers of the binding that matched. Auto-repeat changes
    /// nothing.
    func press(_ tool: ToolId, _ key: HoldKey, needs: (mod: Bool, alt: Bool, shift: Bool), repeat: Bool = false) {
        if `repeat` { return }
        var previous = host.tool()
        if let before = held {
            // A second hold key on top of the first (or a release that never arrived): the way back stays the same.
            held = nil
            if before.released || previous == before.tool || previous == .select { previous = before.previous }
        }
        if previous != tool { host.setTool(tool) }
        if host.tool() != tool { return }
        held = Held(tool: tool, previous: previous, code: key.code, key: key.key, mod: needs.mod, alt: needs.alt, shift: needs.shift)
    }

    /// Any key went up.
    func keyUp(_ key: HoldKey) {
        guard let held, !held.released else { return }
        let modifierGone = (held.mod && !key.mod) || (held.alt && !key.alt) || (held.shift && !key.shift)
        if held.isSame(key) || modifierGone { release() }
    }

    /// The key is up, or its release can no longer be seen (the window lost focus).
    func release() {
        if held == nil { return }
        if host.busy() { held?.released = true } else { restore() }
    }

    /// Before the tools handle a pointer release: note whether the held tool is in use.
    func pointerEnding() { drawing = held != nil && host.busy() && host.tool() == held?.tool }

    /// After the tools handled a pointer release (or cancel).
    func pointerEnded() {
        let drawing = drawing
        self.drawing = false
        guard let held, !host.busy() else { return }
        if held.released { return restore() }
        // The gesture switched to the select tool (tool not kept active): the key is still down.
        if drawing, held.tool != .select, host.tool() == .select, !host.editing() { host.setTool(held.tool) }
    }

    /// Forget the hold without going back (the user picked a tool another way).
    func drop() { held = nil }

    private func restore() {
        guard let held else { return }
        self.held = nil
        if host.editing() { return }
        let now = host.tool()
        if now == held.previous { return }
        // Another tool: the user chose it while holding.
        if now == held.tool || now == .select { host.setTool(held.previous) }
    }
}
