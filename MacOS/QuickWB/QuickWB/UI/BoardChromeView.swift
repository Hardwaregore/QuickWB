import AppKit
import SwiftUI

/// All floating cards of a board window and where they are (the layout rules of src/style.css): the menu and the name at
/// the top left, the tools in the middle, the cards at the top right (`trailing`: the account and the people of a board
/// on the server, and Share; Share alone without it), the style panel at the left, zoom at the bottom left, the hint of an
/// empty board, and the export bar instead of the tools while exporting. Presses beside the cards go to the board below.
///
/// Put it over the canvas in a space named ChromeLayout.space that fills the window.
struct BoardChromeView<Trailing: View>: View {
    let app: BoardApp
    @ViewBuilder let trailing: (ChromeRules) -> Trailing

    init(app: BoardApp, @ViewBuilder trailing: @escaping (ChromeRules) -> Trailing) {
        self.app = app
        self.trailing = trailing
    }

    private var gap: CGFloat { Theme.gap }

    var body: some View {
        GeometryReader { geometry in
            let size = geometry.size, leading = app.window.leadingInset
            let rules = ChromeRules(width: size.width, height: size.height, leading: leading)
            let exporting = app.state.mode == .export
            ZStack(alignment: .topLeading) {
                EmptyHintView(app: app).frame(maxWidth: .infinity, maxHeight: .infinity).padding(.top, -app.window.titleBarDrop)
                // Beside the cards the top strip moves the window, as a title bar does.
                if !app.window.isFullScreen { WindowDragArea().frame(height: WindowMetrics.barTop + WindowMetrics.barHeight) }
                TopRow(leading: leading, margin: gap) {
                    // Each in a container: there are three of them even while one shows nothing.
                    HStack(spacing: 8) {
                        MainMenuButton(app: app)
                        TopLeftBar(app: app, rules: rules)
                    }
                    HStack { ToolbarView(app: app) }
                    HStack(spacing: 8) { trailing(rules) }
                }
                .padding(.top, WindowMetrics.barTop)
                if !exporting {
                    StylePanelPlace(text: editedText) { StylePanelView(app: app) }
                }
                ZoomControlsView(app: app).padding(gap).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomLeading)
                ExportBarView(app: app, shape: rules.exportBar)
                    .padding(.top, exportTop(rules)).padding(.trailing, gap).padding(.leading, gap)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: rules.exportBar == .column ? .topTrailing : .top)
            }
            .frame(width: size.width, height: size.height, alignment: .topLeading)
        }
        .onDisappear { ColorPicker.shared.close(app.chromeModel.style) }
    }

    /// The editor knows it to the point; the model follows the store. From the top of this view, which starts below the
    /// title bar in full screen while that is down.
    private var editedText: Rect? {
        guard let followed = app.chromeModel.style.editedText else { return nil }
        var frame = (app.textEditor?.textFrame).map { Rect($0) } ?? followed
        frame.y -= app.window.titleBarDrop
        return frame
    }

    /// Beside the traffic lights when it fits there, else below them.
    private func exportTop(_ rules: ChromeRules) -> CGFloat {
        rules.exportBar == .row ? WindowMetrics.barTop - 2 : WindowMetrics.titleBar
    }
}

/// Puts the style panel where it leaves the text being edited free (placeStylePanel of src/ui/stylepanel.ts): at the
/// left under the top cards, and never over the zoom controls; it scrolls in less room than it needs.
struct StylePanelPlace: Layout {
    var text: Rect?

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize { proposal.replacingUnspecifiedDimensions() }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard let card = subviews.first else { return }
        let ideal = card.sizeThatFits(ProposedViewSize(width: StylePanelView.width, height: nil))
        let end = bounds.height - Theme.gap
        let place = ScreenLayout.placeCard(
            Viewport(w: bounds.width, h: bounds.height), card: Viewport(w: ideal.width, h: ideal.height), text: text, gap: Theme.gap, top: WindowMetrics.titleBar,
            bottomLeft: end - WindowMetrics.barHeight - ScreenLayout.space, bottomRight: end)
        card.place(at: CGPoint(x: bounds.minX + place.x, y: bounds.minY + place.y), proposal: ProposedViewSize(width: StylePanelView.width, height: place.maxHeight))
    }
}

extension BoardChromeView where Trailing == ShareButton {
    init(app: BoardApp) { self.init(app: app) { ShareButton(app: app, showsLabel: $0.showsShareLabel) } }
}

/// The three groups of the top row: the first from `leading`, the last to the right edge, and the middle one centred
/// in the window unless one of the others is in the way.
struct TopRow: Layout {
    var leading: CGFloat
    var margin: CGFloat
    /// Between two groups.
    var spacing: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        CGSize(width: proposal.replacingUnspecifiedDimensions().width, height: subviews.map { $0.sizeThatFits(.unspecified).height }.max() ?? 0)
    }

    /// Where the middle group starts, and the most it may take.
    static func middle(width: CGFloat, from left: CGFloat, to right: CGFloat, ideal: CGFloat) -> (x: CGFloat, width: CGFloat) {
        let room = max(0, right - left), shown = min(ideal, room)
        return (min(max((width - shown) / 2, left), right - shown), room)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard subviews.count == 3 else { return }
        let first = subviews[0].sizeThatFits(.unspecified), last = subviews[2].sizeThatFits(.unspecified)
        subviews[0].place(at: CGPoint(x: bounds.minX + leading, y: bounds.minY), proposal: ProposedViewSize(first))
        subviews[2].place(at: CGPoint(x: bounds.maxX - margin - last.width, y: bounds.minY), proposal: ProposedViewSize(last))
        let left = leading + (first.width > 0 ? first.width + spacing : 0)
        let right = bounds.width - margin - (last.width > 0 ? last.width + spacing : 0)
        let room = ProposedViewSize(width: max(0, right - left), height: nil)
        let fitted = subviews[1].sizeThatFits(room)
        let place = Self.middle(width: bounds.width, from: left, to: right, ideal: fitted.width)
        subviews[1].place(at: CGPoint(x: bounds.minX + place.x, y: bounds.minY), proposal: room)
    }
}
