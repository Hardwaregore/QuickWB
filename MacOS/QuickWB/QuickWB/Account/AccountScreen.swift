import AppKit
import SwiftUI
import UniformTypeIdentifiers

/// The account page (`Route.account`): a sidebar with the sections, and the open one beside it. `section` is what the
/// route names; the page follows `window.route` from then on.
struct AccountScreen: View {
    let window: WindowModel
    var section: String?
    @State private var page: AccountPage?

    var body: some View {
        Group {
            if let shell = page?.shell { AccountFrame(shell: shell) } else { OpeningView() }
        }
        .onAppear {
            guard page == nil else { return }
            let opened = AccountPage(window)
            page = opened
            Task { await opened.start() }
        }
        .onDisappear {
            page?.dispose()
            page = nil
        }
    }
}

/// The page itself, for a shell that has started.
struct AccountFrame: View {
    @Bindable var shell: AccountShell
    @AccessibilityFocusState private var atSection: Bool

    static let sidebarWidth: CGFloat = 232

    var body: some View {
        HStack(spacing: 0) {
            AccountSidebar(shell: shell)
                .frame(width: Self.sidebarWidth)
                .frame(maxHeight: .infinity)
                .glassEffect(.regular, in: .rect(cornerRadius: 18))
                .padding(8)
            content
        }
        .background { shortcuts }
        .background { PasteCatcher(drop: shell.current?.ctx.fileDrop) }
        .modifier(DropCatcher(drop: shell.current?.ctx.fileDrop))
        .onChange(of: shell.window.route) { shell.routeChanged() }
    }

    @ViewBuilder private var content: some View {
        if let open = shell.current {
            ScrollView {
                open.view
                    .frame(maxWidth: Kit.pageWidth, alignment: .leading)
                    .padding(.horizontal, 28)
                    .padding(.top, 4)
                    .padding(.bottom, 64)
                    .frame(maxWidth: .infinity)
            }
            .safeAreaBar(edge: .top, spacing: 0) { WindowDragArea().frame(height: WindowMetrics.titleBar) }
            // A new view for every mount, at its top.
            .id(open.id)
            .accessibilityElement(children: .contain)
            .accessibilityLabel(open.section.label)
            .accessibilityFocused($atSection)
            .onChange(of: open.id) { atSection = true }
        } else {
            SwiftUI.Color.clear
        }
    }

    /// Escape leaves the page, ⌘[ and ⌘] walk through the sections visited.
    private var shortcuts: some View {
        ZStack {
            Button("Leave the account page") { shell.escape() }.keyboardShortcut(.cancelAction)
            Button("Previous section") { Task { await shell.step(forward: false) } }.keyboardShortcut("[", modifiers: .command).disabled(shell.past.isEmpty)
            Button("Next section") { Task { await shell.step(forward: true) } }.keyboardShortcut("]", modifiers: .command).disabled(shell.future.isEmpty)
        }
        .opacity(0)
        .accessibilityHidden(true)
        .allowsHitTesting(false)
    }
}

/// Who is signed in, one row per section, and the way out.
private struct AccountSidebar: View {
    let shell: AccountShell
    /// The row that was clicked; the open section again when the user would rather keep editing.
    @State private var picked: String?
    @State private var signingOut = Kit.Work()

    private var user: User { shell.user }
    private var named: Bool { !user.displayName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 0) {
                SwiftUI.Button { Task { await shell.back() } } label: {
                    HStack(spacing: 4) {
                        IconView(.chevronLeft, size: 11, weight: .semibold)
                        Text("Back")
                    }
                }
                .buttonStyle(.kitQuiet(small: true))
                .padding(.leading, max(8, shell.window.leadingInset - 12))
                Spacer(minLength: 0)
            }
            .frame(height: WindowMetrics.titleBar - 16)
            .background { WindowDragArea() }

            HStack(spacing: 10) {
                AvatarView(user, url: shell.api.avatarUrl(user), size: 36, decorative: true)
                VStack(alignment: .leading, spacing: 0) {
                    Text(AvatarView.displayNameOf(user)).font(.system(size: 14, weight: .semibold))
                    Text(named ? "@\(user.username)" : "Signed in").font(.kitSmall).foregroundStyle(Theme.ink2)
                }
                .lineLimit(1)
            }
            .accessibilityElement()
            .accessibilityLabel("Signed in as \(user.username)")
            .padding(.horizontal, 14)
            .padding(.top, 12)
            .padding(.bottom, 10)

            List(selection: $picked) {
                ForEach(shell.groups, id: \.first?.id) { group in
                    // Lines between the groups, not Sections: those draw the selection of their first row with square corners.
                    if group.first?.id != shell.listed.first?.id { Divider().padding(.horizontal, 4).selectionDisabled() }
                    ForEach(group) { section in
                        Label {
                            Text(section.label)
                        } icon: {
                            IconView(section.icon, size: 14)
                        }
                        .tag(section.id)
                    }
                }
            }
            .listStyle(.sidebar)
            .scrollContentBackground(.hidden)
            .accessibilityLabel("Account sections")
            // The row of the open section leads back to its first page: from one organization to the list of them.
            .background { SelectedRowPresses { if let open = shell.current?.section.id { Task { await shell.go(AccountPath(section: open)) } } } }

            Kit.Button("Sign out", kind: .quiet, icon: .signout, work: signingOut) { await shell.signOut() }
                .padding(.horizontal, 8)
                .padding(.bottom, 12)
        }
        .onAppear { picked = shell.current?.section.id }
        .onChange(of: shell.current?.id) { picked = shell.current?.section.id }
        .onChange(of: picked) { _, id in
            guard let id, id != shell.current?.section.id else { return }
            Task {
                await shell.go(AccountPath(section: id))
                picked = shell.current?.section.id
            }
        }
    }
}

/// Behind a list: acts when its selected row is pressed. (A List tells only of changes, and a tap gesture in its rows
/// keeps their clicks from it.)
private struct SelectedRowPresses: NSViewRepresentable {
    let act: () -> Void

    func makeNSView(context: Context) -> NSView { Watcher() }
    func updateNSView(_ view: NSView, context: Context) { (view as? Watcher)?.act = act }
    static func dismantleNSView(_ view: NSView, coordinator: ()) { (view as? Watcher)?.watch(false) }

    private final class Watcher: NSView {
        var act: () -> Void = {}
        private var monitor: Any?

        override func hitTest(_ point: NSPoint) -> NSView? { nil }
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            watch(window != nil)
        }

        func watch(_ on: Bool) {
            if let monitor { NSEvent.removeMonitor(monitor) }
            monitor = !on ? nil : NSEvent.addLocalMonitorForEvents(matching: .leftMouseDown) { [weak self] event in
                nonisolated(unsafe) let event = event
                MainActor.assumeIsolated { self?.saw(event) }
                return event
            }
        }

        private func saw(_ event: NSEvent) {
            guard event.window === window, event.modifierFlags.isDisjoint(with: [.command, .control, .shift, .option]), let content = window?.contentView,
                bounds.contains(convert(event.locationInWindow, from: nil))
            else { return }
            var view = content.hitTest(content.superview?.convert(event.locationInWindow, from: nil) ?? event.locationInWindow)
            while let here = view, !(here is NSTableView) { view = here.superview }
            guard let table = view as? NSTableView else { return }
            let row = table.row(at: table.convert(event.locationInWindow, from: nil))
            if row >= 0, row == table.selectedRow { act() }
        }
    }
}

/// Files dropped anywhere on the page.
private struct DropCatcher: ViewModifier {
    let drop: SectionContext.FileDrop?
    @State private var over = false

    func body(content: Content) -> some View {
        content
            .onDrop(of: drop == nil ? [] : [.fileURL, .image], isTargeted: $over) { providers in
                guard let drop, !providers.isEmpty else { return false }
                drop.take(providers)
                return true
            }
            .onChange(of: over) { drop?.targeted(over) }
    }
}

/// Edit > Paste on the page while no text field has the focus: a responder after the window's own.
private struct PasteCatcher: NSViewRepresentable {
    let drop: SectionContext.FileDrop?

    func makeNSView(context: Context) -> NSView { Anchor() }
    func updateNSView(_ view: NSView, context: Context) { (view as? Anchor)?.catcher.drop = drop }

    private final class Anchor: NSView {
        let catcher = Catcher()
        private weak var host: NSWindow? { didSet { catcher.window = host } }

        override func viewWillMove(toWindow next: NSWindow?) {
            super.viewWillMove(toWindow: next)
            if let host, host.nextResponder === catcher { host.nextResponder = catcher.nextResponder }
            catcher.nextResponder = nil
            host = nil
        }
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            guard let window else { return }
            catcher.nextResponder = window.nextResponder
            window.nextResponder = catcher
            host = window
        }
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
    }

    final class Catcher: NSResponder, NSMenuItemValidation {
        var drop: SectionContext.FileDrop?
        weak var window: NSWindow?
        /// Not while a dialog is up.
        private var open: Bool { window?.attachedSheet == nil }

        @objc func paste(_ sender: Any?) {
            if let drop, open, drop.canPaste(.general) { drop.paste(.general) } else { nextResponder?.tryToPerform(#selector(paste(_:)), with: sender) }
        }
        func validateMenuItem(_ item: NSMenuItem) -> Bool {
            guard item.action == #selector(paste(_:)) else { return true }
            return open && drop?.canPaste(.general) == true
        }
    }
}
