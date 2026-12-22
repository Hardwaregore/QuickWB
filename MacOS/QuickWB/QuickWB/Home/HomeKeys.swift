import AppKit
import SwiftUI

/// The keyboard on the cards: one view that takes the focus for all of them, as a Finder window does. The arrow keys move,
/// Return opens (with Command in a new window), F2 renames, Delete deletes, Control-Return opens the menu. "/" goes to the
/// search from anywhere that is not a field or a dialog.
struct HomeKeys: NSViewRepresentable {
    let model: HomeModel
    @Binding var focused: Bool

    func makeNSView(context: Context) -> HomeKeyView { HomeKeyView(model) { focused = $0 } }
    func updateNSView(_ view: HomeKeyView, context: Context) { view.follow(model.cardFocus) }
    static func dismantleNSView(_ view: HomeKeyView, coordinator: ()) { view.stop() }
}

final class HomeKeyView: NSView {
    private let model: HomeModel
    private let focused: (Bool) -> Void
    private var asked: Int
    private var monitor: Any?

    init(_ model: HomeModel, _ focused: @escaping (Bool) -> Void) {
        self.model = model
        self.focused = focused
        asked = model.cardFocus
        super.init(frame: .zero)
        focusRingType = .none
        setAccessibilityElement(false)
    }
    @available(*, unavailable) required init?(coder: NSCoder) { fatalError("not from a nib") }

    override var acceptsFirstResponder: Bool { true }
    override var canBecomeKeyView: Bool { true }

    /// The page itself gives the keyboard to the cards.
    private var given = false
    private func take() {
        given = true
        window?.makeFirstResponder(self)
        given = false
    }

    override func becomeFirstResponder() -> Bool {
        let mouse = NSApp.currentEvent.map { [.leftMouseDown, .leftMouseUp, .rightMouseDown, .otherMouseDown].contains($0.type) } ?? false
        let tabbed = !given && !mouse
        // Not in the middle of SwiftUI's own update.
        DispatchQueue.main.async { [self] in
            let here = window?.firstResponder === self
            focused(here)
            // Reached with Tab: on the first card.
            if here, tabbed, model.current == nil { model.step(.home) }
        }
        return true
    }
    override func resignFirstResponder() -> Bool {
        DispatchQueue.main.async { [self] in focused(window?.firstResponder === self) }
        return true
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        guard let window else { return stop() }
        // The keys work at once, and the search field does not open with the cursor in it.
        DispatchQueue.main.async { [weak self, weak window] in
            guard let self, let window, self.window === window, window.attachedSheet == nil else { return }
            if !(window.firstResponder is NSText) || self.model.searchFocus == 0 { self.take() }
        }
        if monitor == nil {
            monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
                self?.slash(event) == true ? nil : event
            }
        }
    }

    func stop() {
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
    }

    func follow(_ count: Int) {
        guard count != asked else { return }
        asked = count
        DispatchQueue.main.async { [self] in take() }
    }

    /// True: taken.
    func slash(_ event: NSEvent) -> Bool {
        guard let window, event.window === window, event.characters == "/", event.modifierFlags.isDisjoint(with: [.command, .control, .option]),
              window.attachedSheet == nil, !model.window.hasModal, model.enabled, !(window.firstResponder is NSText) else { return false }
        model.focusSearch()
        return true
    }

    override func keyDown(with event: NSEvent) { if !handle(event) { super.keyDown(with: event) } }

    private func handle(_ event: NSEvent) -> Bool {
        let flags = event.modifierFlags.intersection([.command, .control, .option, .shift])
        let card = model.currentCard
        switch (event.keyCode, flags) {
        case (123, []): model.step(.left)
        case (124, []): model.step(.right)
        case (125, []): model.step(.down)
        case (126, []): model.step(.up)
        case (115, []): model.step(.home)
        case (119, []): model.step(.end)
        case (49, []): break
        case (36, []), (76, []):
            guard let card else { return false }
            model.act(.open, card.board)
        case (36, .command), (76, .command):
            guard let card else { return false }
            model.open(card.id, newWindow: true)
        case (36, .control), (110, _), (109, .shift):
            guard let card, let view = card.anchor.view else { return false }
            KitMenu.popUp(model.menu(card), under: view)
        case (120, []):
            guard let card else { return false }
            model.act(.rename, card.board)
        case (51, []), (117, []), (51, .command):
            guard let card else { return false }
            model.act(.delete, card.board)
        case (53, []):
            if model.current == nil, model.query.isEmpty { return false }
            if model.current != nil { model.leaveCards() } else { model.query = "" }
        default: return false
        }
        return true
    }
}
