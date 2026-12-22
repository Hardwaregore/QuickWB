import AppKit
import SwiftUI

/// The row of people on a shared board (src/collab/peersbar.ts): overlapping pictures of everyone else in the room, ringed
/// in the colour of their pointer, "+N" past the limit; nothing while nobody else is there. A click lists everyone with
/// what they may do, and takes the camera to a person's pointer or to what they have selected.
struct PeersBarView: View {
    let room: LiveRoom
    /// A person's picture (Api.avatarUrl).
    var avatarUrl: (LivePeer) -> URL? = { _ in nil }
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var anchor = ViewAnchor()
    @State private var hovered = false
    @State private var open = false

    var body: some View {
        if !room.people.isEmpty {
            let (shown, more) = People.stackOf(room.people)
            Button {
                guard let view = anchor.view else { return }
                // After the button has let go of the mouse.
                DispatchQueue.main.async { list(under: view) }
            } label: {
                HStack(spacing: -3) {
                    ForEach(shown) { person in
                        avatar(person, 24).help(person.canEdit ? person.name : "\(person.name) (viewer)")
                    }
                    if more > 0 {
                        Text("+\(more)")
                            .font(.system(size: 11.5, weight: .semibold)).monospacedDigit().foregroundStyle(Theme.ink)
                            .padding(.horizontal, 6).frame(minWidth: 24).frame(height: 24)
                            .background(Theme.surface3, in: .capsule)
                            .background { Capsule().fill(Theme.surface).padding(-2) }
                            .help(People.listNames(room.people.dropFirst(shown.count).map(\.name), 5))
                    }
                }
                // Room for the rings, which are drawn outside each picture.
                .padding(.horizontal, 9)
                .frame(height: WindowMetrics.barHeight)
                .background(hovered || open ? Theme.ink.opacity(open ? 0.11 : 0.06) : .clear)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .background(ViewAnchorSetter(anchor: anchor))
            .chromeCard()
            .onHover { hovered = $0 }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(People.barLabel(room.people))
            .accessibilityAddTraits(.isButton)
            .accessibilityHint("Opens a menu")
            .transition(.opacity)
        }
    }

    private func avatar(_ person: Person, _ size: CGFloat) -> AvatarView {
        AvatarView(
            id: person.info.userId.isEmpty ? person.info.peer : person.info.userId, name: person.name,
            url: person.info.userId.isEmpty ? nil : avatarUrl(person.info), size: size, ring: Self.color(person.info))
    }

    static func color(_ info: LivePeer) -> SwiftUI.Color { SwiftUI.Color(cgColor: PresenceOverlay.color(Presence.peerColor(info))) }

    private func list(under view: NSView) {
        let menu = PeopleMenu.make(room, avatarUrl: avatarUrl) { [reduceMotion] key in room.goTo(key, reducedMotion: reduceMotion) }
        menu.appearance = view.effectiveAppearance
        open = true
        // Under the right end of the button, where the web app has it.
        menu.popUp(positioning: nil, at: NSPoint(x: view.bounds.width - menu.size.width, y: view.isFlipped ? view.bounds.maxY + 6 : -6), in: view)
        open = false
    }
}

/// The list of everyone on the board, as a menu whose rows are views.
@MainActor enum PeopleMenu {
    static let width: CGFloat = 288

    /// `go`: a person was chosen. The list is as it was when it opened; choosing uses the newest pointer.
    static func make(_ room: LiveRoom, avatarUrl: @escaping (LivePeer) -> URL?, go: @escaping (String) -> Void) -> NSMenu {
        let menu = NSMenu()
        menu.autoenablesItems = false
        menu.addItem(.sectionHeader(title: People.listHeading(room.people)))
        for person in room.people {
            let hint = room.destination(person.key)?.hint ?? ""
            menu.addItem(Row(person, name: person.name, hint: hint, url: avatarUrl(person.info), choose: hint.isEmpty ? nil : { go(person.key) }))
        }
        if let you = room.you {
            menu.addItem(.separator())
            let me = Person(key: People.personKey(you), name: Presence.peerName(you), info: you, peers: [], canEdit: you.canEdit)
            menu.addItem(Row(me, name: "\(me.name) (you)", hint: "", url: avatarUrl(you), choose: nil))
        }
        return menu
    }

    /// One person. Someone with nothing to go to can be read, but not chosen.
    @MainActor final class Row: NSMenuItem {
        let hint: String
        private let run: (() -> Void)?

        init(_ person: Person, name: String, hint: String, url: URL?, choose: (() -> Void)?) {
            run = choose
            self.hint = hint
            super.init(title: name, action: choose == nil ? nil : #selector(choose(_:)), keyEquivalent: "")
            target = self
            isEnabled = choose != nil
            let row = NSHostingView(rootView: PeopleRow(person: person, name: name, hint: hint, url: url, state: RowState()))
            let host = RowView(row, item: self)
            view = host
            let role = People.roleLabel(person.canEdit).lowercased()
            host.setAccessibilityLabel(hint.isEmpty ? "\(name), \(role)" : "\(name), \(role). \(hint)")
        }

        required init(coder: NSCoder) { fatalError("not from a nib") }

        @objc func choose(_ sender: Any?) { run?() }
    }

    @Observable final class RowState { var highlighted = false }

    /// A menu item with a view has to draw its highlight and take its click itself.
    private final class RowView: NSView {
        private let host: NSHostingView<PeopleRow>
        private weak var item: Row?

        init(_ host: NSHostingView<PeopleRow>, item: Row) {
            self.host = host
            self.item = item
            super.init(frame: NSRect(x: 0, y: 0, width: PeopleMenu.width, height: host.fittingSize.height))
            autoresizingMask = .width
            host.frame = bounds
            host.autoresizingMask = [.width, .height]
            addSubview(host)
            setAccessibilityElement(true)
            setAccessibilityRole(.menuItem)
        }

        required init?(coder: NSCoder) { fatalError("not from a nib") }

        override func hitTest(_ point: NSPoint) -> NSView? { frame.contains(point) ? self : nil }
        override var acceptsFirstResponder: Bool { true }

        // Menus redraw an item's view when its highlight changes.
        override func draw(_ dirtyRect: NSRect) {
            let on = item?.isEnabled == true && item?.isHighlighted == true
            host.rootView.state.highlighted = on
            guard on else { return }
            NSColor.selectedContentBackgroundColor.setFill()
            NSBezierPath(roundedRect: bounds.insetBy(dx: 5, dy: 0), xRadius: 6, yRadius: 6).fill()
        }

        override func mouseUp(with event: NSEvent) { choose() }
        override func accessibilityPerformPress() -> Bool {
            choose()
            return item?.isEnabled == true
        }

        private func choose() {
            guard let item, item.isEnabled, let menu = item.menu else { return }
            menu.cancelTracking()
            menu.performActionForItem(at: menu.index(of: item))
        }
    }
}

struct PeopleRow: View {
    let person: Person
    let name: String
    let hint: String
    let url: URL?
    let state: PeopleMenu.RowState

    var body: some View {
        let on = state.highlighted
        HStack(spacing: 11) {
            AvatarView(
                id: person.info.userId.isEmpty ? person.info.peer : person.info.userId, name: person.name,
                url: person.info.userId.isEmpty ? nil : url, size: 26, ring: PeersBarView.color(person.info), decorative: true)
            VStack(alignment: .leading, spacing: 0) {
                Text(name).lineLimit(1).foregroundStyle(on ? SwiftUI.Color.white : Theme.ink)
                if !hint.isEmpty { Text(hint).font(.system(size: 11)).foregroundStyle(on ? SwiftUI.Color.white.opacity(0.85) : Theme.ink2) }
            }
            Spacer(minLength: 8)
            Text(People.roleLabel(person.canEdit))
                .font(.system(size: 11))
                .foregroundStyle(on ? SwiftUI.Color.white : Theme.ink2)
                .padding(.horizontal, 7).padding(.vertical, 2)
                .background(person.canEdit || on ? .clear : Theme.surface2, in: .capsule)
                .overlay { Capsule().strokeBorder(on ? SwiftUI.Color.white.opacity(0.5) : Theme.border).allowsHitTesting(false) }
        }
        .font(.system(size: 13))
        .padding(.horizontal, 16)
        .frame(minHeight: 42)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
