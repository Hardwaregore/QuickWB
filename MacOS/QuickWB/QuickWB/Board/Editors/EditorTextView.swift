import AppKit

/// The input of the text editor: an NSTextView that draws nothing. It has the keyboard, input methods, the selection,
/// copy and paste, dictation and the menu; EditorInk draws the text as the board does and EditorBox shows the caret.
/// Its bounds are the block of text in REF units, whatever the zoom.
final class EditorTextView: NSTextView, NSTextViewDelegate {
    enum Command {
        /// Escape, Cmd+Return.
        case finish
        case tab(backwards: Bool)
        /// The keyboard went elsewhere.
        case blur
    }

    /// The text changed, by typing, input methods, undo ...
    var onInput: () -> Void = {}
    var onSelection: () -> Void = {}
    var onCommand: (Command) -> Void = { _ in }
    /// Wheel and pinch belong to the board.
    weak var board: NSView?

    /// Undo of what is typed here, apart from the board's.
    let history = UndoManager()
    private(set) var lines = EditorLayout("", .sans, wrap: nil)
    private var stale = true
    private var family = FontFamily.sans
    private var wrap: Double?
    private var align = TextAlign.left
    /// Width of the area the lines are aligned in; nil: the widest line, but at least `minWidth`.
    private var minWidth = 0.0
    // The text system does not keep these for a view made from a container.
    private var parts: (NSTextStorage, EditorLayoutManager, EditorTypesetter)?
    /// Where the caret goes at the end of a broken word.
    private(set) var upstream = false

    static func make(_ text: String) -> EditorTextView {
        let storage = NSTextStorage()
        let manager = EditorLayoutManager()
        let typesetter = EditorTypesetter()
        manager.typesetter = typesetter
        storage.addLayoutManager(manager)
        let container = NSTextContainer(size: NSSize(width: 1e9, height: 1e9))
        container.lineFragmentPadding = 0
        manager.addTextContainer(container)
        let view = EditorTextView(frame: .zero, textContainer: container)
        view.parts = (storage, manager, typesetter)
        manager.changed = { [weak view] in view?.stale = true }
        typesetter.layout = { [weak view] in view?.current() ?? EditorLayout("", .sans, wrap: nil) }
        view.setUp()
        view.setText(text)
        return view
    }

    private func setUp() {
        isRichText = false
        importsGraphics = false
        allowsUndo = true
        usesFontPanel = false
        usesRuler = false
        usesFindBar = false
        drawsBackground = false
        focusRingType = .none
        textContainerInset = .zero
        minSize = .zero
        maxSize = NSSize(width: 1e9, height: 1e9)
        isVerticallyResizable = false
        isHorizontallyResizable = false
        autoresizingMask = []
        // Nothing is corrected, suggested or underlined, as on the web.
        isContinuousSpellCheckingEnabled = false
        isGrammarCheckingEnabled = false
        isAutomaticSpellingCorrectionEnabled = false
        isAutomaticQuoteSubstitutionEnabled = false
        isAutomaticDashSubstitutionEnabled = false
        isAutomaticTextReplacementEnabled = false
        isAutomaticLinkDetectionEnabled = false
        isAutomaticDataDetectionEnabled = false
        isAutomaticTextCompletionEnabled = false
        smartInsertDeleteEnabled = false
        inlinePredictionType = .no
        writingToolsBehavior = .none
        baseWritingDirection = .leftToRight
        delegate = self
        setAccessibilityLabel("Edit text")
        setAccessibilityIdentifier("text-editor")
    }

    // MARK: Text

    var text: String { textStorage?.string ?? "" }

    func setText(_ text: String) {
        textStorage?.setAttributedString(NSAttributedString(string: Self.plain(text), attributes: typing))
        typingAttributes = typing
        history.removeAllActions()
        setSelectedRange(NSRange(location: textStorage?.length ?? 0, length: 0))
    }

    /// Line breaks as a text field of the web has them, and nothing a board can not show.
    static func plain(_ text: String) -> String {
        var out = String.UnicodeScalarView()
        var afterReturn = false
        for c in text.unicodeScalars {
            switch c {
            case "\r", "\u{2028}", "\u{2029}", "\u{0C}": out.append("\n")
            case "\n": if !afterReturn { out.append(c) }
            // What stands for an attachment.
            case "\u{FFFC}": break
            default: out.append(c)
            }
            afterReturn = c == "\r"
        }
        return String(out)
    }

    private var typing: [NSAttributedString.Key: Any] { [.font: TextMetrics.font(family) as NSFont] }

    /// Font, wrap width and alignment. `width` (REF units): of the area the lines are aligned in, at least the widest.
    func configure(_ family: FontFamily, wrap: Double?, align: TextAlign, width: Double) {
        if family != self.family {
            self.family = family
            typingAttributes = typing
            stale = true
            if let storage = textStorage, storage.length > 0, !hasMarkedText() {
                storage.setAttributes(typing, range: NSRange(location: 0, length: storage.length))
            }
        }
        guard wrap != self.wrap || align != self.align || width != minWidth || stale else { return }
        self.wrap = wrap
        self.align = align
        minWidth = width
        stale = true
        refreshLayout()
    }

    /// The layout of the text as it is now.
    func current() -> EditorLayout {
        if stale {
            stale = false
            var next = EditorLayout(text, family, wrap: wrap, reusing: lines)
            next.align(align, in: wrap == nil ? max(minWidth, next.widest) : minWidth)
            lines = next
        }
        return lines
    }

    private func refreshLayout() {
        guard let lm = layoutManager, let length = textStorage?.length else { return }
        lm.invalidateLayout(forCharacterRange: NSRange(location: 0, length: length), actualCharacterRange: nil)
    }

    // MARK: Drawing: none

    override var wantsUpdateLayer: Bool { true }
    override func updateLayer() {}
    override func draw(_ dirtyRect: NSRect) {}
    override func drawBackground(in rect: NSRect) {}
    override var shouldDrawInsertionPoint: Bool { false }
    override func drawInsertionPoint(in rect: NSRect, color: NSColor, turnedOn flag: Bool) {}
    override var isOpaque: Bool { false }
    /// The text begins at 0, also where the room for the caret lies on its left (EditorBox).
    override var textContainerOrigin: NSPoint { .zero }

    // The frame is the block of text (EditorBox), not what a text view would make of it.
    override func sizeToFit() {}

    // MARK: Changes

    func undoManager(for view: NSTextView) -> UndoManager? { history }
    override var undoManager: UndoManager? { history }

    override func didChangeText() {
        super.didChangeText()
        onInput()
    }

    override func setMarkedText(_ string: Any, selectedRange: NSRange, replacementRange: NSRange) {
        super.setMarkedText(string, selectedRange: selectedRange, replacementRange: replacementRange)
        onInput()
    }

    override func setSelectedRanges(_ ranges: [NSValue], affinity: NSSelectionAffinity, stillSelecting: Bool) {
        super.setSelectedRanges(ranges, affinity: affinity, stillSelecting: stillSelecting)
        upstream = affinity == .upstream
        onSelection()
    }

    /// For what the system puts at the caret (dictation, the accent menu).
    override func firstRect(forCharacterRange range: NSRange, actualRange: NSRangePointer?) -> NSRect {
        guard range.length == 0, range.location <= text.utf16.count, let window else { return super.firstRect(forCharacterRange: range, actualRange: actualRange) }
        actualRange?.pointee = range
        let p = current().caret(range.location, upstream: upstream && range.location == selectedRange().location)
        return window.convertToScreen(convert(NSRect(x: p.x, y: p.y, width: 0, height: EditorLayout.lineHeight), to: nil))
    }

    func textView(_ view: NSTextView, shouldChangeTextIn range: NSRange, replacementString: String?) -> Bool {
        guard let replacementString, !hasMarkedText() else { return true }
        let plain = Self.plain(replacementString)
        if plain.utf16.elementsEqual(replacementString.utf16) { return true }
        // Dropped or pasted, or typed by a service: the same text with the board's own line breaks.
        insertText(plain, replacementRange: range)
        return false
    }

    // The board's text is plain.
    override var readablePasteboardTypes: [NSPasteboard.PasteboardType] { [.string] }
    override var acceptableDragTypes: [NSPasteboard.PasteboardType] { [.string] }
    // (AppKit's own pasteAsPlainText does nothing in a view that reads only .string; its paste takes that as it is.)
    override func pasteAsPlainText(_ sender: Any?) { paste(sender) }
    override func pasteAsRichText(_ sender: Any?) { paste(sender) }
    override func changeFont(_ sender: Any?) {}
    override func changeColor(_ sender: Any?) {}
    override func changeAttributes(_ sender: Any?) {}

    // MARK: Keys

    override func keyDown(with event: NSEvent) {
        if event.keyCode == 36 || event.keyCode == 76, event.modifierFlags.contains(.control), !hasMarkedText() { return onCommand(.finish) }
        super.keyDown(with: event)
    }

    /// Shortcuts of a text field come first here; the board's own must not change the element behind the editor's back.
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        guard window?.firstResponder === self, event.type == .keyDown else { return super.performKeyEquivalent(with: event) }
        let flags = event.modifierFlags.intersection([.command, .shift, .option, .control])
        guard flags.contains(.command) else { return super.performKeyEquivalent(with: event) }
        if event.keyCode == 36 || event.keyCode == 76 {
            if !hasMarkedText() { onCommand(.finish) }
            return true
        }
        if flags.isDisjoint(with: [.option, .control]) {
            let shift = flags.contains(.shift)
            switch (event.charactersIgnoringModifiers ?? "").lowercased() {
            case "z": return run { shift ? redoTyping() : undoTyping() }
            case "y" where !shift: return run { redoTyping() }
            case "x" where !shift: return run { cut(nil) }
            case "c" where !shift: return run { copy(nil) }
            case "v": return run { paste(nil) }
            case "a" where !shift: return run { selectAll(nil) }
            default: break
            }
        }
        if let command = EditorKeys.command(event), EditorKeys.changesBoard(command) { return true }
        return super.performKeyEquivalent(with: event)
    }

    private func run(_ body: () -> Void) -> Bool {
        body()
        return true
    }

    func undoTyping() {
        if hasMarkedText() { return }
        breakUndoCoalescing()
        if history.canUndo { history.undo() }
    }
    func redoTyping() { if !hasMarkedText(), history.canRedo { history.redo() } }

    // The Edit menu.
    @objc func undo(_ sender: Any?) { undoTyping() }
    @objc func redo(_ sender: Any?) { redoTyping() }

    override func validateUserInterfaceItem(_ item: any NSValidatedUserInterfaceItem) -> Bool {
        switch item.action {
        case #selector(undo(_:)): return history.canUndo
        case #selector(redo(_:)): return history.canRedo
        default: return super.validateUserInterfaceItem(item)
        }
    }

    override func doCommand(by selector: Selector) {
        switch selector {
        case #selector(cancelOperation(_:)), #selector(complete(_:)): onCommand(.finish)
        case #selector(insertTab(_:)): onCommand(.tab(backwards: false))
        case #selector(insertBacktab(_:)): onCommand(.tab(backwards: true))
        case #selector(insertLineBreak(_:)), #selector(insertParagraphSeparator(_:)), #selector(insertNewlineIgnoringFieldEditor(_:)):
            insertNewline(nil)
        case #selector(insertContainerBreak(_:)): break
        default: super.doCommand(by: selector)
        }
    }

    override func resignFirstResponder() -> Bool {
        let done = super.resignFirstResponder()
        if done { onCommand(.blur) }
        return done
    }

    override func becomeFirstResponder() -> Bool {
        let done = super.becomeFirstResponder()
        if done { onSelection() }
        return done
    }

    // MARK: Pointer

    override func scrollWheel(with event: NSEvent) { if let board { board.scrollWheel(with: event) } else { super.scrollWheel(with: event) } }
    override func magnify(with event: NSEvent) { if let board { board.magnify(with: event) } else { super.magnify(with: event) } }
    override func smartMagnify(with event: NSEvent) { if let board { board.smartMagnify(with: event) } else { super.smartMagnify(with: event) } }

    /// Only what makes sense for plain text on a board: no fonts, spelling, substitutions or layout.
    override func menu(for event: NSEvent) -> NSMenu? {
        let menu = NSMenu()
        for (title, action) in [("Cut", #selector(cut(_:))), ("Copy", #selector(copy(_:))), ("Paste", #selector(paste(_:)))] {
            menu.addItem(withTitle: title, action: action, keyEquivalent: "").target = self
        }
        menu.addItem(.separator())
        menu.addItem(withTitle: "Select All", action: #selector(selectAll(_:)), keyEquivalent: "").target = self
        return menu
    }
}

/// Which keys of the board must not work while something is typed.
@MainActor enum EditorKeys {
    static func command(_ event: NSEvent) -> CommandId? { Keymap.matchCommand(KeyLike(event), Keymap.currentBindings()) }

    /// Commands that look at the board or at files only go on to the menu.
    static func changesBoard(_ command: CommandId) -> Bool {
        switch command {
        case .zoomIn, .zoomOut, .zoomReset, .zoomToFit, .home, .openBoard, .saveBoard, .export, .help: return false
        default: return true
        }
    }
}
