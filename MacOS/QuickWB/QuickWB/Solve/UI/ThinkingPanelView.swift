import AppKit
import SwiftUI

/// The side panel with the solver's thinking summary (src/ui/thinkingpanel.ts). It is not a dialog: the board stays usable.
struct ThinkingPanelView: View {
    let panel: ThinkingPanelModel

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Text("Thinking").font(.system(size: 13, weight: .semibold)).accessibilityAddTraits(.isHeader)
                Spacer(minLength: 8)
                Kit.Button("Add to board", small: true, disabled: !panel.canAdd) { panel.addToBoard() }
                Kit.IconButton("Close thinking", icon: .close, size: 11) { panel.close() }
            }
            .padding(.trailing, 4)
            let text = panel.text
            if text.isEmpty {
                Text(panel.status == .live ? ThinkingPanelModel.waiting : ThinkingPanelModel.empty)
                    .font(.kitSmall).foregroundStyle(Theme.ink2).padding(.trailing, 6).padding(.bottom, 2)
            } else {
                ThinkingText(text: text, live: panel.status == .live, onHold: panel.hold, onEscape: panel.close)
            }
        }
        .padding(.leading, 14)
        .padding(.trailing, 6)
        .padding(.top, 8)
        .padding(.bottom, 10)
        .font(.kitBody)
        .foregroundStyle(Theme.ink)
        .panelCard()
        .simultaneousGesture(SwiftUI.TapGesture().onEnded { panel.hold() })
        .onExitCommand { panel.close() }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Solver thinking")
    }
}

/// The text itself: selectable, as high as its content up to what there is room for, and following the stream while the reader is
/// at the end of it. A text view of AppKit, because the summary grows a few words at a time to some tens of thousands of characters.
private struct ThinkingText: NSViewRepresentable {
    let text: String
    let live: Bool
    let onHold: () -> Void
    let onEscape: () -> Void

    @MainActor final class Coordinator {
        /// UTF-16 length of what is shown.
        var shown = ""
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    private static let attributes: [NSAttributedString.Key: Any] = {
        let style = NSMutableParagraphStyle()
        style.lineSpacing = 3
        return [.font: NSFont.systemFont(ofSize: 13), .foregroundColor: Theme.nsColor(\.ink2), .paragraphStyle: style]
    }()

    func makeNSView(context: Context) -> ThinkingScrollView {
        let view = ThinkingTextView(usingTextLayoutManager: false)
        view.isEditable = false
        view.isSelectable = true
        view.isRichText = false
        view.drawsBackground = false
        view.textContainerInset = .zero
        view.textContainer?.lineFragmentPadding = 0
        view.textContainer?.widthTracksTextView = true
        view.isVerticallyResizable = true
        view.isHorizontallyResizable = false
        view.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: .greatestFiniteMagnitude)
        view.setAccessibilityLabel("Thinking summary")
        let scroll = ThinkingScrollView()
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.documentView = view
        return scroll
    }

    func updateNSView(_ scroll: ThinkingScrollView, context: Context) {
        guard let view = scroll.documentView as? ThinkingTextView, let storage = view.textStorage else { return }
        view.onEscape = onEscape
        view.onHold = onHold
        scroll.onHold = onHold
        let coordinator = context.coordinator
        if SolveText.same(coordinator.shown, text) { return }
        let first = coordinator.shown.isEmpty
        let follow = live && (first || scroll.isAtEnd)
        if !first, text.utf8.starts(with: coordinator.shown.utf8) {
            storage.append(NSAttributedString(string: String(decoding: text.utf8.dropFirst(coordinator.shown.utf8.count), as: UTF8.self), attributes: Self.attributes))
        } else {
            storage.setAttributedString(NSAttributedString(string: text, attributes: Self.attributes))
        }
        coordinator.shown = text
        // The height is only known once SwiftUI has laid the panel out. A finished summary is read from its start.
        if follow { DispatchQueue.main.async { [weak scroll] in scroll?.scrollToEnd() } }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView: ThinkingScrollView, context: Context) -> CGSize? {
        guard let width = proposal.width, width.isFinite, width > 0 else { return nil }
        let height = nsView.contentHeight(width)
        return CGSize(width: width, height: min(height, proposal.height ?? height))
    }
}

private final class ThinkingScrollView: NSScrollView {
    var onHold: () -> Void = {}

    var isAtEnd: Bool {
        guard let doc = documentView else { return true }
        return doc.frame.maxY - contentView.bounds.maxY < 24
    }

    func scrollToEnd() {
        guard let doc = documentView else { return }
        layoutSubtreeIfNeeded()
        doc.scroll(NSPoint(x: 0, y: max(0, doc.bounds.height - contentView.bounds.height)))
    }

    /// The height the text needs in a panel `width` wide. The scroller's room is always left free, so that the lines do not
    /// break anew when it comes up.
    func contentHeight(_ width: CGFloat) -> CGFloat {
        guard let view = documentView as? NSTextView, let container = view.textContainer, let layout = view.layoutManager else { return 0 }
        let width = max(1, width - (NSScroller.preferredScrollerStyle == .legacy ? NSScroller.scrollerWidth(for: .regular, scrollerStyle: .legacy) : 0))
        if abs(view.frame.width - width) > 0.5 { view.setFrameSize(NSSize(width: width, height: view.frame.height)) }
        // Sized before it was in a flipped view, it is left above the start.
        if view.frame.origin != .zero { view.setFrameOrigin(.zero) }
        layout.ensureLayout(for: container)
        return layout.usedRect(for: container).height.rounded(.up)
    }

    override func scrollWheel(with event: NSEvent) {
        onHold()
        super.scrollWheel(with: event)
    }
}

private final class ThinkingTextView: NSTextView {
    var onHold: () -> Void = {}
    var onEscape: () -> Void = {}

    override func becomeFirstResponder() -> Bool {
        onHold()
        return super.becomeFirstResponder()
    }

    override func mouseDown(with event: NSEvent) {
        onHold()
        super.mouseDown(with: event)
    }

    override func cancelOperation(_ sender: Any?) { onEscape() }
}
