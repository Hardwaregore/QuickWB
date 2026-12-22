import AppKit
import SwiftUI

/// The "Shared API keys" tab (src/account/sections/org-keys.ts): what the reader can spend, the keys, and, in place of
/// both, the page of a key the reader shared.
struct OrgKeysTab: View {
    let keys: OrgKeys

    var body: some View {
        if let page = keys.page {
            OrgKeyPageView(page: page).id(page.id)
        } else {
            Kit.LoaderView(keys.answer, problem: "Could not load the shared keys.") { answer in
                VStack(alignment: .leading, spacing: 16) {
                    OrgPoolCard(pool: answer.pool, anyKey: !answer.keys.isEmpty)
                    OrgKeysCard(keys: keys, list: OrgKeysModel.sortKeys(answer.keys))
                }
            } skeleton: {
                VStack(alignment: .leading, spacing: 16) {
                    Kit.Card(title: "What you can spend") { Kit.Skeleton(lines: 3) }
                    Kit.Card(title: "Shared keys", flush: true) { Kit.Skeleton(rows: 3) }
                }
            }
        }
    }
}

// MARK: what the reader can spend

private struct OrgPoolCard: View {
    let pool: PoolStatus
    let anyKey: Bool

    var body: some View {
        let state = OrgKeysModel.poolState(pool)
        Kit.Card(
            title: "What you can spend",
            description: state == .noKeys
                ? nil : "What is left for you on \(pool.keys == 1 ? "the one key" : "the \(pool.keys) keys") that give you something, counted over rolling periods."
        ) {
            if state == .noKeys {
                Kit.EmptyState(
                    icon: .key, title: anyKey ? "No shared key covers you" : "Nothing to spend yet",
                    text: anyKey
                        ? "The keys shared here are off, or give you nothing. The person who shared a key decides who can use it and how much."
                        : "When someone in this organization shares a Claude API key, what you may spend with it shows here.")
            } else {
                HStack(alignment: .top, spacing: 24) { ForEach(OrgKeysModel.poolWindows(pool.limits, pool.spent), content: window) }
                if state == .usedUp { Kit.Note("You have used what you may spend for now. It frees up as older requests drop out of the period.") }
            }
            tools
        } actions: {
            switch state {
            case .ready: Kit.Badge("Available", .accent)
            case .usedUp: Kit.Badge("Limit reached", .danger)
            case .noKeys, .noTools: Kit.Badge("Not available")
            }
        }
    }

    private func window(_ w: OrgKeysModel.WindowView) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(w.label).font(.kitSmall).foregroundStyle(Theme.ink2)
            Text(w.headline).font(.system(size: 20, weight: .semibold)).monospacedDigit().lineLimit(1).minimumScaleFactor(0.6)
            if let limit = w.limitCents, limit > 0 {
                Kit.Meter("Spent in the \(w.label.lowercased())", value: w.spentMicros, max: OrgKeysModel.centsToMicros(limit), text: w.detail)
            } else {
                // No meter without a limit: the lines under it stay level with their neighbours'.
                Spacer().frame(height: 6)
            }
            Text(w.detail).font(.kitSmall).foregroundStyle(Theme.ink2).monospacedDigit()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private var tools: some View {
        if pool.tools.isEmpty {
            Kit.Note("This organization has turned off every AI tool for you, so its shared keys cannot be used.")
        } else {
            let title = Text("AI tools you can use here").font(.kitSmall).foregroundStyle(Theme.ink2)
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 12) { title; badges(pool.tools[...]) }
                VStack(alignment: .leading, spacing: 6) { title; badges(pool.tools[...]) }
                VStack(alignment: .leading, spacing: 6) { title; badges(pool.tools.prefix(2)); badges(pool.tools.dropFirst(2)) }
            }
            .accessibilityElement(children: .combine)
        }
    }

    private func badges(_ tools: ArraySlice<AiTool>) -> some View {
        HStack(spacing: 6) { ForEach(tools, id: \.self) { Kit.Badge(OrgKeysModel.toolLabel($0)) } }
    }
}

// MARK: the keys

private struct OrgKeysCard: View {
    let keys: OrgKeys
    let list: [PooledKey]

    var body: some View {
        Kit.Card(
            title: "Shared keys",
            description: "Requests made with a shared key go through this server, which counts what each one costs against the limits. A key cannot be read back by anyone once it is saved.",
            flush: true
        ) {
            if keys.share.isOpen {
                OrgShareForm(share: keys.share)
                if !list.isEmpty { Kit.Hairline() }
            }
            if !list.isEmpty {
                Kit.List("Shared keys") { ForEach(list) { row($0) } }
            } else if !keys.share.isOpen {
                Kit.EmptyState(
                    icon: .key, title: "No shared keys yet",
                    text: "Share a Claude API key so that members can use AI on this organization’s boards without a key of their own. You decide how much each person may spend."
                ) { Kit.Button("Share a key", kind: .primary, icon: .plus) { keys.share.open() } }
            }
        } actions: {
            Kit.InlineStatus(keys.status)
            if !keys.share.isOpen, !list.isEmpty { Kit.Button("Share a key", icon: .plus, small: true) { keys.share.open() } }
        }
    }

    @ViewBuilder private func row(_ key: PooledKey) -> some View {
        let state = OrgKeysModel.keyState(key)
        // A key's name wraps rather than being cut: two keys may only differ at the end.
        let row = Kit.Row(wrap: true, menu: key.mine || keys.manages ? Kit.RowMenu("Actions for \(key.label)") { entries(key) } : nil) {
            VStack(alignment: .leading, spacing: 3) {
                Text(key.label).font(.kitLabel)
                Group {
                    HStack(spacing: 6) {
                        AvatarView(id: key.owner.id, name: OrgLogic.nameOf(key.owner), url: key.owner.avatar > 0 ? keys.ctx.api.avatarUrl(key.owner) : nil, size: 18, decorative: true)
                        Text("\(OrgKeys.owned(key)) · \(Text(OrgKeysModel.hintText(key.hint)).font(.system(size: 11, design: .monospaced)))")
                    }
                    Text("\(OrgKeysModel.grantSummary(key)). \(OrgKeysModel.spentSummary(key.you.spent)).")
                    if key.mine, let total = key.total { Text("\(OrgKeysModel.spentSummary(total, "Everyone")).") }
                }
                .font(.kitSmall).foregroundStyle(Theme.ink2).monospacedDigit()
            }
        } meta: {
            if state == .off { Kit.Badge("Off", .danger) } else if state != .active { Kit.Badge("Not for you") }
        } leading: {
            IconView(.key, size: 15)
        }
        if key.mine { row.onOpen { Task { await keys.open(key) } } } else { row }
    }

    private func entries(_ key: PooledKey) -> [MenuEntry] {
        var out: [MenuEntry] = []
        if key.mine {
            out.append(.item("Manage", icon: .settings) { Task { await keys.open(key) } })
            out.append(.item(key.enabled ? "Turn off" : "Turn on", icon: key.enabled ? .lock : .unlock) { Task { await keys.setEnabled(key, !key.enabled) } })
            out.append(.separator)
        }
        out.append(.item("Delete key…", icon: .trash, danger: true) { Task { await keys.remove(key, keys.status) } })
        return out
    }
}

private let neverAgain = "After it is saved, nobody can see this key again, you included: only its last four characters are shown."

private struct OrgShareForm: View {
    @Bindable var share: OrgShareKey
    @FocusState private var at: OrgKeyField?

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("Share a key").font(.kitCardTitle).accessibilityAddTraits(.isHeader)
            Kit.Field("Name", hint: "So that members can tell keys apart.", error: share.labelProblem, narrow: true) {
                Kit.TextInput($share.label, placeholder: "Maths club key", focus: true).focused($at, equals: .label)
            }
            Kit.Field("Claude API key", hint: neverAgain, error: share.secretProblem) { 
                Kit.SecretInput($share.secret, what: "API key", placeholder: "sk-ant-…").focused($at, equals: .secret)
            }
            OrgLimitGroup(
                title: "Default limits per person",
                explain: "What each member can spend with this key unless you give them their own limit. All three apply at once; 0 lets nobody use it until you give someone their own limit.",
                texts: share.limits, problems: share.limitProblems, required: true, at: $at, type: share.type)
            Kit.Note("You can change the limits, turn the key off or delete it at any time.")
            Kit.CardFooter(share.status) {
                Kit.Button("Cancel", kind: .quiet) { share.close() }
                Kit.Button("Share key", kind: .primary, busyLabel: "Sharing…", work: share.sharing, action: submit)
            }
        }
        .environment(\.kitFlush, false)
        .padding(.horizontal, Theme.pad)
        .padding(.vertical, 16)
        .onSubmit { share.sharing.run(submit) }
    }

    private func submit() async {
        await share.submit()
        at = .firstProblem(label: share.labelProblem, secret: share.secretProblem, share.limitProblems) ?? at
    }
}

// MARK: money

/// Three money fields: per day, per week and per month. `required`: all three need an amount; otherwise an empty one
/// is no limit.
private struct OrgLimitFields: View {
    let texts: OrgKeysModel.LimitTexts
    let problems: OrgKeysModel.LimitErrors
    let required: Bool
    let at: FocusState<OrgKeyField?>.Binding
    let type: (SpendWindow, String) -> Void

    var body: some View {
        Kit.FieldRow {
            ForEach(SpendWindow.allCases, id: \.self) { w in
                Kit.Field(w.limitLabel, error: problems[w] ?? "") {
                    DollarInput(text: Binding(get: { texts[w] }, set: { type(w, $0) }), placeholder: required ? "" : "No limit", label: w.limitLabel)
                        .focused(at, equals: .limit(w))
                }
            }
        }
    }

    /// What is typed is read when it is saved, with a sentence for each amount that cannot be read.
    private struct DollarInput: View {
        @Binding var text: String
        let placeholder: String
        let label: String
        @FocusState private var focused: Bool

        var body: some View {
            HStack(spacing: 5) {
                Text("$").foregroundStyle(Theme.ink2).accessibilityHidden(true)
                TextField("", text: $text)
                    .textFieldStyle(.plain)
                    .font(.kitBody)
                    .monospacedDigit()
                    .focused($focused)
                    .background(alignment: .leading) {
                        if text.isEmpty { Text(placeholder).foregroundStyle(Theme.ink3).allowsHitTesting(false).accessibilityHidden(true) }
                    }
                    .accessibilityLabel(label)
                    .accessibilityHint("In dollars")
            }
            .padding(.horizontal, 9)
            .modifier(Kit.InputBox(focused: focused))
        }
    }
}

private struct OrgLimitGroup: View {
    let title: String
    let explain: String
    let texts: OrgKeysModel.LimitTexts
    let problems: OrgKeysModel.LimitErrors
    let required: Bool
    let at: FocusState<OrgKeyField?>.Binding
    let type: (SpendWindow, String) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                Text(title).font(.kitLabel)
                Kit.Note(explain)
            }
            OrgLimitFields(texts: texts, problems: problems, required: required, at: at, type: type)
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(title)
    }
}

// MARK: - a key's own page

private struct OrgKeyPageView: View {
    @Bindable var page: OrgKeyPage
    @FocusState private var at: OrgKeyField?

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            SwiftUI.Button { Task { await page.back() } } label: {
                HStack(spacing: 4) {
                    IconView(.chevronLeft, size: 11, weight: .semibold)
                    Text("All shared keys")
                }
            }
            .buttonStyle(.kitQuiet(small: true))
            .padding(.leading, -8)
            .padding(.vertical, -4)
            .background(ScrollHere())
            overview
            edit
            people
            replace
            Kit.Card(title: "Delete this key", danger: true) {
                Kit.Note("Members can no longer use it, and what was spent with it is forgotten. The key itself still works at Anthropic: revoke it in the Claude Console if you no longer need it.")
                Kit.CardFooter(page.deleteStatus) {
                    Kit.Button("Delete key", kind: .danger, busyLabel: "Deleting…", work: page.deleting) { Task { await page.delete() } }
                }
            }
        }
    }

    private var overview: some View {
        let key = page.key, day = Format.formatDay(key.createdAt)
        return Kit.Card(title: key.label, description: "Shared by you\(day.isEmpty ? "" : " on \(day)"). \(OrgKeysModel.hintText(key.hint)).") {
            Kit.SwitchRow(
                "Members can use this key", hint: "When it is off, nobody can use it, you included. Its limits and spending are kept.", checked: page.isOn
            ) { on in Task { await page.setEnabled(on) } }
            Kit.Hairline()
            VStack(alignment: .leading, spacing: 10) {
                Text("Spent with it by everyone").font(.kitLabel)
                if let total = key.total { OrgSpentFacts(spent: total, prefix: "") } else { Kit.Note("Not known.") }
            }
        } actions: {
            Kit.InlineStatus(page.overviewStatus)
        }
    }

    private var edit: some View {
        Kit.Card(title: "Name and default limits") {
            Kit.Field("Name", error: page.labelProblem, narrow: true) { Kit.TextInput($page.label).focused($at, equals: .label) }
            OrgLimitGroup(
                title: "Default limits per person",
                explain: "What each member can spend with this key unless you give them their own limit below. 0 lets nobody use it without a limit of their own.",
                texts: page.limits, problems: page.limitProblems, required: true, at: $at, type: page.type)
            Kit.CardFooter(page.editStatus) {
                Kit.Button("Save", kind: .primary, disabled: !page.editChanged, busyLabel: "Saving…", work: page.saving, action: save)
            }
        }
        .onSubmit { page.saving.run(save) }
    }

    private func save() async {
        await page.save()
        at = .firstProblem(label: page.labelProblem, page.limitProblems) ?? at
    }

    private func replaceKey() async {
        await page.replace()
        at = .firstProblem(secret: page.secretProblem) ?? at
    }

    private var people: some View {
        Kit.Card(
            title: "People",
            description: "Everyone in the organization may use the key within its default limits. Turn someone off, or give them limits of their own; each row is saved by itself.",
            flush: true
        ) {
            Kit.LoaderView(page.people, problem: "Could not load who may use this key.") { rows in
                if rows.isEmpty {
                    Kit.EmptyState(icon: .people, title: "Nobody to give it to yet", text: "When people join the organization, they are listed here.")
                } else {
                    list(rows)
                }
            } skeleton: {
                Kit.Skeleton(rows: 3)
            }
        }
    }

    private func list(_ rows: [OrgGrantRow]) -> some View {
        let filters = rows.count >= OrgKeysModel.filterFrom
        let found = Set(OrgKeysModel.filterGrants(rows.map(\.grant), filters ? page.query : "").map(\.user.id))
        return VStack(alignment: .leading, spacing: 0) {
            if filters {
                Kit.Field("Find a person", hideLabel: true) { Kit.TextInput($page.query, placeholder: "Find a person") }
                    .padding(.horizontal, Theme.pad).padding(.vertical, 12)
                Kit.Hairline()
            }
            if found.isEmpty {
                Kit.Note("No one matches “\(OrgText.trim(page.query))”.").padding(.horizontal, Theme.pad).padding(.vertical, 14)
            } else {
                Kit.List("Who may use this key") { ForEach(rows.filter { found.contains($0.grant.user.id) }) { OrgGrantRowView(row: $0, page: page) } }
            }
            if rows.count == 1 {
                Kit.Hairline()
                Kit.Note("When people join the organization, they are listed here.").padding(.horizontal, Theme.pad).padding(.vertical, 12)
            }
        }
    }

    private var replace: some View {
        Kit.Card(title: "Replace the key") {
            Kit.Field(
                "New Claude API key",
                hint: "For when you made a new key in the Claude Console. The old one is forgotten at once; the name, limits and spending stay. \(neverAgain)",
                error: page.secretProblem
            ) { Kit.SecretInput($page.secret, what: "new API key", placeholder: "sk-ant-…").focused($at, equals: .secret).id(page.secretRound) }
            Kit.CardFooter(page.replaceStatus) {
                Kit.Button("Replace key", kind: .primary, disabled: !page.mayReplace, busyLabel: "Replacing…", work: page.replacing, action: replaceKey)
            }
        }
        .onSubmit { page.replacing.run(replaceKey) }
    }
}

/// Scrolls to where it is when it appears: the page takes the place of a list that may have been scrolled down.
private struct ScrollHere: NSViewRepresentable {
    func makeNSView(context: Context) -> NSView { Marker() }
    func updateNSView(_ view: NSView, context: Context) {}
    private final class Marker: NSView {
        override func viewDidMoveToWindow() {
            guard window != nil else { return }
            DispatchQueue.main.async { [weak self] in self.map { _ = $0.scrollToVisible($0.bounds.insetBy(dx: 0, dy: -16)) } }
        }
    }
}

private struct OrgSpentFacts: View {
    let spent: Spend
    /// "Spent, " before the period where no heading says it.
    let prefix: String
    var body: some View {
        Kit.Facts {
            ForEach(SpendWindow.allCases, id: \.self) { w in
                Kit.Fact(prefix.isEmpty ? w.label : prefix + w.label.lowercased(), Text(OrgKeysModel.formatMicros(spent[w])).monospacedDigit())
            }
        }
    }
}

private struct OrgGrantRowView: View {
    @Bindable var row: OrgGrantRow
    @FocusState private var at: OrgKeyField?
    let page: OrgKeyPage

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Kit.Row {
                VStack(alignment: .leading, spacing: 4) {
                    Kit.Person(row.grant.user, url: page.ctx.api.avatarUrl(row.grant.user), detail: row.isMe ? "You" : nil)
                    if !row.status.text.isEmpty { Kit.InlineStatus(row.status).padding(.leading, 40) }
                }
            } meta: {
                HStack(spacing: 6) {
                    if !row.grant.enabled { Kit.Badge("Off", .danger) }
                    if row.grant.custom { Kit.Badge("Own limits", .accent) } else { Kit.Badge("Key defaults") }
                }
                Text("\(OrgKeysModel.formatMicros(row.grant.spent.month)) in 30 days").frame(minWidth: 108, alignment: .trailing)
            } trailing: {
                SwiftUI.Button { withAnimation(.easeOut(duration: 0.15)) { row.isOpen.toggle() } } label: {
                    HStack(spacing: 5) {
                        Text("Limits")
                        IconView(.chevronDown, size: 10, weight: .semibold).rotationEffect(.degrees(row.isOpen ? 180 : 0))
                    }
                }
                .buttonStyle(.kitQuiet(small: true))
                .accessibilityLabel("Limits for \(row.who)")
                .accessibilityValue(row.isOpen ? "Expanded" : "Collapsed")
                Kit.SwitchButton(row.isMe ? "Let yourself use this key" : "Let \(row.who) use this key", checked: row.isOn) { on in Task { await row.setEnabled(on) } }
            }
            if row.isOpen { editor }
        }
    }

    private var editor: some View {
        VStack(alignment: .leading, spacing: 16) {
            Kit.Field("Limits") {
                Kit.Segmented(
                    "Limits for \(row.who)", options: [Kit.Option(OrgKeysModel.LimitMode.default, "Key defaults"), Kit.Option(.own, "Own limits")],
                    value: Binding(get: { row.draft.mode }, set: { if $0 != row.draft.mode { row.setMode($0) } }))
            }
            if row.draft.mode == .own {
                VStack(alignment: .leading, spacing: 8) {
                    OrgLimitFields(texts: row.draft.texts, problems: row.problems, required: false, at: $at, type: row.type)
                    Kit.Note("Leave a period empty for no limit in it.")
                }
            } else {
                Kit.Note("The key’s defaults: \(OrgKeysModel.describeLimitsInline(row.defaults)).")
            }
            OrgSpentFacts(spent: row.grant.spent, prefix: "Spent, ")
            Kit.CardFooter(row.editStatus) {
                Kit.Button("Cancel", kind: .quiet) { withAnimation(.easeOut(duration: 0.15)) { row.cancel() } }
                Kit.Button("Save", kind: .primary, disabled: !row.changed, busyLabel: "Saving…", work: row.saving, action: save)
            }
        }
        .environment(\.kitFlush, false)
        .padding(16)
        .overlay { RoundedRectangle(cornerRadius: Theme.radiusSmall).strokeBorder(Theme.border).allowsHitTesting(false) }
        .padding(.horizontal, Theme.pad)
        .padding(.top, 4)
        .padding(.bottom, Theme.pad)
        .onSubmit { row.saving.run(save) }
    }

    private func save() async {
        await row.save()
        at = .firstProblem(row.problems) ?? at
    }
}
