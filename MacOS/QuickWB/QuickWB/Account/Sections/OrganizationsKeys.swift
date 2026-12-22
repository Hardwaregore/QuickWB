import Foundation
import Observation

extension SectionContext {
    /// What to say about a failed request, or nil when it was dealt with.
    func failText(_ error: Error) -> String? { failed(error) ? nil : Api.errorText(error) }
}

/// The fields of the forms below, to put the cursor in the first one that needs another look.
enum OrgKeyField: Hashable {
    case label, secret, limit(SpendWindow)
    static func firstProblem(label: String = "", secret: String = "", _ limits: OrgKeysModel.LimitErrors = [:]) -> OrgKeyField? {
        if !label.isEmpty { return .label }
        if !secret.isEmpty { return .secret }
        return SpendWindow.allCases.first { limits[$0] != nil }.map(OrgKeyField.limit)
    }
}

/// The "Shared API keys" tab of an organization, without its views (src/account/sections/org-keys.ts).
///
/// Every active member sees what they can still spend here over all keys (the pool), the keys that grant them
/// something, and can share a key of their own. The person who shared a key manages it on a page of its own inside the
/// tab: on / off, name and default limits, replacing the key, each member's switch and limits (saved row by row), and
/// deleting it. An admin of the organization who did not share a key may only delete it.
///
/// A key is sent once and never comes back: only its last four characters do. What is typed here is kept in memory
/// until it was sent or the tab is left, and nowhere else.
@MainActor @Observable final class OrgKeys {
    struct Answer {
        var keys: [PooledKey]
        var pool: PoolStatus
    }

    let ctx: SectionContext
    let orgId: String
    /// An admin of the organization: may delete every key.
    let manages: Bool
    let answer: Kit.Loader<Answer>
    let status = Kit.Status()
    @ObservationIgnored private(set) lazy var share = OrgShareKey(self)
    /// The key whose own page is open.
    private(set) var page: OrgKeyPage?
    @ObservationIgnored private var disposed = false

    init(_ ctx: SectionContext, orgId: String, manages: Bool) {
        self.ctx = ctx
        self.orgId = orgId
        self.manages = manages
        let api = ctx.api
        answer = Kit.Loader(failed: ctx.failed) {
            let (keys, pool) = try await api.keys.list(orgId)
            return Answer(keys: keys, pool: pool)
        }
        Task { await answer.reload() }
    }

    func dispose() {
        disposed = true
        share.reset()
        page?.dispose()
        page = nil
    }

    /// "Shared by you", "Shared by Ada".
    static func owned(_ key: PooledKey) -> String { key.mine ? "Shared by you" : "Shared by \(OrgLogic.nameOf(key.owner))" }

    fileprivate func shared(_ key: PooledKey) async {
        status.say("“\(key.label)” is shared. The key cannot be shown again.", .ok, stay: true)
        await answer.reload()
    }

    func setEnabled(_ key: PooledKey, _ on: Bool) async {
        status.say("Saving…")
        do {
            let next = try await ctx.api.keys.update(orgId, key.id, enabled: on)
            status.say(on ? "“\(next.label)” is on." : "“\(next.label)” is off.", .ok)
            await answer.reload()
        } catch {
            if let text = ctx.failText(error) { status.say("Not changed. \(text)", .problem) }
        }
    }

    /// Deletes a key once its name was typed. `said` and `work` belong to the button that asked.
    func remove(_ key: PooledKey, _ said: Kit.Status, _ work: Kit.Work? = nil) async {
        let whose = key.mine ? "" : " It was shared by \(OrgLogic.nameOf(key.owner))."
        let ok = await ctx.confirm(
            title: "Delete “\(key.label)”?", message: "Members can no longer use it, and what was spent with it is forgotten.\(whose) This cannot be undone.",
            confirmLabel: "Delete key", danger: true, typed: key.label)
        guard ok, !disposed else { return }
        await (work ?? Kit.Work()).during { [self] in
            do {
                try await ctx.api.keys.remove(orgId, key.id)
                closePage()
                status.say("“\(key.label)” is deleted.", .ok, stay: true)
                await answer.reload()
            } catch {
                // Already gone: the list catches up.
                if (error as? ApiFailure)?.status == 404 {
                    closePage()
                    await answer.reload()
                } else if let text = ctx.failText(error) {
                    said.say("Not deleted. \(text)", .problem)
                }
            }
        }
    }

    // MARK: a key's own page

    func open(_ key: PooledKey) async {
        guard await ctx.confirmDiscard(), !disposed else { return }
        if share.isOpen { share.close() }
        page?.dispose()
        page = OrgKeyPage(self, answer.value?.keys.first { $0.id == key.id } ?? key)
    }

    func leavePage() async {
        guard await ctx.confirmDiscard(), !disposed, page != nil else { return }
        closePage()
        await answer.reload()
    }

    private func closePage() {
        page?.dispose()
        page = nil
    }

    fileprivate func changed(_ key: PooledKey) {
        guard var now = answer.value, let at = now.keys.firstIndex(where: { $0.id == key.id }) else { return }
        now.keys[at] = key
        answer.set(now)
    }
}

// MARK: - sharing a key

@MainActor @Observable final class OrgShareKey {
    @ObservationIgnored private weak var keys: OrgKeys?
    private let ctx: SectionContext
    private let orgId: String
    private(set) var isOpen = false
    var label = "" { didSet { if label != oldValue { labelProblem = ""; sync() } } }
    var secret = "" { didSet { if secret != oldValue { secretProblem = ""; sync() } } }
    private(set) var limits = OrgKeysModel.LimitTexts()
    private(set) var labelProblem = ""
    private(set) var secretProblem = ""
    private(set) var limitProblems: OrgKeysModel.LimitErrors = [:]
    let status = Kit.Status()
    let sharing = Kit.Work()

    init(_ keys: OrgKeys) {
        self.keys = keys
        ctx = keys.ctx
        orgId = keys.orgId
    }

    private static let dirtyKey = "org-keys-share"
    private func sync() { ctx.dirty(Self.dirtyKey, !label.isEmpty || !secret.isEmpty || !limits.isBlank) }

    func type(_ w: SpendWindow, _ text: String) {
        guard limits[w] != text else { return }
        limits[w] = text
        limitProblems[w] = nil
        sync()
    }

    func open() { isOpen = true }
    func close() {
        reset()
        isOpen = false
    }

    func reset() {
        label = ""
        secret = ""
        limits = .init()
        labelProblem = ""
        secretProblem = ""
        limitProblems = [:]
        status.say("")
        ctx.dirty(Self.dirtyKey, false)
    }

    func submit() async {
        status.say("")
        labelProblem = OrgKeysModel.labelProblem(label)
        secretProblem = OrgKeysModel.apiKeyProblem(secret)
        let read = OrgKeysModel.readLimits(limits, true)
        limitProblems = read.errors
        guard labelProblem.isEmpty, secretProblem.isEmpty, case .value(let amounts) = read else { return }
        do {
            let key = try await ctx.api.keys.add(orgId, label: OrgText.trim(label), apiKey: OrgText.trim(secret), limits: amounts)
            close()
            await keys?.shared(key)
        } catch {
            if let text = ctx.failText(error) { status.say(text, .problem) }
        }
    }
}

// MARK: - a key's own page (the person who shared it)

@MainActor @Observable final class OrgKeyPage: Identifiable {
    @ObservationIgnored private weak var keys: OrgKeys?
    let ctx: SectionContext
    let orgId: String
    private(set) var key: PooledKey
    @ObservationIgnored private var dirtyKeys: Set<String> = []

    // On / off.
    private var flips: [Bool] = []
    let overviewStatus = Kit.Status()

    // Name and default limits.
    var label: String { didSet { if label != oldValue { labelProblem = ""; syncEdit() } } }
    private(set) var limits: OrgKeysModel.LimitTexts
    private(set) var labelProblem = ""
    private(set) var limitProblems: OrgKeysModel.LimitErrors = [:]
    let editStatus = Kit.Status()
    let saving = Kit.Work()

    // People.
    private(set) var people: Kit.Loader<[OrgGrantRow]>!
    var query = ""

    // Replacing and deleting.
    var secret = "" { didSet { if secret != oldValue { secretProblem = ""; dirty("org-keys-replace", !secret.isEmpty) } } }
    private(set) var secretProblem = ""
    /// Changes when the typed key was sent: the field starts hidden again.
    private(set) var secretRound = 0
    let replaceStatus = Kit.Status()
    let replacing = Kit.Work()
    let deleteStatus = Kit.Status()
    let deleting = Kit.Work()

    init(_ keys: OrgKeys, _ key: PooledKey) {
        self.keys = keys
        self.key = key
        let ctx = keys.ctx, orgId = keys.orgId
        self.ctx = ctx
        self.orgId = orgId
        label = key.label
        limits = OrgKeysModel.limitTexts(key.limits)
        people = Kit.Loader(failed: ctx.failed) { [weak self] in
            let grants = OrgKeysModel.sortGrants(try await ctx.api.keys.grants(orgId, key.id), ctx.user.id)
            guard let self else { return [] }
            for row in people.value ?? [] { row.forget() }
            return grants.map { OrgGrantRow(self, $0) }
        }
        Task { await people.reload() }
    }

    nonisolated var id: ObjectIdentifier { ObjectIdentifier(self) }
    func back() async { await keys?.leavePage() }

    func dispose() {
        secret = ""
        for k in dirtyKeys { ctx.dirty(k, false) }
        for row in people.value ?? [] { row.forget() }
    }

    private func dirty(_ k: String, _ on: Bool) {
        if on { dirtyKeys.insert(k) } else { dirtyKeys.remove(k) }
        ctx.dirty(k, on)
    }

    private func updated(_ next: PooledKey) {
        key = next
        keys?.changed(next)
    }

    /// Spending of everyone can have moved after a change to one person; the list's answer carries it.
    fileprivate func refreshTotals() async {
        // A failure leaves the totals as they were; the next visit shows them.
        if let next = try? await ctx.api.keys.list(orgId).keys.first(where: { $0.id == key.id }) { updated(next) }
    }

    // MARK: on and off

    /// The switch as shown: also while its change is on the way.
    var isOn: Bool { flips.last ?? key.enabled }

    func setEnabled(_ on: Bool) async {
        flips.append(on)
        overviewStatus.say("Saving…")
        do {
            let next = try await ctx.api.keys.update(orgId, key.id, enabled: on)
            flips.removeFirst()
            updated(next)
            overviewStatus.say(on ? "Turned on" : "Turned off", .ok)
        } catch {
            flips.removeFirst()
            if let text = ctx.failText(error) { overviewStatus.say("Not changed. \(text)", .problem) }
        }
    }

    // MARK: name and default limits

    var editChanged: Bool {
        if OrgText.trim(label) != key.label { return true }
        guard case .value(let amounts) = OrgKeysModel.readLimits(limits, true) else { return true }
        return amounts != key.limits
    }
    private func syncEdit() { dirty("org-keys-edit", editChanged) }

    func type(_ w: SpendWindow, _ text: String) {
        guard limits[w] != text else { return }
        limits[w] = text
        limitProblems[w] = nil
        syncEdit()
    }

    func save() async {
        guard editChanged else { return }
        labelProblem = OrgKeysModel.labelProblem(label)
        let read = OrgKeysModel.readLimits(limits, true)
        limitProblems = read.errors
        guard labelProblem.isEmpty, case .value(let amounts) = read else { return }
        let name = OrgText.trim(label)
        do {
            let next = try await ctx.api.keys.update(orgId, key.id, label: name != key.label ? name : nil, limits: amounts != key.limits ? amounts : nil)
            updated(next)
            label = next.label
            limits = OrgKeysModel.limitTexts(next.limits)
            limitProblems = [:]
            editStatus.say("Saved", .ok)
            // Rows on "Key defaults" now mean the new amounts.
            await people.reload()
        } catch {
            if let text = ctx.failText(error) { editStatus.say(text, .problem) }
        }
        syncEdit()
    }

    // MARK: replacing and deleting

    var mayReplace: Bool { !OrgText.trim(secret).isEmpty }

    func replace() async {
        guard mayReplace else { return }
        secretProblem = OrgKeysModel.apiKeyProblem(secret)
        guard secretProblem.isEmpty else { return }
        do {
            let next = try await ctx.api.keys.update(orgId, key.id, apiKey: OrgText.trim(secret))
            secret = ""
            secretRound += 1
            updated(next)
            replaceStatus.say("Replaced. \(OrgKeysModel.hintText(next.hint)).", .ok, stay: true)
        } catch {
            if let text = ctx.failText(error) { replaceStatus.say(text, .problem) }
        }
    }

    func delete() async { await keys?.remove(key, deleteStatus, deleting) }
}

// MARK: - a member's row on a key's page

@MainActor @Observable final class OrgGrantRow: Identifiable {
    @ObservationIgnored private weak var page: OrgKeyPage?
    private(set) var grant: KeyGrant
    private(set) var draft: OrgKeysModel.GrantDraft
    private(set) var problems: OrgKeysModel.LimitErrors = [:]
    var isOpen = false
    private var flips: [Bool] = []
    let isMe: Bool
    let status = Kit.Status()
    let editStatus = Kit.Status()
    let saving = Kit.Work()
    /// One request at a time per member: a switch flipped while limits are saved waits for them.
    @ObservationIgnored private let write = OrgWrites()

    init(_ page: OrgKeyPage, _ grant: KeyGrant) {
        self.page = page
        self.grant = grant
        draft = OrgKeysModel.draftOf(grant)
        isMe = grant.user.id == page.ctx.user.id
    }

    nonisolated var id: ObjectIdentifier { ObjectIdentifier(self) }
    private var dirtyKey: String { "org-keys-grant-\(grant.user.id)" }
    /// "you" or their name.
    var who: String { isMe ? "you" : OrgLogic.nameOf(grant.user) }
    /// The key's own limits, which "Key defaults" means.
    var defaults: SpendLimits { page?.key.limits ?? OrgKeysModel.limitsFrom([:]) }
    var changed: Bool { OrgKeysModel.draftChanged(draft, grant) }

    private func sync() { page?.ctx.dirty(dirtyKey, changed) }
    fileprivate func forget() { page?.ctx.dirty(dirtyKey, false) }

    // MARK: on and off

    var isOn: Bool { flips.last ?? grant.enabled }

    func setEnabled(_ on: Bool) async {
        guard let page else { return }
        flips.append(on)
        status.say("Saving…")
        do {
            try await write { [self] in
                let next = try await page.ctx.api.keys.setGrant(page.orgId, page.key.id, grant.user.id, enabled: on, limits: grant.custom ? grant.limits : nil)
                grant = next
                draft.enabled = next.enabled
            }
            flips.removeFirst()
            status.say("Saved", .ok)
            await page.refreshTotals()
        } catch {
            // Back to what the server has.
            flips.removeFirst()
            if let text = page.ctx.failText(error) { status.say("Not changed. \(text)", .problem) }
        }
    }

    // MARK: limits

    func setMode(_ mode: OrgKeysModel.LimitMode) {
        draft = OrgKeysModel.updateDraft(draft, .mode(mode, defaults: defaults))
        problems = [:]
        sync()
    }

    func type(_ w: SpendWindow, _ text: String) {
        guard draft.texts[w] != text else { return }
        draft = OrgKeysModel.updateDraft(draft, .text(w, text))
        problems[w] = nil
        sync()
    }

    private func reset() {
        draft = OrgKeysModel.draftOf(grant)
        problems = [:]
        editStatus.say("")
        sync()
    }

    func cancel() {
        reset()
        isOpen = false
    }

    func save() async {
        guard let page, changed else { return }
        let read = OrgKeysModel.readDraft(draft)
        problems = read.errors
        guard case .value(let change) = read else { return }
        do {
            try await write { [self] in
                grant = try await page.ctx.api.keys.setGrant(page.orgId, page.key.id, grant.user.id, enabled: grant.enabled, limits: change.limits)
            }
            reset()
            editStatus.say("Saved", .ok)
            await page.refreshTotals()
        } catch {
            if let text = page.ctx.failText(error) { editStatus.say(text, .problem) }
        }
        sync()
    }
}
