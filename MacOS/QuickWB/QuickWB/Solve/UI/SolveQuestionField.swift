import AppKit
import SwiftUI

/// The question field: one line high until the text needs more. Return sends, Shift- or Option-Return is a new line, Escape is the
/// caller's. While an input method is composing, all keys are its own.
struct SolveQuestionField: NSViewRepresentable {
    let text: String
    let placeholder: String
    /// Goes up when the field should take the keyboard.
    let focusRequests: Int
    /// The last request that a field answered, maybe one before this.
    let focusAnswered: Int
    let onFocusAnswered: () -> Void
    let onChange: (String) -> Void
    let onSend: () -> Void
    let onEscape: () -> Void
    let onFocus: (Bool) -> Void

    static let maxHeight: CGFloat = 122
    static let lineHeight: CGFloat = 20

    func makeCoordinator() -> Coordinator { Coordinator(focusAnswered) }

    func makeNSView(context: Context) -> NSScrollView {
        let view = QuestionTextView(usingTextLayoutManager: false)
        view.delegate = context.coordinator
        view.isRichText = false
        view.allowsUndo = true
        view.drawsBackground = false
        view.usesFontPanel = false
        view.isAutomaticQuoteSubstitutionEnabled = false
        view.isAutomaticDashSubstitutionEnabled = false
        view.isAutomaticTextReplacementEnabled = false
        view.textContainerInset = .zero
        view.textContainer?.lineFragmentPadding = 0
        view.textContainer?.widthTracksTextView = true
        view.isVerticallyResizable = true
        view.isHorizontallyResizable = false
        view.autoresizingMask = .width
        view.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: .greatestFiniteMagnitude)
        let style = NSMutableParagraphStyle()
        style.minimumLineHeight = Self.lineHeight
        style.maximumLineHeight = Self.lineHeight
        view.defaultParagraphStyle = style
        let attributes: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 13), .foregroundColor: Theme.nsColor(\.ink), .paragraphStyle: style, .baselineOffset: 2,
        ]
        view.typingAttributes = attributes
        view.font = .systemFont(ofSize: 13)
        view.textColor = Theme.nsColor(\.ink)
        view.insertionPointColor = Theme.nsColor(\.accent)
        view.setAccessibilityLabel(placeholder)
        view.setAccessibilityPlaceholderValue(placeholder)
        view.setAccessibilityIdentifier("solve-question")
        context.coordinator.attributes = attributes
        let scroll = NSScrollView()
        scroll.drawsBackground = false
        scroll.autohidesScrollers = true
        scroll.verticalScrollElasticity = .none
        scroll.documentView = view
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        guard let view = scroll.documentView as? QuestionTextView else { return }
        let coordinator = context.coordinator
        coordinator.field = self
        view.onFocus = onFocus
        if !view.hasMarkedText(), !SolveText.same(view.string, text) {
            view.textStorage?.setAttributedString(NSAttributedString(string: text, attributes: coordinator.attributes))
            view.typingAttributes = coordinator.attributes
        }
        if coordinator.focusRequests != focusRequests {
            coordinator.focusRequests = focusRequests
            view.takeFocus()
            onFocusAnswered()
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSScrollView, context: Context) -> CGSize? {
        guard let width = proposal.width, width.isFinite, width > 0 else { return nil }
        let used = NSAttributedString(string: text.isEmpty || text.hasSuffix("\n") ? text + " " : text, attributes: context.coordinator.attributes)
            .boundingRect(with: NSSize(width: width, height: .greatestFiniteMagnitude), options: [.usesLineFragmentOrigin])
        // Where scroll bars are always there (a mouse is connected), one would cover the end of a single line.
        let scrolls = used.height > Self.maxHeight
        if nsView.hasVerticalScroller != scrolls { nsView.hasVerticalScroller = scrolls }
        return CGSize(width: width, height: min(Self.maxHeight, max(Self.lineHeight, used.height.rounded(.up))))
    }

    @MainActor final class Coordinator: NSObject, NSTextViewDelegate {
        var field: SolveQuestionField?
        var focusRequests: Int
        var attributes: [NSAttributedString.Key: Any] = [:]

        /// A field that comes up with a request already made (a selection was there first) answers it.
        init(_ answered: Int) { focusRequests = answered }

        func textDidChange(_ notification: Notification) {
            guard let view = notification.object as? NSTextView, !view.hasMarkedText() else { return }
            field?.onChange(view.string)
        }

        func textView(_ view: NSTextView, doCommandBy command: Selector) -> Bool {
            switch command {
            case #selector(NSResponder.insertNewline(_:)):
                if NSApp.currentEvent?.modifierFlags.contains(.shift) ?? false { return insertBreak(view) }
                field?.onSend()
            case #selector(NSResponder.insertLineBreak(_:)), #selector(NSResponder.insertNewlineIgnoringFieldEditor(_:)):
                return insertBreak(view)
            case #selector(NSResponder.cancelOperation(_:)):
                field?.onEscape()
            case #selector(NSResponder.insertTab(_:)):
                view.window?.selectNextKeyView(nil)
            case #selector(NSResponder.insertBacktab(_:)):
                view.window?.selectPreviousKeyView(nil)
            default:
                return false
            }
            return true
        }

        private func insertBreak(_ view: NSTextView) -> Bool {
            view.insertText("\n", replacementRange: view.selectedRange())
            return true
        }
    }
}

private final class QuestionTextView: NSTextView {
    var onFocus: (Bool) -> Void = { _ in }
    private var wantsFocus = false

    func takeFocus() {
        guard let window else { return wantsFocus = true }
        window.makeFirstResponder(self)
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        guard wantsFocus, let window else { return }
        wantsFocus = false
        // The view tree is still being put together.
        DispatchQueue.main.async { [weak self] in if let self, self.window === window { window.makeFirstResponder(self) } }
    }

    override func becomeFirstResponder() -> Bool {
        let ok = super.becomeFirstResponder()
        if ok { DispatchQueue.main.async { [onFocus] in onFocus(true) } }
        return ok
    }

    override func resignFirstResponder() -> Bool {
        let ok = super.resignFirstResponder()
        if ok { DispatchQueue.main.async { [onFocus] in onFocus(false) } }
        return ok
    }
}
