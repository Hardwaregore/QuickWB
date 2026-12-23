import AppKit
import SwiftUI

/// The groups of cards, or why there are none.
struct HomeList: View {
    let model: HomeModel
    let columns: Int
    /// The keyboard is on the cards.
    let onCards: Bool

    private var grid: [GridItem] { Array(repeating: GridItem(.flexible(), spacing: HomeLayout.gap, alignment: .top), count: columns) }

    var body: some View {
        switch model.phase {
        case .loading:
            VStack(alignment: .leading, spacing: 12) {
                HomeGroupTitle(title: BoardList.mineTitle, count: 0)
                LazyVGrid(columns: grid, spacing: HomeLayout.gap) {
                    ForEach(0..<HomeModel.skeletons, id: \.self) { _ in HomeSkeleton() }
                }
            }
            .accessibilityElement()
            .accessibilityLabel("Loading your boards")
        case .ready:
            VStack(alignment: .leading, spacing: 32) {
                ForEach(model.sections) { section in
                    VStack(alignment: .leading, spacing: 12) {
                        HomeGroupTitle(title: section.group.title, count: section.cards.count)
                        if !section.cards.isEmpty {
                            LazyVGrid(columns: grid, spacing: HomeLayout.gap) {
                                ForEach(section.cards) { card in
                                    HomeCardView(card: card, model: model, selected: onCards && model.current == card.id)
                                        .onAppear { model.near(card, true) }
                                        .onDisappear { model.near(card, false) }
                                }
                            }
                        }
                        if section.group.kind == .mine, model.noneMine { empty }
                    }
                }
            }
            if model.searching, model.sections.isEmpty {
                HomePanel(
                    icon: .search, title: "No boards match",
                    text: "Nothing is named like “\(model.query.trimmingCharacters(in: .whitespacesAndNewlines))”. The search looks at board names."
                ) {
                    Kit.Button("Clear search") { model.clearSearch() }
                }
            }
        case .failed(let offline, let text):
            HomePanel(
                icon: offline ? .offline : .warning, title: offline ? "You are offline" : "Could not load your boards",
                text: offline ? "Your boards are kept in your account. They show here again when this Mac is back online." : text
            ) {
                Kit.Button("Try again") { model.load() }
            }
        case .noStorage:
            HomePanel(icon: .warning, title: "This Mac cannot store boards", text: "QuickWB cannot write to its folder. Is the disk full?") {
                Kit.LinkButton("Draw on a board without saving") { Task { await model.window.go(.board(id: nil)) } }
            }
        }
    }

    /// The whole page's when there is nothing at all, a line in the group when other groups have boards.
    @ViewBuilder private var empty: some View {
        if model.others == 0 {
            HomePanel(
                icon: .pencil, title: "No boards yet",
                text: "Start with a blank board, or bring in a \(HomeModel.boardFile) file you saved earlier."
            ) {
                Kit.Button("New board", icon: .plus) { model.newBoard() }
                Kit.Button("Import…", icon: .open) { Task { await model.pickImport() } }
            }
            .frame(maxWidth: .infinity)
            .overlay { DashedFrame() }
        } else {
            HStack(spacing: 12) {
                Text("None of these boards are yours yet.").foregroundStyle(Theme.ink2)
                Kit.LinkButton("Start a board of your own") { model.newBoard() }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 11)
            .overlay { DashedFrame() }
        }
    }
}

private struct DashedFrame: View {
    var body: some View {
        RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(Theme.fieldLine, style: StrokeStyle(lineWidth: 1, dash: [4, 3])).allowsHitTesting(false)
    }
}

private struct HomeGroupTitle: View {
    let title: String
    let count: Int
    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(title).font(.system(size: 16, weight: .semibold)).lineLimit(1)
            if count > 0 { Text(String(count)).monospacedDigit().foregroundStyle(Theme.ink2) }
        }
        .accessibilityElement()
        .accessibilityLabel(count == 0 ? title : "\(title) \(count) \(count == 1 ? "board" : "boards")")
        .accessibilityAddTraits(.isHeader)
    }
}

/// Nothing to show: says why, and what to do.
struct HomePanel<Actions: View>: View {
    let icon: Icon
    let title: String
    let text: String
    let actions: Actions

    init(icon: Icon, title: String, text: String, @ViewBuilder actions: () -> Actions) {
        self.icon = icon
        self.title = title
        self.text = text
        self.actions = actions()
    }

    var body: some View {
        VStack(spacing: 6) {
            IconView(icon, size: 18)
                .foregroundStyle(Theme.ink2)
                .frame(width: 44, height: 44)
                .background(Theme.surface2, in: .circle)
                .padding(.bottom, 6)
            Text(title).font(.system(size: 15, weight: .semibold))
            Text(text).foregroundStyle(Theme.ink2).lineSpacing(2).multilineTextAlignment(.center).textSelection(.enabled)
            HStack(spacing: 8) { actions }.padding(.top, 14)
        }
        .frame(maxWidth: 440)
        .padding(.horizontal, 16)
        .padding(.vertical, 56)
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .contain)
    }
}

/// Something to answer, said once and quietly; and that the boards may be out of date.
struct HomeNotices: View {
    let model: HomeModel

    var body: some View {
        if !model.notices.isEmpty || model.stale != nil {
            VStack(spacing: 8) {
                ForEach(model.notices) { notice in
                    row(notice.text) {
                        ForEach(notice.actions) { action in Kit.Button(action.label, disabled: model.busy) { model.answer(action) } }
                    }
                }
                if let stale = model.stale { row(stale) { Kit.Button("Try again") { model.reload() } } }
            }
            .padding(.bottom, 20)
            .accessibilityElement(children: .contain)
            .accessibilityLabel("Notices")
        }
    }

    private func row(_ text: String, @ViewBuilder _ actions: () -> some View) -> some View {
        HStack(spacing: 8) {
            Text(text).lineSpacing(2).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            Spacer(minLength: 8)
            actions()
        }
        .padding(.leading, 14)
        .padding(.trailing, 8)
        .padding(.vertical, 8)
        .background(Theme.surface2, in: .rect(cornerRadius: Theme.radius))
        .overlay { RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(Theme.border).allowsHitTesting(false) }
        .accessibilityElement(children: .contain)
    }
}

/// A board. The whole card opens it; the "more" button sits beside its name.
struct HomeCardView: View {
    let card: HomeCard
    let model: HomeModel
    let selected: Bool
    @State private var hovered = false

    private var board: HomeBoard { card.board }
    private var shape: RoundedRectangle { RoundedRectangle(cornerRadius: Theme.radius) }

    var body: some View {
        SwiftUI.Button {
            model.open(card.id, newWindow: NSApp.currentEvent?.modifierFlags.contains(.command) == true)
        } label: { content }
            .buttonStyle(CardStyle())
            // The arrow keys go from card to card (HomeKeys): the Tab key does not stop at each.
            .focusable(false)
            .accessibilityLabel(label)
            .accessibilityActions {
                ForEach(model.actions(board).dropFirst(), id: \.self) { action in Button(action.label) { model.act(action, board) } }
            }
            .overlay(alignment: .bottomTrailing) { more }
            .background(Theme.surface, in: shape)
            .overlay { shape.strokeBorder(hovered || selected ? Theme.ink3 : Theme.border).allowsHitTesting(false) }
            .background { shape.fill(Theme.surface).shadow(color: hovered ? Theme.shadow : .clear, radius: 9, y: 4) }
            .overlay { if selected { RoundedRectangle(cornerRadius: Theme.radius + 3).inset(by: -3).strokeBorder(Theme.accent, lineWidth: 2.5).allowsHitTesting(false) } }
            .kitContextMenu { model.menu(card) }
            .onHover { hovered = $0 }
            .animation(.easeOut(duration: 0.12), value: hovered)
            .opacity(card.busy ? 0.5 : 1)
            .allowsHitTesting(!card.busy)
            .accessibilityValue(card.busy ? "Busy" : "")
            .id(card.id)
    }

    private var content: some View {
        VStack(alignment: .leading, spacing: 0) {
            HomePreview(card: card)
                .overlay(alignment: .topLeading) { if BoardList.viewOnly(board) { badge } }
            Kit.Hairline()
            VStack(alignment: .leading, spacing: 3) {
                Text(board.name).font(.kitCardTitle).lineLimit(1).padding(.trailing, 28).help(board.name)
                meta.frame(height: 18)
            }
            .padding(.horizontal, 12)
            .padding(.top, 10)
            .padding(.bottom, 10)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .clipShape(shape)
        .contentShape(shape)
    }

    private var exact: String { BoardList.exactTime(board.updatedAt) }

    private var meta: some View {
        HStack(spacing: 10) {
            Text(BoardList.relativeTime(board.updatedAt, model.now)).fixedSize().help(exact.isEmpty ? "" : "Last edited \(exact)")
            if let owner = board.owner, !BoardList.isMine(board) {
                HStack(spacing: 5) {
                    AvatarView(owner, url: owner.avatarUrl, size: 16, decorative: true)
                    Text(AvatarView.displayNameOf(owner))
                }
                .help("\(AvatarView.displayNameOf(owner)) owns this board")
            } else if board.shared {
                HStack(spacing: 4) {
                    IconView(.people, size: 11)
                    Text("Shared")
                }
                .help("Other people can open this board")
            }
        }
        .font(.kitSmall)
        .foregroundStyle(Theme.ink2)
        .lineLimit(1)
    }

    private var badge: some View {
        HStack(spacing: 4) {
            IconView(.eye, size: 10, weight: .medium).foregroundStyle(Theme.ink2)
            Text("View only").font(.system(size: 11, weight: .medium))
        }
        .padding(.horizontal, 8)
        .frame(height: 22)
        // A capsule's strokeBorder leaves specks at its ends.
        .background { Capsule().fill(Theme.border).overlay { Capsule().inset(by: 1).fill(Theme.surface) } }
        .padding(8)
    }

    private var more: some View {
        KitMenuButton("More actions for \(board.name)") { model.menu(card) } label: { IconView(.more, size: 14, weight: .medium) }
            .buttonStyle(KitIconButtonStyle(side: 26))
            .background(ViewAnchorSetter(anchor: card.anchor))
            .padding(.trailing, 6)
            .padding(.bottom, 26)
    }

    private var label: String {
        var parts = [board.name, BoardList.relativeTime(board.updatedAt, model.now)]
        if let owner = board.owner, !BoardList.isMine(board) { parts.append("Owned by \(AvatarView.displayNameOf(owner))") } else if board.shared { parts.append("Shared") }
        if BoardList.viewOnly(board) { parts.append("View only") }
        return parts.joined(separator: ", ")
    }
}

private struct CardStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.overlay { if configuration.isPressed { RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.ink.opacity(0.05)).allowsHitTesting(false) } }
    }
}

private struct HomePreview: View {
    let card: HomeCard

    var body: some View {
        Theme.surface2
            .aspectRatio(Thumbnail.size.w / Thumbnail.size.h, contentMode: .fit)
            .overlay {
                if let image = card.image {
                    Image(decorative: image, scale: 2).resizable().interpolation(.high).transition(.opacity)
                }
            }
            .overlay {
                switch card.preview {
                case .empty: Text("Empty board")
                case .error: Text("No preview")
                case .loading, .ready: EmptyView()
                }
            }
            .font(.kitSmall)
            .foregroundStyle(Theme.ink2)
            .animation(.easeOut(duration: 0.2), value: card.preview)
            .accessibilityHidden(true)
    }
}

/// The shape of what is coming, shown only when it takes a moment.
private struct HomeSkeleton: View {
    @Environment(\.accessibilityReduceMotion) private var still
    @State private var shown = false
    @State private var dim = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Theme.surface2.aspectRatio(Thumbnail.size.w / Thumbnail.size.h, contentMode: .fit).opacity(dim ? 0.55 : 1)
            Kit.Hairline()
            VStack(alignment: .leading, spacing: 12) {
                bone(0.58, 11)
                bone(0.36, 9)
            }
            .opacity(dim ? 0.55 : 1)
            .padding(12)
            .frame(height: 59, alignment: .center)
        }
        .clipShape(.rect(cornerRadius: Theme.radius))
        .overlay { RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(Theme.border).allowsHitTesting(false) }
        .opacity(shown ? 1 : 0)
        .onAppear {
            withAnimation(.easeOut(duration: 0.25).delay(0.15)) { shown = true }
            if !still { withAnimation(.easeInOut(duration: 0.8).repeatForever(autoreverses: true)) { dim = true } }
        }
    }

    private func bone(_ width: CGFloat, _ height: CGFloat) -> some View {
        RoundedRectangle(cornerRadius: 4).fill(Theme.surface2).frame(height: height).frame(maxWidth: .infinity).scaleEffect(x: width, anchor: .leading)
    }
}
