import CoreGraphics
import Observation
import SwiftUI

/// Which parts of the board the floating cards cover, for "zoom to fit" and for placing new things where they can
/// be seen (chromeFreeArea of src/ui/dom.ts). Each card reports its frame with `.reportsChrome(...)`; frames are
/// points from the board's top left.
@MainActor final class ChromeLayout {
    enum Kind: Sendable {
        /// Hugs the top or the bottom edge: menu, toolbar, Share, zoom.
        case bar
        /// The style panel (or the graph panel) at the left.
        case panel
        /// Covers nothing worth avoiding (the export bar, notices).
        case ignored
    }

    struct Piece: Equatable, Sendable {
        var kind: Kind
        var frame: Rect
    }

    /// The name of the coordinate space `reportsChrome` measures in: BoardScreen gives it to the whole board.
    nonisolated static let space = "quickwb.board"

    private(set) var pieces: [String: Piece] = [:]

    /// nil: the card is hidden.
    func report(_ id: String, _ kind: Kind, _ frame: Rect?) {
        pieces[id] = frame.map { Piece(kind: kind, frame: $0) }
    }

    /// Cards that are gone but still fade out, and report themselves until they have.
    private var leaving: Set<String> = []

    func setLeaving(_ id: String, _ gone: Bool) {
        if gone { leaving.insert(id) } else { leaving.remove(id) }
    }

    /// Screen points of the viewport not covered by the chrome.
    func freeArea(_ vw: Double, _ vh: Double) -> Rect { Self.chromeFreeArea(vw, vh, pieces.filter { !leaving.contains($0.key) }.map(\.value)) }

    /// Gap kept between framed content and floating chrome.
    nonisolated static let clearance = 8.0

    nonisolated static func chromeFreeArea(_ vw: Double, _ vh: Double, _ pieces: [Piece]) -> Rect {
        var top = 0.0, bottom = vh, left = 0.0
        for piece in pieces where piece.kind != .ignored {
            let r = piece.frame
            guard r.w > 0, r.h > 0 else { continue }
            if piece.kind == .panel {
                if r.y > vh / 2 { bottom = min(bottom, r.y - clearance) }
                else if r.x + r.w < vw / 2 { left = max(left, r.x + r.w + clearance) }
                continue
            }
            // Only bars hugging the top or bottom edge shrink the area vertically.
            if r.y + r.h < vh / 3 { top = max(top, r.y + r.h + clearance) }
            else if r.y > vh * 2 / 3 { bottom = min(bottom, r.y - clearance) }
        }
        let area = Rect(x: left, y: top, w: vw - left, h: bottom - top)
        // In tiny or odd windows fall back to the whole viewport rather than a sliver.
        return area.w >= vw / 3 && area.h >= vh / 3 ? area : Rect(x: 0, y: 0, w: vw, h: vh)
    }
}

extension BoardApp {
    /// Something was selected or put on the board that opens a panel (the style panel): comes back once that is laid out, so
    /// that `chrome.freeArea` counts it.
    func layoutChrome() async {
        for _ in 0..<2 {
            await withCheckedContinuation { k in DispatchQueue.main.async { k.resume() } }
            window.nsWindow?.contentView?.layoutSubtreeIfNeeded()
        }
    }
}

private struct ReportsChrome: ViewModifier {
    let id: String
    let kind: ChromeLayout.Kind
    let layout: ChromeLayout

    func body(content: Content) -> some View {
        content
            .onGeometryChange(for: CGRect.self) { $0.frame(in: .named(ChromeLayout.space)) } action: { layout.report(id, kind, Rect($0)) }
            .onDisappear { layout.report(id, kind, nil) }
    }
}

extension View {
    /// Tells `layout` (BoardApp.chrome) where this floating card is. Put it on the card itself, outside its background.
    func reportsChrome(_ id: String, _ kind: ChromeLayout.Kind = .bar, in layout: ChromeLayout) -> some View {
        modifier(ReportsChrome(id: id, kind: kind, layout: layout))
    }
}
