import AppKit

/// What the canvas remembers between events.
struct BoardInputState {
    /// The pen presses (tip down, or a button that pans is held).
    var penDown = false
    var penDevice = 0
    /// Its override when the press began: a button let go in the middle of a stroke changes nothing any more.
    var penOverride: PenOverride?
    /// When the tip last left the tablet.
    var penLifted = -Double.infinity
    /// The mouse or middle button that went down here is still down.
    var mouseDown = false
    var middleDown = false
    /// Whom this press really belongs to (`underRepeat`).
    weak var passed: NSView?
    /// The pointer is over the board itself, not over a card.
    var inside = false
    var stops: [() -> Void] = []
    var observers: [NSObjectProtocol] = []
    var focus: NSKeyValueObservation?
    /// When the board came into its window.
    var opened = -Double.infinity
    /// Coalescing is off for all of the app while something is drawn.
    var fine = false
}

/// NSEvents -> ToolController. A pen is told from a mouse by its tablet data alone.
extension BoardCanvas {
    /// After the tip lifts, a hand on the trackpad is still settling.
    private static let palmTime = 0.25

    func startInput() {
        PenInput.shared.start()
        // The pen left its tablet in the middle of a stroke: that was the end of it.
        input.stops.append(PenInput.shared.onLeave { [weak self] device in
            guard let self, self.input.penDown, device == self.input.penDevice || device == 0 else { return }
            self.endPen()
            self.tools?.pointerLost()
            self.updateFineEvents()
        })
    }

    func stopInput() {
        for s in input.stops { s() }
        for o in input.observers { NotificationCenter.default.removeObserver(o) }
        input.penDown = false
        input.mouseDown = false
        input.middleDown = false
        updateFineEvents()
        input = BoardInputState()
    }

    func windowChanged() {
        for o in input.observers { NotificationCenter.default.removeObserver(o) }
        input.observers = []
        input.focus = nil
        guard let window else { return lost() }
        window.acceptsMouseMovedEvents = true
        input.observers.append(NotificationCenter.default.addObserver(forName: NSWindow.didResignKeyNotification, object: window, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.tools?.space(false) }
        })
        // While the display sleeps or the Mac is locked the system keeps every picture it was given, and the scene may have
        // none left to paint on: go on when the window shows again.
        input.observers.append(NotificationCenter.default.addObserver(forName: NSWindow.didChangeOcclusionStateNotification, object: window, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.catchUp() }
        })
        // The keys fall back to the board when what had them is gone (a field that closed, a control that vanished). At the
        // start they are the board's: SwiftUI gives them to its own view more than once while it changes the screen. Later on
        // that view has them for a button reached with Tab.
        input.opened = Self.now()
        input.focus = window.observe(\.firstResponder, options: [.initial]) { [weak self] _, _ in
            MainActor.assumeIsolated { self?.takeFocusSoon() }
        }
    }

    private var isFocusFree: Bool {
        guard let window else { return false }
        let first = window.firstResponder
        return first === window || first === window.contentView && Self.now() - input.opened < 1
    }

    private func takeFocusSoon() {
        guard isFocusFree else { return }
        DispatchQueue.main.async { [weak self] in
            MainActor.assumeIsolated {
                guard let self, let window = self.window, self.isFocusFree, self.store.editingId == nil else { return }
                window.makeFirstResponder(self)
            }
        }
    }

    private func lost() {
        if input.penDown || input.mouseDown || input.middleDown { tools?.pointerLost() }
        endPen()
        input.mouseDown = false
        input.middleDown = false
        updateFineEvents()
    }

    private func endPen() {
        if input.penDown { input.penLifted = Self.now() }
        input.penDown = false
        input.penOverride = nil
    }

    /// Every report of the pointer while something is drawn; one per frame is enough otherwise.
    private func updateFineEvents() {
        let fine = input.penDown || input.mouseDown
        if fine == input.fine { return }
        input.fine = fine
        NSEvent.isMouseCoalescingEnabled = !fine
    }

    // MARK: Positions

    /// Where an event is, in canvas points. Pen positions keep their fractions.
    func screenPoint(_ event: NSEvent) -> Point {
        guard let window else { return Point(event.locationInWindow) }
        if PenInput.shared.isPen(event) {
            return Point(convert(window.convertPoint(fromScreen: PenInput.shared.location(event)), from: nil))
        }
        let at = event.window === window ? event.locationInWindow : window.convertPoint(fromScreen: event.window?.convertPoint(toScreen: event.locationInWindow) ?? event.locationInWindow)
        return Point(convert(at, from: nil))
    }

    private func pointer(_ event: NSEvent, _ source: PointerInput.Source, _ override: PenOverride? = nil) -> PointerInput {
        let pen = PenInput.shared.isPen(event) ? PenInput.shared.reading(event) : nil
        let flags = event.modifierFlags
        return PointerInput(
            source: source, points: [PointerPoint(screen: screenPoint(event), time: event.timestamp, pen: pen)], shift: flags.contains(.shift),
            alt: flags.contains(.option), override: override)
    }

    /// The board is what lies under the pointer (cards float over it).
    private func isOnBoard(_ event: NSEvent) -> Bool {
        guard let window, event.window === window, let content = window.contentView else { return bounds.contains(screenPoint(event).cg) }
        let at = content.superview.map { $0.convert(event.locationInWindow, from: nil) } ?? event.locationInWindow
        return content.hitTest(at) === self
    }

    // MARK: Pen

    /// True when the event was the pen's business and is done with.
    private func pen(_ event: NSEvent) -> Bool {
        guard PenInput.shared.isPen(event) else { return false }
        let override = PenInput.shared.override(event, PenSettings.shared.values)
        // A click the tablet's own settings made of a button: the menu, or the middle button.
        switch event.type {
        case .rightMouseDown, .rightMouseUp, .rightMouseDragged, .otherMouseDown, .otherMouseUp, .otherMouseDragged:
            if override == nil, !input.penDown { return false }
        // Control and a click is a right click, whatever clicks.
        case .leftMouseDown:
            if override == nil, !input.penDown, event.modifierFlags.contains(.control) { return false }
        default: break
        }
        let presses = PenInput.isDown(event) || override == .pan
        let action = input.penDown ? input.penOverride : override
        let e = pointer(event, .pen, action)
        if presses, !input.penDown {
            // Hovering events reach the canvas only over the board; a click always does.
            input.penDown = true
            input.penDevice = event.deviceID
            input.penOverride = override
            updateFineEvents()
            press { tools?.pointerDown(e) }
        } else if presses || (input.penDown && event.type == .tabletPoint) {
            tools?.pointerMove(e, pressed: true)
        } else if input.penDown {
            endPen()
            updateFineEvents()
            tools?.pointerUp(e)
        } else {
            tools?.pointerMove(e)
        }
        return true
    }

    /// Mouse and trackpad while the pen draws, and a moment longer: a palm.
    private var isPalm: Bool { input.penDown || Self.now() - input.penLifted < Self.palmTime }

    private func press(_ body: () -> Void) {
        // The keys go to the board now. (An open text editor closes itself.)
        if store.editingId == nil { window?.makeFirstResponder(self) }
        body()
        if store.editingId == nil, window?.firstResponder !== self { window?.makeFirstResponder(self) }
    }

    // MARK: Mouse

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
        // A pen draws at once, wherever it comes down; a mouse brings the window to the front first.
        event.map { PenInput.shared.isPen($0) } ?? false
    }

    override func shouldDelayWindowOrdering(for event: NSEvent) -> Bool { false }

    /// AppKit gives the second press of a double click, and the third, to the view that had the first one. That one may have
    /// opened a text here, or a graph: now its view is under the pointer, and the press would only close it again.
    private func underRepeat(_ event: NSEvent) -> NSView? {
        guard event.clickCount > 1, let content = window?.contentView, let frame = content.superview else { return nil }
        let hit = content.hitTest(frame.convert(event.locationInWindow, from: nil))
        return hit === self ? nil : hit
    }

    override func mouseDown(with event: NSEvent) {
        input.passed = underRepeat(event)
        if let view = input.passed { return view.mouseDown(with: event) }
        if pen(event) || (isPalm && !PenInput.shared.isPen(event)) { return }
        if event.modifierFlags.contains(.control), !input.middleDown { return openContextMenu(event) }
        input.mouseDown = true
        updateFineEvents()
        let e = pointer(event, .mouse)
        press { tools?.pointerDown(e) }
    }

    override func mouseDragged(with event: NSEvent) {
        if let view = input.passed { return view.mouseDragged(with: event) }
        if pen(event) { return }
        if input.mouseDown { tools?.pointerMove(pointer(event, .mouse), pressed: true) }
    }

    override func mouseUp(with event: NSEvent) {
        if let view = input.passed {
            input.passed = nil
            return view.mouseUp(with: event)
        }
        if pen(event) { return }
        guard input.mouseDown else { return }
        input.mouseDown = false
        updateFineEvents()
        tools?.pointerUp(pointer(event, .mouse))
        hovers(event)
    }

    override func rightMouseDown(with event: NSEvent) {
        if pen(event) || (isPalm && !PenInput.shared.isPen(event)) { return }
        openContextMenu(event)
    }

    override func rightMouseDragged(with event: NSEvent) { _ = pen(event) }
    override func rightMouseUp(with event: NSEvent) { _ = pen(event) }

    /// Tablet drivers do not always say which button a pen's click stands for.
    private func isMiddle(_ event: NSEvent) -> Bool {
        event.buttonNumber == 2 || (event.buttonNumber == 0 && PenInput.shared.isPen(event))
    }

    override func otherMouseDown(with event: NSEvent) {
        if pen(event) { return }
        guard isMiddle(event), !isPalm || PenInput.shared.isPen(event) else { return }
        input.middleDown = true
        let e = pointer(event, .middle)
        press { tools?.pointerDown(e) }
    }

    override func otherMouseDragged(with event: NSEvent) {
        if pen(event) { return }
        if input.middleDown { tools?.pointerMove(pointer(event, .middle), pressed: true) }
    }

    override func otherMouseUp(with event: NSEvent) {
        if pen(event) { return }
        guard input.middleDown, isMiddle(event) else { return }
        input.middleDown = false
        tools?.pointerUp(pointer(event, .middle))
    }

    private func openContextMenu(_ event: NSEvent) {
        if store.editingId != nil { store.setEditing(nil) }
        window?.makeFirstResponder(self)
        let at = screenPoint(event)
        if let contextMenu {
            if let menu = contextMenu(at, event) { NSMenu.popUpContextMenu(menu, with: event, for: self) }
        } else if let app {
            ContextMenu.open(app, at: at, in: self)
        }
        // The releases went to the menu.
        lost()
    }

    override func menu(for event: NSEvent) -> NSMenu? { nil }

    // MARK: Tablet

    override func tabletPoint(with event: NSEvent) {
        // Pressure, tilt or a button changed and the position did not. (What the tip begins, its click begins.)
        if input.penDown || (input.inside && !PenInput.isDown(event)) { _ = pen(event) }
    }

    override func tabletProximity(with event: NSEvent) {}
    override func pressureChange(with event: NSEvent) {}

    // MARK: Hover

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        for a in trackingAreas { removeTrackingArea(a) }
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseMoved, .mouseEnteredAndExited, .cursorUpdate, .activeInKeyWindow, .inVisibleRect], owner: self))
    }

    override func mouseMoved(with event: NSEvent) { hovers(event) }
    override func mouseEntered(with event: NSEvent) { hovers(event) }

    override func mouseExited(with event: NSEvent) {
        input.inside = false
        tools?.pointerLeft()
    }

    private func hovers(_ event: NSEvent) {
        // (A pen held close with a button that pans is a press already.)
        if input.penDown {
            if PenInput.shared.isPen(event) { _ = pen(event) }
            return
        }
        guard isOnBoard(event) else {
            if input.inside {
                input.inside = false
                tools?.pointerLeft()
            }
            return
        }
        input.inside = true
        if !pen(event), !isPalm { tools?.pointerMove(pointer(event, .mouse)) }
        // Every time: SwiftUI puts the arrow back whenever it likes, after a click in the toolbar for one.
        showCursor()
    }

    override func cursorUpdate(with event: NSEvent) {
        if isOnBoard(event) { tools?.cursor.nsCursor.set() } else { super.cursorUpdate(with: event) }
    }

    func showCursor() {
        if input.inside || input.penDown || input.mouseDown || input.middleDown { tools?.cursor.nsCursor.set() }
    }

    /// Another tool was chosen, and the pointer may rest: over the board, or where a card with tools just closed. The
    /// toolbar draws itself anew now, and leaves the arrow behind.
    func showCursorSoon() {
        for delay in [0, 0.1, 0.3] {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                MainActor.assumeIsolated {
                    guard let self, self.isPointerOnBoard else { return }
                    self.tools?.cursor.nsCursor.set()
                }
            }
        }
    }

    /// Asks the window server, not the last event.
    private var isPointerOnBoard: Bool {
        guard NSApp.isActive, let window, window.isKeyWindow, let content = window.contentView else { return false }
        guard NSWindow.windowNumber(at: NSEvent.mouseLocation, belowWindowWithWindowNumber: 0) == window.windowNumber else { return false }
        let at = window.mouseLocationOutsideOfEventStream
        return content.hitTest(content.superview?.convert(at, from: nil) ?? at) === self
    }

    // MARK: Scroll and pinch

    /// Points of one line of a wheel that clicks (what browsers make of it).
    private static let linePx = 40.0

    override func scrollWheel(with event: NSEvent) { forwardScroll(event) }
    override func magnify(with event: NSEvent) { forwardScroll(event) }
    override func smartMagnify(with event: NSEvent) { forwardScroll(event) }

    /// Scroll and magnify events, also those of views that lie over the board.
    func forwardScroll(_ event: NSEvent) {
        if input.penDown { return }
        let at = screenPoint(event)
        switch event.type {
        case .scrollWheel: tools?.scroll(Self.wheelInput(event, at))
        case .magnify: tools?.magnify(by: Double(event.magnification), at: at)
        case .smartMagnify: tools?.smartMagnify(at: at)
        default: break
        }
    }

    static func wheelInput(_ event: NSEvent, _ at: Point) -> WheelInput {
        let fingers = !event.phase.isEmpty || !event.momentumPhase.isEmpty
        let precise = event.hasPreciseScrollingDeltas
        let k = precise ? 1 : linePx
        let flags = event.modifierFlags
        return WheelInput(
            dx: -Double(event.scrollingDeltaX) * k, dy: -Double(event.scrollingDeltaY) * k, device: fingers ? .trackpad : .mouse, notched: !precise,
            time: event.timestamp, x: at.x, y: at.y, shift: flags.contains(.shift), zoomKey: flags.contains(.command) || flags.contains(.control),
            momentum: !event.momentumPhase.isEmpty)
    }

    // MARK: Drops

    override func draggingEntered(_ sender: any NSDraggingInfo) -> NSDragOperation { draggingUpdated(sender) }

    override func draggingUpdated(_ sender: any NSDraggingInfo) -> NSDragOperation {
        dropTarget?.dropUpdated(sender, at: Point(convert(sender.draggingLocation, from: nil))) ?? []
    }

    override func draggingExited(_ sender: (any NSDraggingInfo)?) { dropTarget?.dropEnded() }

    override func performDragOperation(_ sender: any NSDraggingInfo) -> Bool {
        defer { dropTarget?.dropEnded() }
        return dropTarget?.performDrop(sender, at: Point(convert(sender.draggingLocation, from: nil))) ?? false
    }
}
