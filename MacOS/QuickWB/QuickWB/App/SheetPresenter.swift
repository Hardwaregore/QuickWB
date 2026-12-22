import AppKit
import SwiftUI

/// Shows the dialogs of a WindowModel as sheets, each on top of the one before.
@MainActor final class SheetPresenter {
    private unowned let model: WindowModel
    private var shown: [(handle: ModalHandle, sheet: SheetWindow)] = []
    /// While the app quits: a window that asks something comes to the front, or nobody would see what it waits for.
    static var raises = false

    init(_ model: WindowModel) { self.model = model }

    /// Brings the sheets in line with `model.modals`.
    func sync() {
        guard let window = model.nsWindow else { return }
        while let top = shown.last, !model.modals.contains(where: { $0 === top.handle }) {
            shown.removeLast()
            top.sheet.sheetParent?.endSheet(top.sheet)
            top.sheet.orderOut(nil)
            // The hosted view (and what was typed into it) goes now, not when AppKit lets go of the window.
            top.sheet.contentViewController = nil
        }
        for handle in model.modals.dropFirst(shown.count) {
            let sheet = SheetWindow(handle, theme: model.theme)
            let parent = shown.last?.sheet ?? window
            shown.append((handle, sheet))
            if Self.raises { window.makeKeyAndOrderFront(nil) }
            parent.beginSheet(sheet)
        }
    }

    func applyTheme() { for item in shown { item.sheet.appearance = Theme.appearance(model.theme) } }
}

final class SheetWindow: NSWindow {
    private weak var handle: ModalHandle?

    init(_ handle: ModalHandle, theme: ThemeName) {
        self.handle = handle
        super.init(contentRect: NSRect(x: 0, y: 0, width: 420, height: 200), styleMask: [.titled], backing: .buffered, defer: true)
        isReleasedWhenClosed = false
        isRestorable = false
        // AppKit would not quit while any dialog is open. Work that must not be cut off still holds it.
        preventsApplicationTerminationWhenModal = !handle.dismissible
        appearance = Theme.appearance(theme)
        let host = NSHostingController(rootView: WholePoints { handle.view })
        host.sizingOptions = [.preferredContentSize]
        contentViewController = host
        setAccessibilityIdentifier(handle.name)
    }

    override var canBecomeKey: Bool { true }

    /// Escape, wherever the focus is.
    override func cancelOperation(_ sender: Any?) { handle?.cancel() }
}

/// Rounds the size of a dialog up to whole points. Windows have whole sizes: with a dialog 178.5 wide AppKit went back
/// and forth between 178 and 179 until it ended the app ("more Update Constraints in Window passes than ...").
private struct WholePoints: Layout {
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let size = subviews.first?.sizeThatFits(proposal) ?? .zero
        return CGSize(width: size.width.rounded(.up), height: size.height.rounded(.up))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews.first?.place(at: bounds.origin, proposal: ProposedViewSize(bounds.size))
    }
}
