import SwiftUI

/// Bottom left: undo and redo, and the zoom (src/ui/zoom.ts). The percentage opens a menu; its first line resets the zoom,
/// which is what a click on it does on the web.
struct ZoomControlsView: View {
    let app: BoardApp

    var body: some View {
        let state = app.state, actions = app.actions!
        HStack(spacing: 2) {
            if state.mode != .export {
                ChromeButton("Undo", icon: .undo, command: .undo) { actions.undo() }.disabled(!state.canUndo)
                ChromeButton("Redo", icon: .redo, command: .redo) { actions.redo() }.disabled(!state.canRedo)
                ChromeSeparator(margin: 3)
            }
            ChromeButton("Zoom out", icon: .minus, command: .zoomOut) { actions.zoomOut() }
            Button { actions.zoomReset() } label: {
                Text(state.zoomText).font(.system(size: 12, weight: .medium)).monospacedDigit().lineLimit(1).fixedSize()
                    .padding(.horizontal, 4).frame(minWidth: 46)
            }
            .buttonStyle(ChromeButtonStyle(width: nil))
            .help(KeyText.liveTip("Reset zoom to 100%", .zoomReset))
            .kitContextMenu { Self.menu(app) }
            .accessibilityLabel("Zoom \(state.zoomText). Reset to 100%")
            ChromeButton("Zoom in", icon: .plus, command: .zoomIn) { actions.zoomIn() }
            ChromeButton("Zoom to fit", icon: .fit, command: .zoomToFit) { actions.zoomToFit() }
            KitMenuButton("Zoom menu") { Self.menu(app) } label: { IconView(.chevronDown, size: 9, weight: .semibold) }
                .buttonStyle(ChromeButtonStyle(width: 16))
                .help("Zoom menu")
        }
        .padding(.horizontal, 4)
        .frame(height: WindowMetrics.barHeight)
        .chromeCard()
        .reportsChrome("zoom", in: app.chrome)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("History and zoom")
    }

    static let levels = [0.25, 0.5, 1, 2, 4]

    static func menu(_ app: BoardApp) -> [MenuEntry] {
        let actions = app.actions!, state = app.state
        return [
            .item("Zoom in", icon: .plus, command: .zoomIn) { actions.zoomIn() },
            .item("Zoom out", icon: .minus, command: .zoomOut) { actions.zoomOut() },
            .item("Zoom to fit", icon: .fit, command: .zoomToFit, disabled: state.isEmpty) { actions.zoomToFit() },
            .separator,
        ] + levels.map { level in
            .item(
                CameraMath.formatZoom(level), command: level == 1 ? .zoomReset : nil, checked: abs(state.zoom - level) < level * 0.001, radio: true
            ) { zoom(app, to: level) }
        }
    }

    /// Around the middle of the board.
    static func zoom(_ app: BoardApp, to level: Double) {
        let vp = app.store.viewport
        app.store.setCamera(CameraMath.zoomAt(app.store.camera, Point(vp.w / 2, vp.h / 2), level))
    }
}
