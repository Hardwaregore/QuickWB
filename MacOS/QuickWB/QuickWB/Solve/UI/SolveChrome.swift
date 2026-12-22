import SwiftUI

/// Everything Solve floats over the board: its card under the toolbar, the progress of "Turn handwriting into LaTeX" and the thinking
/// panel at the right. Lay it over the whole board; only the cards take clicks.
struct SolveChrome: View {
    let solve: BoardSolve
    /// Points at the left edge that the style or graph panel takes (0 when there is none), measured from the window's edge.
    var leading: CGFloat = 0

    /// Below the toolbar.
    private static let top = CGFloat(WindowMetrics.barTop + WindowMetrics.barHeight + 8)
    private static let panelWidth: CGFloat = 340

    /// The name the card has in `BoardApp.chrome`.
    static let cardId = "solve"
    private static let space = "quickwb.solve"
    @State private var card = CGRect.zero
    @State private var width: CGFloat = 0
    @Environment(\.accessibilityReduceMotion) private var still

    /// Top of the thinking panel: under the card's row, or under the whole card where the two do not fit side by side.
    private var panelTop: CGFloat {
        let row = Self.top + CGFloat(WindowMetrics.barHeight) + 8
        return solve.bar.isShown && card.maxX > width - Theme.gap - Self.panelWidth ? max(row, card.maxY + 8) : row
    }

    var body: some View {
        let bar = solve.bar
        let exporting = solve.app.state.mode == .export
        let panelOpen = bar.panel.isOpen && !exporting
        ZStack(alignment: .topTrailing) {
            BesidePanels(leading: leading > 0 ? leading + 8 : Theme.gap, trailing: panelOpen ? Self.panelWidth + Theme.gap + 8 : Theme.gap, gap: Theme.gap) {
                VStack(spacing: 8) {
                    if bar.isShown {
                        SolveBarView(model: bar).reportsChrome(Self.cardId, .bar, in: solve.app.chrome)
                            .onGeometryChange(for: CGRect.self) { $0.frame(in: .named(Self.space)) } action: { card = $0 }
                            .transition(.card(still: still))
                    }
                    if let message = solve.handwriting.status, !exporting {
                        HandwritingStatusView(message: message) { solve.handwriting.cancel() }
                            .reportsChrome("handwriting", .bar, in: solve.app.chrome).transition(.card(still: still))
                    }
                }
            }
            .padding(.top, Self.top)
            if panelOpen {
                ThinkingPanelView(panel: bar.panel)
                    .frame(width: Self.panelWidth)
                    .reportsChrome("thinking", .ignored, in: solve.app.chrome)
                    // Above the zoom controls.
                    .padding(.top, panelTop)
                    .padding(.bottom, Theme.gap + CGFloat(WindowMetrics.barHeight) + 8)
                    .padding(.trailing, Theme.gap)
                    .frame(maxHeight: .infinity, alignment: .top)
                    .transition(.card(still: still))
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .coordinateSpace(.named(Self.space))
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .animation(.easeOut(duration: 0.14), value: bar.isShown)
        .animation(.easeOut(duration: 0.14), value: panelOpen)
        .animation(.easeOut(duration: 0.14), value: solve.handwriting.status == nil)
        .onChange(of: solve.handwriting.status, initial: true) { _, now in solve.announce(now) }
    }
}

extension AnyTransition {
    /// A card that opens in its place. With Reduce Motion it only fades.
    static func card(from scale: Double = 0.97, still: Bool) -> AnyTransition { still ? .opacity : .opacity.combined(with: .scale(scale: scale, anchor: .top)) }
}

/// The progress of "Turn handwriting into LaTeX": the same pill as a running solve.
struct HandwritingStatusView: View {
    let message: String
    let onCancel: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            SolveProgress(message: message)
            Kit.Button("Cancel", small: true) { onCancel() }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .font(.kitBody)
        .foregroundStyle(Theme.ink)
        .chromeCard(cornerRadius: 18)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Handwriting.handwritingLabel)
    }
}

/// Centres its content in the window, but keeps it between the panels at the sides when there is room for it there.
private struct BesidePanels: Layout {
    let leading: CGFloat
    let trailing: CGFloat
    let gap: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.replacingUnspecifiedDimensions().width
        return CGSize(width: width, height: place(width, subviews)?.size.height ?? 0)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard let at = place(bounds.width, subviews) else { return }
        subviews[0].place(at: CGPoint(x: bounds.minX + at.x, y: bounds.minY), anchor: .topLeading, proposal: ProposedViewSize(at.size))
    }

    private func place(_ width: CGFloat, _ subviews: Subviews) -> (x: CGFloat, size: CGSize)? {
        guard let content = subviews.first else { return nil }
        func size(_ room: CGFloat) -> CGSize { content.sizeThatFits(ProposedViewSize(width: max(0, room), height: nil)) }
        var left = leading, right = trailing
        var fit = size(width - 2 * gap)
        if fit.width > width - left - right { (left, right) = (min(leading, max(gap, width - gap - fit.width)), gap) }
        if fit.width > width - left - right { fit = size(width - left - right) }
        return (max(left, min((width - fit.width) / 2, width - right - fit.width)), fit)
    }
}
