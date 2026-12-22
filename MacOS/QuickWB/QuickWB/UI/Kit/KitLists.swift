import SwiftUI

extension Kit {
    /// A list of Row. Put it in a Card(flush: true). `label` names it for VoiceOver.
    struct List<Content: View>: View {
        let label: String
        let content: Content
        init(_ label: String, @ViewBuilder content: () -> Content) { self.label = label; self.content = content() }

        var body: some View {
            VStack(spacing: 0) {
                Group(subviews: content) { rows in
                    ForEach(rows) { row in
                        if row.id != rows.first?.id { Hairline() }
                        row
                    }
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityLabel(label)
        }
    }

    /// A row's "more" menu. `entries` is asked each time it opens; `label` names the button ("Actions for Ada").
    struct RowMenu {
        let label: String
        let entries: () -> [MenuEntry]
        init(_ label: String, entries: @escaping () -> [MenuEntry]) { self.label = label; self.entries = entries }
    }

    /// One thing in a list (a member, a token, a device): what it is on the left, short facts and actions on the
    /// right. More than one action goes into `menu`, which a right click on the row opens too. `.onOpen { }` makes the
    /// row open its own page. `wrap`: the title is a sentence and runs on to more lines. In a narrow window the facts go
    /// under the title rather than leave it no room.
    struct Row<Title: View, Leading: View, Meta: View, Trailing: View>: View {
        let title: Title
        var subtitle: (any KitText)?
        var wrap: Bool
        var menu: RowMenu?
        var onOpen: (() -> Void)?
        let leading: Leading
        let meta: Meta
        let trailing: Trailing
        @State private var hovered = false
        @Environment(\.kitFlush) private var flush

        /// For a title that is a view: Person(user).
        init(
            subtitle: (any KitText)? = nil, wrap: Bool = false, menu: RowMenu? = nil, @ViewBuilder title: () -> Title,
            @ViewBuilder meta: () -> Meta = { EmptyView() }, @ViewBuilder trailing: () -> Trailing = { EmptyView() },
            @ViewBuilder leading: () -> Leading = { EmptyView() }
        ) {
            self.title = title()
            self.subtitle = subtitle
            self.wrap = wrap
            self.menu = menu
            self.leading = leading()
            self.meta = meta()
            self.trailing = trailing()
        }

        func onOpen(_ action: @escaping () -> Void) -> Self {
            var row = self
            row.onOpen = action
            return row
        }

        var body: some View {
            Group {
                if Meta.self == EmptyView.self {
                    line()
                } else {
                    ViewThatFits(in: .horizontal) {
                        line()
                        line(under: true)
                    }
                }
            }
            .frame(minHeight: 32)
            .padding(.vertical, 8)
            .padding(.horizontal, flush ? Theme.pad : 0)
            .background(hovered && onOpen != nil ? Theme.surface2 : .clear)
            .contentShape(.rect)
            .onHover { hovered = $0 }
            .modifier(Opens(onOpen: onOpen))
            .modifier(HasMenu(menu: menu))
            .accessibilityElement(children: .contain)
        }

        private var facts: some View { Group { meta }.font(.kitSmall).foregroundStyle(Theme.ink2).monospacedDigit().lineLimit(1).fixedSize() }

        private func line(under: Bool = false) -> some View {
            HStack(spacing: 12) {
                if Leading.self != EmptyView.self { leading.foregroundStyle(Theme.ink2).frame(minWidth: 28) }
                VStack(alignment: .leading, spacing: 1) {
                    title.font(.kitLabel).lineLimit(wrap ? nil : 1).truncationMode(.tail)
                    if let subtitle { subtitle.kitText.font(.kitSmall).foregroundStyle(Theme.ink2) }
                    if under {
                        ViewThatFits(in: .horizontal) {
                            HStack(spacing: 14) { facts }
                            VStack(alignment: .leading, spacing: 5) { facts }
                        }
                        .padding(.top, 4)
                        // Under the name of a person, not under the picture.
                        .padding(.leading, Leading.self == EmptyView.self ? 40 : 0)
                    }
                }
                .fixedSize(horizontal: false, vertical: wrap)
                // (Beside facts it wants this much, or they go under it.)
                .frame(idealWidth: under || Meta.self == EmptyView.self ? nil : 180, maxWidth: .infinity, alignment: .leading)
                if !under, Meta.self != EmptyView.self { HStack(spacing: 14) { facts } }
                if Trailing.self != EmptyView.self || menu != nil || onOpen != nil { HStack(spacing: 6) {
                    trailing
                    if let menu {
                        KitMenuButton(menu.label, entries: menu.entries) { IconView(.more, size: 13, weight: .semibold) }
                            .buttonStyle(KitIconButtonStyle(side: 26))
                            .help(menu.label)
                            .padding(.trailing, -6)
                    } else if onOpen != nil {
                        IconView(.chevronRight, size: 11, weight: .semibold).foregroundStyle(Theme.ink3)
                    }
                }
                .fixedSize() }
            }
        }
    }

    /// A row that opens something is a button; the controls inside it keep their own clicks.
    private struct Opens: ViewModifier {
        let onOpen: (() -> Void)?
        func body(content: Content) -> some View {
            if let onOpen {
                SwiftUI.Button(action: onOpen) { content }.buttonStyle(.plain)
            } else {
                content
            }
        }
    }

    private struct HasMenu: ViewModifier {
        let menu: RowMenu?
        func body(content: Content) -> some View {
            if let menu { content.kitContextMenu(menu.entries) } else { content }
        }
    }

    enum BadgeTone: Sendable { case neutral, accent, danger, strong }

    /// A word that classifies something: a role, a state ("Admin", "Pending", "This device"). Never a button.
    struct Badge: View {
        let text: String
        let tone: BadgeTone
        init(_ text: String, _ tone: BadgeTone = .neutral) { self.text = text; self.tone = tone }

        var body: some View {
            Text(text)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(ink)
                .lineLimit(1)
                .padding(.horizontal, 6)
                .frame(height: 18)
                .background(fill, in: .rect(cornerRadius: 5))
                .fixedSize()
        }

        private var ink: SwiftUI.Color {
            switch tone {
            case .neutral: Theme.ink2
            case .accent: Theme.link
            case .danger: Theme.dangerText
            case .strong: Theme.surface
            }
        }

        private var fill: SwiftUI.Color {
            switch tone {
            case .neutral: Theme.surface3
            case .accent: Theme.accentWash
            case .danger: Theme.dangerWash
            case .strong: Theme.ink
            }
        }
    }

    /// A person: picture, name and username (or `detail` instead of it). `url` is Api.avatarUrl(user).
    struct Person: View {
        let id: String
        let name: String
        let username: String
        let hasPicture: Bool
        var url: URL?
        var detail: String?
        var size: CGFloat

        init(_ user: some UserIdentity, url: URL? = nil, detail: String? = nil, size: CGFloat = 30) {
            id = user.id.isEmpty ? user.username : user.id
            name = AvatarView.displayNameOf(user)
            username = user.username
            hasPicture = user.avatar > 0
            self.url = url
            self.detail = detail
            self.size = size
        }

        var body: some View {
            HStack(spacing: 10) {
                AvatarView(id: id, name: name, url: hasPicture ? url : nil, size: size, decorative: true)
                VStack(alignment: .leading, spacing: 0) {
                    Text(name).font(.kitLabel)
                    Text(detail ?? "@\(username)").font(.kitSmall).foregroundStyle(Theme.ink2)
                }
                .lineLimit(1)
            }
            .accessibilityElement(children: .combine)
        }
    }
}

extension Kit.Row where Title == Text {
    /// Name the closures: `Kit.Row("Laptop", icon: .key, meta: { ... }, trailing: { ... })`.
    init(
        _ title: any KitText, subtitle: (any KitText)? = nil, wrap: Bool = false, menu: Kit.RowMenu? = nil,
        @ViewBuilder meta: () -> Meta = { EmptyView() }, @ViewBuilder trailing: () -> Trailing = { EmptyView() }, @ViewBuilder leading: () -> Leading = { EmptyView() }
    ) {
        self.init(subtitle: subtitle, wrap: wrap, menu: menu, title: { title.kitText }, meta: meta, trailing: trailing, leading: leading)
    }
}

extension Kit.Row where Title == Text, Leading == IconView {
    init(
        _ title: any KitText, icon: Icon, subtitle: (any KitText)? = nil, wrap: Bool = false, menu: Kit.RowMenu? = nil,
        @ViewBuilder meta: () -> Meta = { EmptyView() }, @ViewBuilder trailing: () -> Trailing = { EmptyView() }
    ) {
        self.init(subtitle: subtitle, wrap: wrap, menu: menu, title: { title.kitText }, meta: meta, trailing: trailing, leading: { IconView(icon, size: 15) })
    }
}
