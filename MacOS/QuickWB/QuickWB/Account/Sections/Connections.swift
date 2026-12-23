import AppKit
import SwiftUI

/// Connections (src/account/sections/connections.ts): letting an AI app or a coding agent make and edit the user's
/// boards through the server's MCP endpoint. Two ways in: an access token the user makes here and pastes into the agent,
/// and signing in from the app itself (OAuth), which is what Claude's custom connectors do.
///
/// A new token's secret is shown once, in the card that replaces the form, with the Claude Code command filled in with
/// it; the settings-file block reads it from QUICKWB_TOKEN instead, since such files are often committed. The secret is
/// never kept anywhere else and is gone when the card is closed or the section is left (leaving before it was copied
/// asks first). Revoking asks first and changes the list only after the server answered.
extension AccountSection {
    static var connections: AccountSection {
        AccountSection(id: "connections", label: "Connections", icon: .plug, group: .sharing) { ctx in ConnectionsSection(model: ConnectionsState(ctx)) }
    }
}

@MainActor @Observable final class ConnectionsState {
    /// The form or the new secret, above the list.
    enum Open: Equatable { case nothing, form, secret(AccessTokenCreated) }

    let ctx: SectionContext
    /// The server's MCP endpoint.
    let url: String

    let tokens: Kit.Loader<[AccessToken]>
    let status = Kit.Status()
    private(set) var open = Open.nothing

    var name = "" { didSet { if name != oldValue { nameProblem = ""; if open == .form { ctx.dirty("new-token", trimmedName != suggested) } } } }
    var scope = TokenScope.write
    private(set) var nameProblem = ""
    let formStatus = Kit.Status()
    let making = Kit.Work()
    @ObservationIgnored private var suggested = ""
    @ObservationIgnored private(set) var copied = false

    let apps: Kit.Loader<[OAuthGrant]>
    let appsStatus = Kit.Status()

    init(_ ctx: SectionContext) {
        self.ctx = ctx
        let api = ctx.api
        url = api.mcpUrl.absoluteString
        tokens = Kit.Loader(failed: ctx.failed) { ConnectionsModel.sortTokens(try await api.tokens.list()) }
        apps = Kit.Loader(failed: ctx.failed) { ConnectionsModel.sortApps(try await api.connectedApps.list()) }
        ctx.onLeave { [weak self] in self?.open = .nothing }
    }

    private var list: [AccessToken] { tokens.value ?? [] }
    var room: ConnectionsModel.TokenRoom { ConnectionsModel.tokenRoom(list.count) }
    var canMake: Bool { tokens.value != nil && !room.full && open == .nothing }
    /// An empty list has its own button; the header's would say the same twice.
    var showsHeaderButton: Bool { tokens.value?.isEmpty != true || open != .nothing }

    // MARK: a new token

    private var trimmedName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }

    func openForm() {
        guard canMake else { return }
        suggested = ConnectionsModel.suggestName(list)
        name = suggested
        scope = .write
        nameProblem = ""
        formStatus.say("")
        open = .form
    }

    func cancelForm() async { if await ctx.confirmDiscard() { closeSlot() } }

    private func closeSlot() {
        open = .nothing
        ctx.dirty("new-token", false)
    }

    func make() async {
        guard open == .form else { return }
        formStatus.say("")
        let checked: String
        switch ConnectionsModel.checkTokenName(name, list) {
        case .refused(let reason): return nameProblem = reason
        case .ok(let name): checked = name
        }
        do {
            let made = try await ctx.api.tokens.create(checked, scope)
            guard ctx.isMounted else { return }
            tokens.set(ConnectionsModel.sortTokens([made.token] + list.filter { $0.id != made.token.id }))
            copied = false
            open = .secret(made)
            // Until it is copied, leaving the card (Done, another section, Back, closing the window) asks first.
            ctx.dirty("new-token", true, ask: Self.closeWithoutCopying)
        } catch {
            if ctx.failed(error) || !ctx.isMounted { return }
            let failure = error as? ApiFailure
            if failure?.status == 400, failure?.message.localizedCaseInsensitiveContains("name") == true { nameProblem = Api.errorText(error) }
            else { formStatus.say(Api.errorText(error), .problem) }
            // Over the limit (made on another device meanwhile): the list catches up and the button says it is full.
            if failure?.status == 413 || failure?.status == 409 { await tokens.reload() }
        }
    }

    static let closeWithoutCopying = DiscardQuestion(
        title: "Close without copying?", message: "This token cannot be shown again. If you have not saved it, revoke it and make a new one.",
        confirmLabel: "Close", cancelLabel: "Keep it open", danger: false)

    /// Copying what carries the secret counts: the token itself or the command. Not the settings block, which holds only
    /// the name of the variable the token goes in.
    func secretCopied() {
        copied = true
        ctx.dirty("new-token", false)
    }

    /// Selecting the text and ⌘C count too, and leave no other trace than the pasteboard.
    func pasteboardChanged(_ text: String?) {
        if case .secret(let made) = open, !copied, text?.contains(made.secret) == true { secretCopied() }
    }

    func watchPasteboard(_ board: NSPasteboard = .general) async {
        var seen = board.changeCount
        while !Task.isCancelled, !copied {
            try? await Task.sleep(for: .milliseconds(250))
            guard board.changeCount != seen else { continue }
            seen = board.changeCount
            // Read only when it changes while this app is in front: what other apps copy is left alone.
            if NSApp.isActive { pasteboardChanged(board.string(forType: .string)) }
        }
    }

    func doneWithSecret() async {
        if copied { return closeSlot() }
        if await ctx.confirmDiscard(), ctx.isMounted { closeSlot() }
    }

    func revoke(_ token: AccessToken) async {
        let ok = await ctx.confirm(
            title: "Revoke \(token.name)?",
            message: "Any agent using this token loses access to your boards at once. This cannot be undone: to connect it again, make a new token.",
            confirmLabel: "Revoke token", danger: true)
        guard ok, ctx.isMounted, !work(token.id).busy else { return }
        status.say("")
        do {
            try await removing(token.id) { try await self.ctx.api.tokens.remove(token.id) }
        } catch {
            if ctx.failed(error) || !ctx.isMounted { return }
            // Already gone (revoked elsewhere, or by a password change): the list catches up.
            guard (error as? ApiFailure)?.status == 404 else { return status.say("Could not revoke \(token.name). \(Api.errorText(error))", .problem) }
        }
        guard ctx.isMounted else { return }
        tokens.set(list.filter { $0.id != token.id })
        status.say("Revoked \(token.name)", .ok)
    }

    @ObservationIgnored private var works: [String: Kit.Work] = [:]
    /// What the button of one row waits for: the request, not the question before it.
    func work(_ id: String) -> Kit.Work {
        if let work = works[id] { return work }
        let work = Kit.Work()
        works[id] = work
        return work
    }
    private func removing(_ id: String, _ remove: @escaping () async throws -> Void) async throws {
        let work = work(id)
        guard !work.busy else { throw CancellationError() }
        try await withCheckedThrowingContinuation { (done: CheckedContinuation<Void, Error>) in
            work.run {
                do { done.resume(returning: try await remove()) } catch { done.resume(throwing: error) }
            }
        }
    }

    // MARK: apps that signed in (OAuth)

    func disconnect(_ grant: OAuthGrant) async {
        let name = ConnectionsModel.appName(grant)
        let ok = await ctx.confirm(
            title: "Disconnect \(name)?", message: "It loses access to your boards at once. To use it again, connect it from the app and sign in here.",
            confirmLabel: "Disconnect", danger: true)
        guard ok, ctx.isMounted, !work(grant.id).busy else { return }
        appsStatus.say("")
        do {
            try await removing(grant.id) { try await self.ctx.api.connectedApps.remove(grant.id) }
        } catch {
            if ctx.failed(error) || !ctx.isMounted { return }
            guard (error as? ApiFailure)?.status == 404 else { return appsStatus.say("Could not disconnect \(name). \(Api.errorText(error))", .problem) }
        }
        guard ctx.isMounted else { return }
        apps.set((apps.value ?? []).filter { $0.id != grant.id })
        appsStatus.say("Disconnected \(name)", .ok)
    }
}

struct ConnectionsSection: View {
    @Bindable var model: ConnectionsState

    var body: some View {
        Kit.SectionHeader(
            title: "Connections",
            description: "Let Claude or a coding agent such as Claude Code make and edit your boards: diagrams, designs and notes. It never gets your password: an app signs in here and you choose what it may do, or you give an agent an access token.")
        switch model.open {
        case .nothing: EmptyView()
        case .form: form
        case .secret(let made): secret(made)
        }
        tokens
        apps
        ConnectClaudeCard(url: model.url)
        ConnectAgentCard(url: model.url)
        AbilitiesCard()
    }

    private func scopeBadge(_ scope: TokenScope) -> some View {
        Kit.Badge(ConnectionsModel.scopeLabel(scope), scope == .full ? .danger : scope == .write ? .accent : .neutral)
    }

    private var tokens: some View {
        Kit.Card(title: "Access tokens", flush: true) {
            Kit.LoaderView(model.tokens, problem: "Could not load your access tokens.") { tokens in
                if tokens.isEmpty {
                    Kit.EmptyState(
                        icon: .key, title: "No access tokens",
                        text: "Make one to connect a coding agent such as Claude Code. You choose whether it may change your boards or only read them."
                    ) {
                        if model.open == .nothing { Kit.Button("New token", kind: .primary, icon: .plus) { model.openForm() } }
                    }
                } else {
                    Kit.List("Access tokens") {
                        ForEach(tokens) { token in
                            Kit.Row(token.name, icon: .key, subtitle: ConnectionsModel.tokenFacts(token, Format.nowMs), meta: { scopeBadge(token.scope) }, trailing: {
                                Kit.Button("Revoke", kind: .quietDanger, small: true, busyLabel: "Revoking…", work: model.work(token.id)) { Task { await model.revoke(token) } }
                                    .accessibilityLabel("Revoke \(token.name)")
                            })
                        }
                    }
                    if !model.room.text.isEmpty {
                        Kit.Hairline()
                        Kit.Note(model.room.text).padding(.horizontal, Theme.pad).padding(.vertical, 12)
                    }
                }
            } skeleton: {
                Kit.Skeleton(rows: 2)
            }
        } actions: {
            Kit.InlineStatus(model.status)
            if model.showsHeaderButton {
                Kit.Button("New token", icon: .plus, small: true, disabled: !model.canMake) { model.openForm() }.accessibilityHint(model.room.text)
            }
        }
    }

    private var form: some View {
        Kit.Card(title: "New access token", description: "You see the token once, right after it is made.") {
            Kit.Field("Name", hint: "So you can tell your tokens apart: the agent or computer it is for.", error: model.nameProblem, narrow: true) {
                Kit.TextInput($model.name, maxLength: Contract.tokenNameMax, focus: true)
            }
            Kit.Field("Access", hint: ConnectionsModel.scopeHint(model.scope)) {
                Kit.Segmented("Access", options: [TokenScope.write, .read, .full].map { Kit.Option($0, ConnectionsModel.scopeLabel($0)) }, value: $model.scope)
            }
            Kit.CardFooter(model.formStatus) {
                Kit.Button("Cancel", kind: .quiet) { await model.cancelForm() }
                Kit.Button("Make token", kind: .primary, busyLabel: "Making token…", work: model.making) { await model.make() }
            }
        }
        .onSubmit { model.making.run(model.make) }
    }

    /// The one moment the secret is on screen: set off from the cards around it.
    private func secret(_ made: AccessTokenCreated) -> some View {
        Kit.Card(title: "\(made.token.name) is ready", description: "\(ConnectionsModel.scopeLabel(made.token.scope)). Paste it into your agent to connect.") {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                IconView(.warning, size: 12, weight: .semibold).foregroundStyle(Theme.accent)
                Text("Copy it now. You will not see this token again.").font(.system(size: 13, weight: .semibold))
            }
            .accessibilityElement(children: .combine)
            Group {
                Kit.CopyField("Access token", value: made.secret, hint: "Keep it out of shared files and chats: it works like a password to your boards.")
                SetupCommand(url: model.url, secret: made.secret)
            }
            .environment(\.kitCopied, model.secretCopied)
            SetupFile(url: model.url)
            Kit.CardFooter { Kit.Button("Done", kind: .primary) { await model.doneWithSecret() } }
        }
        .overlay { RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(Theme.accent.opacity(0.55)).allowsHitTesting(false) }
        .task { await model.watchPasteboard() }
    }

    private var apps: some View {
        Kit.Card(title: "Connected apps", description: "Apps you signed in to QuickWB from. The name is what the app calls itself.", flush: true) {
            Kit.LoaderView(model.apps, problem: "Could not load your connected apps.") { apps in
                if apps.isEmpty {
                    Kit.EmptyState(
                        icon: .plug, title: "No connected apps",
                        text: "An app that signs in to QuickWB, such as Claude with a custom connector, appears here once you allow it.")
                } else {
                    Kit.List("Connected apps") {
                        ForEach(apps) { app in
                            let name = ConnectionsModel.appName(app)
                            Kit.Row(name, icon: .plug, subtitle: ConnectionsModel.appFacts(app, Format.nowMs), meta: { scopeBadge(app.scope) }, trailing: {
                                Kit.Button("Disconnect", kind: .quietDanger, small: true, busyLabel: "Disconnecting…", work: model.work(app.id)) { Task { await model.disconnect(app) } }
                                    .accessibilityLabel("Disconnect \(name)")
                            })
                        }
                    }
                }
            } skeleton: {
                Kit.Skeleton(rows: 1)
            }
        } actions: {
            Kit.InlineStatus(model.appsStatus)
        }
    }
}

// MARK: how to connect

/// A value inside a sentence, in monospace.
private func code(_ text: String) -> Text { Text(verbatim: text).font(.system(size: 11.5, design: .monospaced)) }

private struct SetupCommand: View {
    let url: String
    /// nil: with a placeholder in its place.
    let secret: String?
    var body: some View {
        Kit.CopyBlock(
            "Claude Code", value: ConnectionsModel.claudeCommand(url, secret),
            hint: secret == nil ? Text("Run it in a terminal, with your token in place of \(code(ConnectionsModel.secretPlaceholder)).") : Text("Run it in a terminal."))
    }
}

/// Never the secret itself: such a file is often committed with the project.
private struct SetupFile: View {
    let url: String
    var body: some View {
        Kit.CopyBlock(
            "Settings file", value: ConnectionsModel.mcpJson(url),
            hint: Text("For agents set up with a file, such as .mcp.json in a project. It reads the token from \(code(ConnectionsModel.tokenEnv)): set that in your shell or your own settings, never in a file of the project."))
    }
}

/// A numbered step: what to do, then what to do it with.
private struct Step<Content: View>: View {
    let number: Int
    let text: any KitText
    let content: Content

    init(_ number: Int, _ text: any KitText, @ViewBuilder content: () -> Content = { EmptyView() }) {
        self.number = number
        self.text = text
        self.content = content()
    }

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Text("\(number)")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(Theme.ink2)
                .frame(width: 20, height: 20)
                .background(Theme.surface2, in: .circle)
                .overlay { Circle().strokeBorder(Theme.border).allowsHitTesting(false) }
                .accessibilityLabel("Step \(number)")
            VStack(alignment: .leading, spacing: 12) {
                text.kitText.lineSpacing(3).fixedSize(horizontal: false, vertical: true).frame(maxWidth: 560, alignment: .leading).padding(.top, 2)
                content
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .accessibilityElement(children: .contain)
    }
}

/// Apps that sign in instead: nothing to copy but the address.
private struct ConnectClaudeCard: View {
    let url: String
    var body: some View {
        Kit.Card(title: "Connect Claude", description: "Claude’s apps (web, desktop and phone) sign in to QuickWB instead of taking a token.") {
            Step(1, "In Claude, open Settings, then Connectors, and add a custom connector.")
            Step(2, "Paste this address as the server’s URL. Leave the client ID and secret empty.") { Kit.CopyField("Server address", value: url) }
            Step(3, "Choose Connect. Claude sends you to QuickWB: sign in and choose what it may do with your boards.")
            Kit.Note("It then appears under Connected apps, where you can disconnect it at any time. Other apps that connect to MCP servers through OAuth work the same way.")
        }
    }
}

/// The steps of the server's own how-to, with each value ready to copy.
private struct ConnectAgentCard: View {
    let url: String
    var body: some View {
        Kit.Card(title: "Connect a coding agent", description: "Claude Code and other agents that take a token.") {
            Step(1, "Make an access token above. Choose read only if the agent should only look, read and write to let it draw, full access only if it should also delete and share boards. Copy the token: it is shown once.")
            Step(2, "With Claude Code, one command adds this server and your token:") { SetupCommand(url: url, secret: nil) }
            Step(3, Text("Other agents: point them at this address (Model Context Protocol over HTTP) and have them send the header \(code("Authorization: Bearer \(ConnectionsModel.secretPlaceholder)")).")) {
                Kit.CopyField("Server address", value: url)
                SetupFile(url: url)
            }
            Kit.Note("Then start a new session of the agent and ask it to draw on a board. A token works until you revoke it.")
        }
    }
}

/// What an agent can do with a token or as a connected app, and what it cannot.
private struct AbilitiesCard: View {
    /// What a token or a connected app can never do, whatever its scope.
    private static let never = [
        "Change your organizations or who is in them", "Change your account, profile or password", "Spend money on AI with your key or an organization’s",
    ]
    private let tools = ConnectionsModel.toolTexts()

    var body: some View {
        Kit.Card(title: "What a connection allows", description: "A token or a connected app reaches your boards and the files on them, nothing else.") {
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 180), spacing: 24, alignment: .topLeading)], alignment: .leading, spacing: 16) {
                group("With read only", .eye, tools.filter { !$0.changes }.map(\.text))
                group("With read and write", .pencil, tools.filter { $0.changes && !$0.full }.map(\.text))
                group("Only with full access", .key, tools.filter(\.full).map(\.text))
                group("Never", .close, Self.never, never: true)
            }
            Kit.Note("Boards an agent changes are edited live: what it does appears at once in every window where the board is open, and is saved as it happens. While you have a token or a connected app that can change boards, all your boards work this way.")
            Kit.Note("Anyone who has one of your tokens can read your boards, change them if it is read and write, and delete or share them if it has full access, until you revoke it. Changing your password revokes every token and disconnects every app.")
        }
    }

    private func group(_ title: String, _ icon: Icon, _ items: [String], never: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).font(.system(size: 13, weight: .semibold)).accessibilityAddTraits(.isHeader)
            VStack(alignment: .leading, spacing: 6) {
                ForEach(items, id: \.self) { text in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        IconView(icon, size: 11).foregroundStyle(Theme.ink2).frame(width: 14)
                        Text(text).font(.kitSmall).foregroundStyle(never ? Theme.ink2 : Theme.ink).lineSpacing(1).fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(title)
    }
}
