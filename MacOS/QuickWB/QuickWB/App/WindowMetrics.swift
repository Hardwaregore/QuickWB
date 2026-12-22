import AppKit
import SwiftUI

/// Where things go in a window whose content reaches under the title bar.
enum WindowMetrics {
    /// The strip the traffic lights are in; pages start below it.
    static let titleBar: CGFloat = 52
    /// The traffic lights end here (from the window's left edge), with a gap: the first card of a board starts here,
    /// except in full screen. See `WindowModel.leadingInset`.
    static let trafficLights: CGFloat = 90
    /// The cards at the top of a board: with this distance from the top and this height they are centred on the
    /// traffic lights.
    static let barTop: CGFloat = 8
    static let barHeight: CGFloat = 36

    static let defaultSize = NSSize(width: 1440, height: 900)
    static let minSize = NSSize(width: 720, height: 480)
}

/// An empty part of a page that moves the window when dragged, and zooms or minimises it on a double click, as a
/// title bar does. Everything else in the window keeps its clicks.
struct WindowDragArea: NSViewRepresentable {
    func makeNSView(context: Context) -> NSView { DragView() }
    func updateNSView(_ view: NSView, context: Context) {}

    private final class DragView: NSView {
        override func mouseDown(with event: NSEvent) {
            guard event.clickCount == 2 else {
                window?.performDrag(with: event)
                return
            }
            switch UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick") {
            case "Minimize": window?.performMiniaturize(nil)
            case "None": break
            default: window?.performZoom(nil)
            }
        }
        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    }
}
