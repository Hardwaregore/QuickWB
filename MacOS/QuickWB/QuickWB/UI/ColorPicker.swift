import AppKit
import SwiftUI

/// "Custom colour": the colour panel of macOS, working on the selection (or the defaults) of the board whose style
/// panel opened it. Picking is seen at once and is one undo step per pick. Another selection shows its own colour in it.
@MainActor final class ColorPicker: NSObject {
    static let shared = ColorPicker()

    private weak var owner: StylePanelModel?
    private var stroke = true
    /// The colour in the panel was set here, not picked.
    private var quiet = false
    private var pending: Task<Void, Never>?

    /// The colour panel is open for this style panel's stroke or fill.
    func isOpen(for model: StylePanelModel, stroke: Bool) -> Bool {
        owner === model && self.stroke == stroke && NSColorPanel.sharedColorPanelExists && NSColorPanel.shared.isVisible
    }

    func open(_ model: StylePanelModel, stroke: Bool) {
        finish()
        owner = model
        self.stroke = stroke
        let panel = NSColorPanel.shared
        panel.showsAlpha = false
        panel.isContinuous = true
        panel.title = stroke ? "Stroke colour" : "Fill colour"
        show(model.shownColor(stroke: stroke))
        panel.setTarget(self)
        panel.setAction(#selector(picked(_:)))
        panel.orderFront(nil)
    }

    /// The board shows something else now: the panel takes over its colour.
    func follow(_ model: StylePanelModel) {
        guard isOpen(for: model, stroke: stroke), pending == nil else { return }
        show(model.shownColor(stroke: stroke))
    }

    /// The board is left.
    func close(_ model: StylePanelModel) {
        guard owner === model else { return }
        finish()
        owner = nil
        guard NSColorPanel.sharedColorPanelExists else { return }
        NSColorPanel.shared.setTarget(nil)
        NSColorPanel.shared.orderOut(nil)
    }

    private func show(_ color: Color?) {
        guard let color, let owner, let shown = Self.nsColor(color, owner.app.store.theme), Self.hex(NSColorPanel.shared.color) != Self.hex(shown) else { return }
        quiet = true
        NSColorPanel.shared.color = shown
        quiet = false
    }

    @objc private func picked(_ panel: NSColorPanel) {
        guard !quiet, let color = Self.hex(panel.color) else { return }
        apply(color)
    }

    /// Shows a picked colour, and makes it an undo step once the mouse is up and nothing more comes.
    func apply(_ color: Color) {
        // The selection may have nothing left to colour, such as a photo.
        guard let owner, owner.shownColor(stroke: stroke) != nil else { return }
        owner.pick(color, stroke: stroke, preview: true)
        pending?.cancel()
        pending = Task { [weak self] in
            repeat { try? await Task.sleep(for: .milliseconds(300)) } while !Task.isCancelled && NSEvent.pressedMouseButtons != 0
            if !Task.isCancelled { self?.finish() }
        }
    }

    /// The colour is on the elements already. While text is edited, its session makes the step.
    func finish() {
        guard pending != nil else { return }
        pending?.cancel()
        pending = nil
        guard let store = owner?.app.store, store.editingId == nil else { return }
        store.commit()
    }

    /// "#rrggbb", lower case.
    static func hex(_ color: NSColor) -> Color? {
        guard let c = color.usingColorSpace(.sRGB) else { return nil }
        func byte(_ v: CGFloat) -> Int { Int((max(0, min(1, v)) * 255).rounded()) }
        return String(format: "#%02x%02x%02x", byte(c.redComponent), byte(c.greenComponent), byte(c.blueComponent))
    }

    static func nsColor(_ color: Color, _ theme: ThemeName) -> NSColor? { Theme.boardColor(color, theme).map { NSColor($0) } }
}
