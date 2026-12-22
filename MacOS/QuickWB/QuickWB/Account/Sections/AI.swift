import SwiftUI

/// AI (src/account/sections/ai.ts): the settings of Solve and of everything else that asks Claude. The API key, model,
/// effort and custom instructions are one form with a Save button, stored in the account the way a board stores them
/// (SolveSettingsStore, then the settings writer). The switches under it apply at once, like the quick switches in the
/// Solve bar's menu.
extension AccountSection {
    static var ai: AccountSection {
        AccountSection(id: "ai", label: "AI", icon: .solve) { ctx in AiSection(model: AiModel(ctx)) }
    }
}

@MainActor @Observable final class AiModel {
    struct Form: Equatable {
        var apiKey: String
        var model: String
        var effort: SolveEffort
        var instructions: String
    }

    let ctx: SectionContext
    var form: Form { didSet { sync() } }
    /// What the account has, to tell unsaved changes by.
    private(set) var base: Form
    let status = Kit.Status()
    let saving = Kit.Work()

    private(set) var options: SolveOptions
    let switched = Kit.Status()

    init(_ ctx: SectionContext) {
        self.ctx = ctx
        let stored = SolveSettingsStore.loadSolveSettings()
        let options = SolveTypes.solveOptions(stored)
        self.options = options
        let saved = Form(apiKey: stored.apiKey, model: stored.model, effort: options.effort, instructions: options.instructions)
        base = saved
        form = saved
        sourceChosen = KeySources.chosenOrg(stored)
        // The place is held only for a choice that was made: most people have nothing to choose.
        if sourceChosen != nil { (sources, showsOwnKey) = (.loading, false) }
        Task { await loadSources() }
    }

    var keyNote: String { base.apiKey.isEmpty ? "" : "Saved in your account: \(SolveSettingsStore.maskApiKey(base.apiKey))" }

    private func sync() { ctx.dirty("ai", form != base) }

    func save(removingKey: Bool = false) async {
        // The switches below are kept as they are.
        var next = SolveSettingsStore.loadSolveSettings()
        next.apiKey = removingKey ? "" : form.apiKey
        next.model = form.model
        next.effort = form.effort
        next.instructions = form.instructions
        next = SolveSettingsStore.saveSolveSettings(next)
        base = Form(apiKey: next.apiKey, model: form.model, effort: form.effort, instructions: SolveTypes.solveOptions(next).instructions)
        form = base
        status.say("Saving…")
        let ok = await ctx.settled()
        status.say(ok ? "Saved to your account." : Self.notSaved, ok ? .ok : .problem)
    }

    static let notSaved = "Not saved yet. It is kept and retried."

    // MARK: switches

    struct Switch: Identifiable {
        let id: WritableKeyPath<SolveOptions, Bool>
        let label: String
        let hint: String
        fileprivate let stored: WritableKeyPath<SolveSettings, Bool?>
    }

    static let switches = [
        Switch(id: \.showWork, label: "Show the work", hint: "The steps that lead to the answer, not only the answer.", stored: \.showWork),
        Switch(id: \.visuals, label: "Graphs and diagrams", hint: "Solve adds a graph or a drawing when it helps.", stored: \.visuals),
        Switch(id: \.annotate, label: "Write and draw on the board", hint: "Solve may put answers beside each problem and mark up what you highlighted.", stored: \.annotate),
        Switch(id: \.showThinking, label: "Show thinking", hint: "A summary of the model’s reasoning while it works.", stored: \.showThinking),
    ]

    func flip(_ which: Switch, _ on: Bool) async {
        options[keyPath: which.id] = on
        var next = SolveSettingsStore.loadSolveSettings()
        next[keyPath: which.stored] = on
        SolveSettingsStore.saveSolveSettings(next)
        await say(switched)
    }

    private func say(_ status: Kit.Status) async {
        status.say("Saving…")
        let ok = await ctx.settled()
        status.say(ok ? "Saved" : Self.notSaved, ok ? .ok : .problem)
    }

    // MARK: whose key

    /// An organization whose shared keys grant the user something, with their pool there.
    struct PooledOrg: Equatable, Sendable {
        let org: OrgSummary
        let pool: PoolStatus
    }

    /// The card "Whose key": one choice per organization the user is an active member of whose shared keys grant them
    /// anything. Hidden while loading, and for good when there is nothing to choose, unless the saved choice names an
    /// organization (its place is held, and one that is gone is said to be).
    enum Sources: Equatable {
        case hidden, loading
        case choice([PooledOrg])
    }
    private(set) var sources = Sources.hidden
    private(set) var source = KeySourceSetting.own
    private(set) var sourceHint = ""
    let sourceStatus = Kit.Status()
    /// Only what applies is on screen: the field for the own key folds away while an organization's keys are chosen.
    private(set) var showsOwnKey = true
    @ObservationIgnored private let sourceChosen: String?
    @ObservationIgnored private var stale = false

    static let ownHint = "Requests go from this Mac straight to Anthropic, billed to your key."
    static let staleHint = "The organization’s shared keys you chose are no longer available to you, so your own key is used."

    /// One that cannot be read is left out.
    private static func pooledOrgs(_ api: Api) async throws -> [PooledOrg] {
        let orgs = try await api.orgs.list().filter { $0.status == .active }
        return await withTaskGroup(of: (Int, PooledOrg?).self) { group in
            for (i, org) in orgs.enumerated() {
                group.addTask {
                    guard let pool = try? await api.keys.pool(org.id), pool.keys > 0 else { return (i, nil) }
                    return (i, PooledOrg(org: org, pool: pool))
                }
            }
            var found: [(Int, PooledOrg)] = []
            for await (i, one) in group { if let one { found.append((i, one)) } }
            return found.sorted { $0.0 < $1.0 }.map(\.1)
        }
    }

    private func loadSources() async {
        do {
            let offered = try await Self.pooledOrgs(ctx.api)
            guard ctx.isMounted else { return }
            stale = sourceChosen != nil && !offered.contains { $0.org.id == sourceChosen }
            // The organization's keys are no longer there: the own key stands in (KeySources), so show its field.
            if stale { showsOwnKey = true }
            guard !offered.isEmpty || stale else { return sources = .hidden }
            source = stale ? .own : sourceChosen.map(KeySourceSetting.org) ?? .own
            sourceHint = Self.hint(source, offered) ?? (stale ? Self.staleHint : Self.ownHint)
            sources = .choice(offered)
        } catch {
            guard ctx.isMounted, !ctx.failed(error) else { return }
            // Only the choice is missing: the own-key form below still works, so it stays on screen.
            sources = .hidden
            showsOwnKey = true
        }
    }

    var sourceOptions: [Kit.Option<KeySourceSetting>] {
        guard case .choice(let offered) = sources else { return [] }
        return [Kit.Option(.own, "My own key")] + offered.map { Kit.Option(.org($0.org.id), "\($0.org.name) (shared keys)") }
    }

    /// Choosing saves at once, like the switches.
    func choose(_ value: KeySourceSetting) async {
        guard value != source, case .choice(let offered) = sources else { return }
        source = value
        var next = SolveSettingsStore.loadSolveSettings()
        next.keySource = value
        SolveSettingsStore.saveSolveSettings(next)
        showsOwnKey = value == .own
        sourceHint = Self.hint(value, offered) ?? Self.ownHint
        await say(sourceStatus)
    }

    private static func hint(_ value: KeySourceSetting, _ offered: [PooledOrg]) -> String? {
        guard case .org(let id) = value else { return nil }
        return offered.first { $0.org.id == id }.map { poolHint($0.pool) }
    }

    nonisolated private static let toolNames: [(AiTool, String)] = [
        (.solve, "Solve"), (.handwriting, "handwriting to LaTeX"), (.annotate, "writing on the board"), (.figures, "LaTeX figures"),
    ]

    /// The hint under the choice: what an organization's keys leave today, and what it turned off for them.
    nonisolated static func poolHint(_ pool: PoolStatus) -> String {
        let off = toolNames.filter { !pool.tools.contains($0.0) }.map(\.1)
        let left = KeySources.poolLeftToday(pool)
        return off.isEmpty
            ? "\(left) Requests go through this QuickWB server and are paid from the organization’s keys."
            : "\(left) Turned off with these keys: \(off.joined(separator: ", "))."
    }
}

struct AiSection: View {
    @Bindable var model: AiModel

    private static let consoleKeys = "https://platform.claude.com/settings/keys"

    var body: some View {
        Kit.SectionHeader(
            title: "AI", description: "Claude answers Solve questions and turns handwriting into LaTeX. Choose the key it uses and how answers are made.")
        if model.sources != .hidden {
            Kit.Card(title: "Whose key", description: "Use your own Claude API key, or one of your organizations’ shared keys.") {
                if model.sources == .loading {
                    Kit.Skeleton(lines: 1)
                } else {
                    Kit.Field("Key used for AI", hint: model.sourceHint) {
                        Kit.Select(model.sourceOptions, value: Binding(get: { model.source }, set: { value in Task { await model.choose(value) } }))
                    }
                }
            } actions: {
                Kit.InlineStatus(model.sourceStatus)
            }
        }
        form
        Kit.Card(title: "Answers", description: "What Solve puts on the board. These apply at once.", flush: true) {
            Kit.List("Answers") {
                ForEach(AiModel.switches) { one in
                    Kit.SwitchRow(one.label, hint: one.hint, checked: model.options[keyPath: one.id]) { on in Task { await model.flip(one, on) } }
                }
            }
        } actions: {
            Kit.InlineStatus(model.switched)
        }
        Kit.Note(
            "What you highlight, your question and your custom instructions are sent to Anthropic’s Claude API. With your own key, requests go from this Mac straight to Anthropic and are billed to the key’s account.")
    }

    private var form: some View {
        Kit.Card(title: "Key and model") {
            if model.showsOwnKey {
                VStack(alignment: .leading, spacing: 8) {
                    Kit.Field(
                        "Claude API key",
                        hint: Text("Kept in your account, encrypted on the server. You make one in the \(Text("[Claude Console](\(Self.consoleKeys))").underline(pattern: .solid, color: Theme.link.opacity(0.35))).")
                    ) {
                        Kit.SecretInput($model.form.apiKey, what: "API key", placeholder: "sk-ant-…")
                    }
                    if !model.keyNote.isEmpty { Kit.Note(model.keyNote).textSelection(.enabled) }
                }
            }
            Kit.FieldRow {
                Kit.Field("Model") {
                    Kit.Select(SolveTypes.solveModels.map { Kit.Option($0.id, $0.hint.isEmpty ? $0.label : "\($0.label) — \($0.hint)") }, value: $model.form.model)
                }
                Kit.Field("Effort", hint: "Higher takes longer and uses more of your key.") {
                    Kit.Select(SolveTypes.solveEfforts.map { Kit.Option($0, $0.label) }, value: $model.form.effort)
                }
            }
            Kit.Field("Custom instructions", hint: "Sent with every question.", optional: true) {
                Kit.TextArea(
                    $model.form.instructions, placeholder: "For example: explain like I am 14, use SI units.", lines: 4, maxLength: SolveTypes.instructionsMaxChars)
            }
            Kit.CardFooter(model.status) {
                if !model.base.apiKey.isEmpty { Kit.Button("Remove key", kind: .quietDanger, disabled: model.saving.busy) { model.saving.run { await model.save(removingKey: true) } } }
                Kit.Button("Save", kind: .primary, work: model.saving) { await model.save() }
            }
        }
        .tint(Theme.link)
        .onSubmit { model.saving.run { await model.save() } }
    }
}
