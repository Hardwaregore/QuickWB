import SwiftUI

/// The parts every page and dialog of the app is built from (src/account/page/kit.ts), with the same names and
/// options. KitGallery shows all of them.
///
///     Kit.Card(title: "Name") {
///         Kit.Field("Display name", hint: "What other people see.", error: problem, narrow: true) { Kit.TextInput($name) }
///         Kit.CardFooter(status) { Kit.Button("Save name", kind: .primary, busyLabel: "Saving…", work: saving) { await save() } }
///     }
///     .onSubmit { saving.run(save) }
enum Kit {
    /// Height of fields and buttons.
    static let control: CGFloat = 28
    /// How wide a page's column of cards gets.
    static let pageWidth: CGFloat = 680
}

/// Text that may be plain or styled: the web kit's `string | Node`. Pass a String (shown as it is), or a Text for
/// links and bold words.
protocol KitText { var kitText: Text { get } }
extension String: KitText { var kitText: Text { Text(verbatim: self) } }
extension Text: KitText { var kitText: Text { self } }

extension EnvironmentValues {
    /// Inside Card(flush: true): rows, switches and states bring their own side padding.
    @Entry var kitFlush = false
    /// What Kit.Field tells the control in it.
    @Entry var kitField: Kit.FieldInfo?
    /// Runs when a copy button inside was pressed (a secret that is shown once).
    @Entry var kitCopied: (@MainActor () -> Void)?
}

extension Kit {
    struct FieldInfo {
        var label: Text
        var hint: Text?
        var invalid: Bool
    }

    /// The top of a section or a page: its title, one or two sentences on what it is for, its main action, and a
    /// way back up for a page below the first one.
    struct SectionHeader<Actions: View>: View {
        let title: String
        var description: (any KitText)?
        var back: (label: String, action: () -> Void)?
        let actions: Actions

        init(title: String, description: (any KitText)? = nil, back: (label: String, action: () -> Void)? = nil, @ViewBuilder actions: () -> Actions = { EmptyView() }) {
            self.title = title
            self.description = description
            self.back = back
            self.actions = actions()
        }

        var body: some View {
            VStack(alignment: .leading, spacing: 8) {
                if let back {
                    SwiftUI.Button(action: back.action) {
                        HStack(spacing: 4) {
                            IconView(.chevronLeft, size: 11, weight: .semibold)
                            Text(back.label)
                        }
                    }
                    .buttonStyle(.kitQuiet(small: true))
                    .padding(.leading, -8)
                }
                HStack(alignment: .top, spacing: 16) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(title).font(.kitTitle).accessibilityAddTraits(.isHeader)
                        if let description {
                            description.kitText.foregroundStyle(Theme.ink2).lineSpacing(2).frame(maxWidth: 480, alignment: .leading)
                        }
                    }
                    .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                    HStack(spacing: 8) { actions }
                }
            }
            .padding(.bottom, 8)
        }
    }

    /// A group of settings that belong together, one topic per card. `danger` marks a place for things that cannot
    /// be undone; `flush` leaves out the padding, for a List whose rows reach the card's edges.
    struct Card<Content: View, Actions: View>: View {
        var title: String?
        var description: (any KitText)?
        var danger: Bool
        var flush: Bool
        let content: Content
        let actions: Actions

        init(
            title: String? = nil, description: (any KitText)? = nil, danger: Bool = false, flush: Bool = false,
            @ViewBuilder content: () -> Content, @ViewBuilder actions: () -> Actions = { EmptyView() }
        ) {
            self.title = title
            self.description = description
            self.danger = danger
            self.flush = flush
            self.content = content()
            self.actions = actions()
        }

        private var hasActions: Bool { Actions.self != EmptyView.self }

        var body: some View {
            VStack(alignment: .leading, spacing: 0) {
                if title != nil || description != nil || hasActions {
                    CardHead(titleOnly: description == nil) {
                        VStack(alignment: .leading, spacing: 3) {
                            if let title { Text(title).font(.kitCardTitle).accessibilityAddTraits(.isHeader) }
                            if let description {
                                description.kitText.font(.kitSmall).foregroundStyle(Theme.ink2).lineSpacing(2).frame(maxWidth: 480, alignment: .leading)
                            }
                        }
                        .fixedSize(horizontal: false, vertical: true)
                        actions
                    }
                    .padding(.horizontal, Theme.pad)
                    .padding(.top, 16)
                    .padding(.bottom, flush ? 12 : 14)
                    if flush { Hairline() }
                }
                VStack(alignment: .leading, spacing: flush ? 0 : 16) { content }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, flush ? 0 : Theme.pad)
                    .padding(.top, flush || title != nil || description != nil || hasActions ? 0 : 18)
                    .padding(.bottom, flush ? 0 : 18)
            }
            // As high as what is in it: the cards of a page share its height by halves otherwise, and text is cut and rows
            // run into each other in the ones that need more.
            .fixedSize(horizontal: false, vertical: true)
            .environment(\.kitFlush, flush)
            .background(Theme.surface)
            .clipShape(.rect(cornerRadius: Theme.radius))
            .overlay { RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(danger ? Theme.dangerLine : Theme.border).allowsHitTesting(false) }
            .accessibilityElement(children: .contain)
            .accessibilityLabel(title ?? "")
        }
    }

    /// The top of a card, as .acct-card-head in kit.css: the heading (the first subview), and the actions at the right.
    /// They take what they need, up to half of the row. A status that does not fit beside the button then goes below it:
    /// the button is never cut and stays where it is.
    private struct CardHead: Layout {
        /// A title alone takes its own width, up to half, and the actions get all the rest.
        let titleOnly: Bool
        private let gap: CGFloat = 16, spacing: CGFloat = 8

        func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
            let width = proposal.width ?? subviews.reduce(gap) { $0 + $1.sizeThatFits(.unspecified).width + spacing }
            return CGSize(width: width, height: arrange(width, subviews).height)
        }

        func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
            for (view, place) in zip(subviews, arrange(bounds.width, subviews).places) {
                view.place(at: CGPoint(x: bounds.minX + place.at.x, y: bounds.minY + place.at.y), proposal: ProposedViewSize(width: place.width, height: nil))
            }
        }

        private func arrange(_ width: CGFloat, _ subviews: Subviews) -> (places: [(at: CGPoint, width: CGFloat)], height: CGFloat) {
            let ideal = subviews.dropFirst().map { $0.sizeThatFits(.unspecified).width }
            let needed = ideal.reduce(0, +) + spacing * CGFloat(max(0, ideal.count - 1))
            let reserved = titleOnly ? min(subviews[0].sizeThatFits(.unspecified).width, width / 2) + gap : width / 2
            let room = min(needed, width - reserved)
            let widths = [max(0, width - (ideal.isEmpty ? 0 : room + gap))] + ideal.map { min($0, room) }
            let sizes = zip(subviews, widths).map { $0.dimensions(in: ProposedViewSize(width: $1, height: nil)) }
            let wraps = needed > room && ideal.count > 1, row = sizes.indices.dropFirst(wraps ? 2 : 1)

            // The heading and the row at the right share their first line.
            let high = row.map { sizes[$0].height }.max() ?? 0, heading = sizes[0][.firstTextBaseline]
            let line = row.last.map { (high - sizes[$0].height) / 2 + sizes[$0][.firstTextBaseline] } ?? 0
            let top = max(0, heading - line)
            var places = [(at: CGPoint(x: 0, y: max(0, line - heading)), width: widths[0])], height = max(places[0].at.y + sizes[0].height, top + high)
            if wraps {
                places.append((CGPoint(x: width - sizes[1].width, y: top + high + spacing), widths[1]))
                height = max(height, places[1].at.y + sizes[1].height)
            }
            var x = width - row.reduce(-spacing) { $0 + sizes[$1].width + spacing }
            for i in row {
                places.append((CGPoint(x: x, y: top + (high - sizes[i].height) / 2), widths[i]))
                x += sizes[i].width + spacing
            }
            return (places, height)
        }
    }

    /// The last row of a card or form: a status on the left, buttons on the right.
    struct CardFooter<Buttons: View>: View {
        var status: Status?
        let buttons: Buttons

        init(_ status: Status? = nil, @ViewBuilder buttons: () -> Buttons) {
            self.status = status
            self.buttons = buttons()
        }

        @Environment(\.kitFlush) private var flush

        var body: some View {
            HStack(spacing: 8) {
                if let status { InlineStatus(status) }
                Spacer(minLength: 0)
                // Never cut: the status wraps in what is left.
                buttons.fixedSize(horizontal: true, vertical: false)
            }
            .padding(.horizontal, flush ? Theme.pad : 0)
            .padding(.vertical, flush ? 12 : 0)
        }
    }

    /// A hairline between rows, also visible with Increase Contrast.
    struct Hairline: View {
        var body: some View { Rectangle().fill(Theme.border).frame(height: 1).accessibilityHidden(true) }
    }

    /// A paragraph of secondary text: how something works, what a choice means.
    struct Note: View {
        let text: any KitText
        init(_ text: any KitText) { self.text = text }
        var body: some View {
            text.kitText.font(.kitSmall).foregroundStyle(Theme.ink2).lineSpacing(2)
                .frame(maxWidth: 520, alignment: .leading).fixedSize(horizontal: false, vertical: true)
        }
    }

    /// A link that opens in the browser.
    struct ExternalLink: View {
        let text: String
        let url: URL?
        init(_ text: String, _ href: String) { self.text = text; url = URL(string: href) }
        init(_ text: String, _ url: URL?) { self.text = text; self.url = url }
        var body: some View {
            if let url {
                Link(destination: url) { Text(text).underline(pattern: .solid, color: Theme.link.opacity(0.35)) }
                    .foregroundStyle(Theme.link).pointerStyle(.link).help(url.absoluteString)
            } else {
                Text(text)
            }
        }
    }

    /// Read-only facts as "label: value" lines (username, member since).
    struct Facts<Content: View>: View {
        let content: Content
        init(@ViewBuilder _ content: () -> Content) { self.content = content() }
        var body: some View {
            VStack(spacing: 0) {
                Group(subviews: content) { rows in
                    ForEach(rows) { row in
                        if row.id != rows.first?.id { Hairline().padding(.vertical, 9) }
                        row
                    }
                }
            }
        }
    }

    struct Fact<Value: View>: View {
        let label: String
        let value: Value
        init(_ label: String, @ViewBuilder value: () -> Value) { self.label = label; self.value = value() }
        init(_ label: String, _ value: any KitText) where Value == Text { self.label = label; self.value = value.kitText }
        var body: some View {
            HStack(alignment: .firstTextBaseline, spacing: 16) {
                Text(label).foregroundStyle(Theme.ink2)
                Spacer(minLength: 0)
                value.font(.kitLabel).multilineTextAlignment(.trailing).textSelection(.enabled)
            }
            .accessibilityElement(children: .combine)
        }
    }

    // MARK: figures

    struct Stat: Identifiable {
        enum Tone { case normal, accent, danger }
        var id: String { label }
        /// What is counted ("Accounts").
        let label: String
        /// The figure ("12", "3.4 GB").
        let value: String
        /// A short line under it ("of 20 allowed").
        var detail: String?
        /// `.accent` draws attention to a figure that asks for something, `.danger` to a bad one.
        var tone = Tone.normal
    }

    /// Figures side by side for an overview: give it four or eight.
    struct Stats: View {
        let items: [Stat]
        let label: String
        init(_ items: [Stat], label: String = "") { self.items = items; self.label = label }

        var body: some View {
            ViewThatFits(in: .horizontal) {
                grid(4).frame(minWidth: 0, idealWidth: 500, maxWidth: .infinity)
                grid(2)
            }
            .animation(.easeOut(duration: 0.2), value: items.map(\.value))
            .accessibilityElement(children: .contain)
            .accessibilityLabel(label)
        }

        private func grid(_ columns: Int) -> some View {
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(minimum: 0), spacing: 8, alignment: .top), count: columns), spacing: 8) {
                ForEach(items) { item in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(item.label).font(.kitSmall).foregroundStyle(Theme.ink2)
                        Text(item.value)
                            .font(.system(size: 20, weight: .semibold)).monospacedDigit()
                            .foregroundStyle(item.tone == .accent ? Theme.link : item.tone == .danger ? Theme.dangerText : Theme.ink)
                            .contentTransition(.numericText())
                            .minimumScaleFactor(0.7)
                        Text(item.detail ?? " ").font(.kitSmall).foregroundStyle(Theme.ink2)
                    }
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .background(Theme.surface2, in: .rect(cornerRadius: Theme.radiusSmall))
                    .accessibilityElement(children: .combine)
                    .help(item.detail ?? "")
                }
            }
        }
    }
}
