import AppKit
import Network
import SwiftUI

/// The home page (`Route.home`): every board the user can open, as cards.
struct HomeScreen: View {
    let window: WindowModel
    @State private var page: HomePage?

    var body: some View {
        Group {
            if let page { HomeFrame(page: page) } else { SwiftUI.Color.clear }
        }
        .onAppear {
            guard page == nil, let visit = window.visit else { return }
            let opened = HomePage(window, visit)
            page = opened
            Task { await opened.start() }
        }
        .onDisappear {
            page?.dispose()
            page = nil
        }
        .task {
            var wasOff = false
            for await path in NWPathMonitor() {
                if path.status != .satisfied { wasOff = true } else if wasOff { wasOff = false; await page?.online() }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: NSWindow.didBecomeKeyNotification)) { note in
            if let there = window.nsWindow, note.object as? NSWindow === there { page?.cameBack() }
        }
    }
}

enum HomeLayout {
    static let side: CGFloat = 20
    static let gap: CGFloat = 16
    /// The narrowest a card gets before the grid drops a column.
    static let cardMin: CGFloat = 232

    /// A wide window gets a fifth column rather than wider margins.
    static func margin(_ width: CGFloat) -> CGFloat { side + max(0, (width - (width >= 1680 ? 1440 : 1160)) / 2) }
    static func columns(_ width: CGFloat) -> Int { max(1, Int((width - 2 * margin(width) + gap) / (cardMin + gap))) }
}

/// The page itself, for a page that has been made.
struct HomeFrame: View {
    let page: HomePage
    @State private var width: CGFloat = 1160
    @State private var scrolled = false
    @State private var over = false
    /// The keyboard is on the cards.
    @State private var onCards = false

    private var model: HomeModel { page.model }
    private var margin: CGFloat { HomeLayout.margin(width) }

    var body: some View {
        VStack(spacing: 0) {
            HomeHeader(page: page, margin: margin)
            HomeBar(model: model)
                .padding(.horizontal, margin)
                .padding(.top, 6)
                .padding(.bottom, 12)
                .overlay(alignment: .bottom) { if scrolled { Kit.Hairline() } }
            list
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { now in
            width = now
            model.columns = HomeLayout.columns(now)
        }
        .overlay(alignment: .bottom) { notice }
        .overlay { if over { DropFrame() } }
        .dropDestination(for: URL.self) { files, _ in model.drop(files) } isTargeted: { over = $0 && model.enabled && !page.window.hasModal }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("QuickWB")
    }

    private var list: some View {
        ScrollViewReader { reader in
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    HomeNotices(model: model)
                    HomeList(model: model, columns: HomeLayout.columns(width), onCards: onCards)
                }
                // As wide as the row above, also beside a scroll bar that is always there.
                .frame(width: max(0, width - 2 * margin), alignment: .topLeading)
                .padding(.leading, margin)
                .padding(.top, 8)
                .padding(.bottom, 80)
                .frame(maxWidth: .infinity, alignment: .topLeading)
                .background { SwiftUI.Color.clear.contentShape(.rect).onTapGesture { model.leaveCards() } }
            }
            .onScrollGeometryChange(for: Bool.self) { $0.contentOffset.y + $0.contentInsets.top > 1 } action: { scrolled = $1 }
            .background { HomeKeys(model: model, focused: $onCards) }
            .onChange(of: model.current) { _, id in if let id, onCards { reader.scrollTo(id) } }
            .onChange(of: model.cardFocus) { if let id = model.current { reader.scrollTo(id) } }
        }
    }

    @ViewBuilder private var notice: some View {
        if let notice = page.guest?.notice {
            NoticeBar(text: notice.text, actionLabel: notice.actionLabel, action: notice.run, onDismiss: notice.dismiss)
                .frame(maxWidth: 640)
                .padding(.horizontal, 12)
                .padding(.bottom, page.window.toasts.isEmpty ? 24 : 76)
                .animation(.easeOut(duration: 0.18), value: page.window.toasts.isEmpty)
        }
    }
}

/// The app's name and where the boards are, level with the traffic lights; the account at the right.
private struct HomeHeader: View {
    let page: HomePage
    let margin: CGFloat

    var body: some View {
        HStack(spacing: 10) {
            HomeLogo().frame(width: 28, height: 28).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 0) {
                Text(Constants.appName).font(.system(size: 15, weight: .semibold)).accessibilityAddTraits(.isHeader)
                Text(page.model.place).font(.system(size: 11)).foregroundStyle(Theme.ink2)
            }
            .lineLimit(1)
            Spacer(minLength: 12)
            if let user = page.user {
                account(user)
            } else if let guest = page.guest {
                Kit.Button("Sign in", icon: .user) { Task { await guest.signIn() } }
            }
        }
        .padding(.leading, max(margin, page.window.leadingInset))
        .padding(.trailing, margin)
        .frame(height: WindowMetrics.titleBar)
        .background { WindowDragArea() }
    }

    /// The way to the account page: the user's picture and the name other people see.
    private func account(_ user: User) -> some View {
        let name = AvatarView.displayNameOf(user)
        return KitMenuButton("Account: \(name)") {
            [
                .note("Signed in as \(user.username)"),
                .item("Account…", icon: .user) { Task { await page.openAccount() } },
                .item("Sign out", icon: .signout) { Task { await page.signOut() } },
            ]
        } label: {
            HStack(spacing: 7) {
                AvatarView(user, url: page.visit.api.avatarUrl(user), size: 24, decorative: true)
                Text(name).font(.kitLabel).lineLimit(1)
                IconView(.chevronDown, size: 9, weight: .semibold).foregroundStyle(Theme.ink2)
            }
        }
        .buttonStyle(PillStyle())
        .frame(maxWidth: 260, alignment: .trailing)
        .padding(.trailing, -8)
    }
}

private struct PillStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View { Look(configuration: configuration) }

    private struct Look: View {
        let configuration: Configuration
        @State private var hovered = false
        var body: some View {
            configuration.label
                .padding(.leading, 5)
                .padding(.trailing, 10)
                .frame(height: 34)
                .background(configuration.isPressed ? Theme.surface3 : hovered ? Theme.surface2 : .clear, in: .capsule)
                .contentShape(.capsule)
                .onHover { hovered = $0 }
        }
    }
}

/// The app's mark: a sheet with one pen stroke.
struct HomeLogo: View {
    var body: some View {
        Canvas { context, size in
            let s = size.width / 32
            context.fill(Path(roundedRect: CGRect(origin: .zero, size: size), cornerRadius: 8 * s, style: .continuous), with: .color(Theme.ink))
            var stroke = Path()
            stroke.move(to: CGPoint(x: 8, y: 21))
            stroke.addCurve(to: CGPoint(x: 16, y: 17), control1: CGPoint(x: 12, y: 12), control2: CGPoint(x: 15, y: 12))
            stroke.addCurve(to: CGPoint(x: 24, y: 15), control1: CGPoint(x: 17, y: 22), control2: CGPoint(x: 20, y: 22))
            context.stroke(stroke.applying(CGAffineTransform(scaleX: s, y: s)), with: .color(Theme.bg), style: StrokeStyle(lineWidth: 2.6 * s, lineCap: .round))
        }
    }
}

/// Search, sort, import, new.
private struct HomeBar: View {
    @Bindable var model: HomeModel

    var body: some View {
        HStack(spacing: 8) {
            HomeSearch(model: model).frame(maxWidth: 360)
            Kit.Select(
                [Kit.Option(BoardList.SortOrder.recent, "Last edited"), Kit.Option(.name, "Name")], value: $model.order, label: "Sort boards by"
            )
            .fixedSize()
            .help("Sort boards by")
            Spacer(minLength: 0)
            Kit.Button("Import…", icon: .open) { Task { await model.pickImport() } }
                .help("Add a \(HomeModel.boardFile) file as a new board")
            NewBoardButton(model: model).background(ViewAnchorSetter(anchor: model.newAnchor))
        }
        .disabled(!model.enabled)
        .accessibilityElement(children: .contain)
    }
}

private struct NewBoardButton: View {
    let model: HomeModel

    var body: some View {
        SwiftUI.Button { model.newBoard() } label: {
            HStack(spacing: 6) {
                if model.making { Kit.Spinner(size: 12) } else { IconView(.plus, size: 12, weight: .medium) }
                Text("New board")
            }
        }
        .buttonStyle(KitButtonStyle(kind: .primary, busy: model.making))
        .accessibilityValue(model.making ? "Busy" : "")
    }
}

private struct HomeSearch: View {
    @Bindable var model: HomeModel
    @FocusState private var focused: Bool

    var body: some View {
        HStack(spacing: 7) {
            IconView(.search, size: 12, weight: .medium).foregroundStyle(Theme.ink2)
            TextField("", text: $model.query, prompt: Text("Search boards"))
                .textFieldStyle(.plain)
                .font(.kitBody)
                .autocorrectionDisabled()
                .focused($focused)
                .onKeyPress(.escape) {
                    if model.query.isEmpty { model.leaveCards() } else { model.query = "" }
                    return .handled
                }
                .onKeyPress(.downArrow) { results() }
                .onSubmit { _ = results() }
                .accessibilityLabel("Search boards")
            if !model.query.isEmpty {
                SwiftUI.Button { model.clearSearch() } label: {
                    IconView(.close, size: 9, weight: .semibold)
                        .foregroundStyle(Theme.ink2)
                        .frame(width: 18, height: 18)
                        .contentShape(.circle)
                }
                .buttonStyle(.plain)
                .help("Clear search")
                .accessibilityLabel("Clear search")
            } else if model.enabled, !focused {
                Text("/")
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(Theme.ink2)
                    .frame(width: 18, height: 18)
                    .overlay { RoundedRectangle(cornerRadius: 4).strokeBorder(Theme.border).allowsHitTesting(false) }
                    .accessibilityHidden(true)
            }
        }
        .opacity(model.enabled ? 1 : 0.5)
        .padding(.leading, 9)
        .padding(.trailing, 5)
        .modifier(Kit.InputBox(focused: focused))
        // The whole box is the field.
        .contentShape(.rect)
        .onTapGesture { focused = true }
        .onChange(of: model.searchFocus) {
            focused = true
            DispatchQueue.main.async { (model.window.nsWindow?.firstResponder as? NSText)?.selectAll(nil) }
        }
    }

    /// On to the results.
    private func results() -> KeyPress.Result {
        guard !model.sections.allSatisfy(\.cards.isEmpty) else { return .ignored }
        model.focusCards(first: true)
        return .handled
    }
}

/// Shows where a file goes while it is over the page.
struct DropFrame: View {
    var body: some View {
        RoundedRectangle(cornerRadius: 14)
            .strokeBorder(Theme.accent, style: StrokeStyle(lineWidth: 2, dash: [7, 5]))
            .background(Theme.accent.opacity(0.06), in: .rect(cornerRadius: 14))
            .overlay {
                Label { Text("Drop to add as a new board") } icon: { IconView(.open, size: 14) }
                    .font(.system(size: 14, weight: .semibold))
                    .padding(.horizontal, 18)
                    .padding(.vertical, 11)
                    .background(Theme.surface, in: .capsule)
                    .overlay { Capsule().strokeBorder(Theme.border).allowsHitTesting(false) }
                    .shadow(color: Theme.shadow, radius: 10, y: 4)
            }
            .padding(10)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }
}
