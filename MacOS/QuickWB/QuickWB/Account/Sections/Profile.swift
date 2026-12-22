import AppKit
import SwiftUI
import UniformTypeIdentifiers

/// Profile (src/account/sections/profile.ts): the picture and name other people see, the username, when the account was
/// made and how much of its storage is used.
extension AccountSection {
    static var profile: AccountSection {
        AccountSection(id: "profile", label: "Profile", icon: .user) { ctx in ProfileSection(model: ProfileModel(ctx)) }
    }
}

@MainActor @Observable final class ProfileModel {
    let ctx: SectionContext

    // The picture. It is chosen in a file dialog, dropped anywhere on the page or pasted, then cropped here before
    // anything is sent.
    private(set) var editor: PictureEditor?
    private(set) var pictureProblem = ""
    let pictureStatus = Kit.Status()
    /// A picture is held over the page.
    private(set) var dropping = false
    @ObservationIgnored private var reading = 0

    // The display name: saved with its own button.
    var name: String { didSet { if name != oldValue { nameProblem = ""; markName() } } }
    private(set) var nameProblem = ""
    let nameStatus = Kit.Status()
    let savingName = Kit.Work()

    let profile: Kit.Loader<Profile>

    init(_ ctx: SectionContext) {
        self.ctx = ctx
        name = ctx.user.displayName
        let api = ctx.api
        profile = Kit.Loader(failed: ctx.failed) { try await api.profile.get() }
        ctx.fileDrop = SectionContext.FileDrop(
            targeted: { [weak self] in self?.dropping = $0 }, take: { [weak self] in self?.takeDropped($0) },
            paste: { [weak self] in self?.takePasted($0) }, canPaste: { Self.pictureURL($0) != nil || Self.pictureType($0) != nil })
        // Asked once; the facts and the storage card both wait for it.
        Task { await profile.reload() }
    }

    // MARK: the picture

    func take(_ url: URL) { read { try await PictureFile.readPicture(url) } }
    func take(_ data: Data) { read { try await PictureFile.readPicture(data) } }

    private func read(_ load: @escaping () async throws -> PictureFile) {
        // The one that is being saved is finished first.
        if editor?.saving.busy == true { return }
        pictureProblem = ""
        pictureStatus.say("")
        reading += 1
        let mine = reading
        Task {
            do {
                let picture = try await load()
                // Another one was chosen meanwhile, or the section was left.
                if mine == reading, ctx.isMounted { edit(picture) }
            } catch {
                if mine == reading { pictureProblem = (error as? PictureFile.Problem)?.message ?? "That picture could not be opened." }
            }
        }
    }

    private func edit(_ picture: PictureFile) {
        editor = PictureEditor(picture, onCancel: { [weak self] in self?.closeEditor() }) { [weak self] image in
            guard let self else { return "" }
            do {
                ctx.setUser(try await ctx.api.profile.setAvatar(image.data, image.mime))
            } catch {
                return ctx.failed(error) ? "" : Api.errorText(error)
            }
            closeEditor()
            pictureStatus.say("Picture saved", .ok)
            return ""
        }
        ctx.dirty("picture", true)
        // Escape closes the editor, not the page.
        ctx.onEscape = { [weak self] in self?.editor?.cancel() }
    }

    private func closeEditor() {
        editor = nil
        ctx.onEscape = nil
        ctx.dirty("picture", false)
    }

    func removePicture() async {
        pictureProblem = ""
        do {
            ctx.setUser(try await ctx.api.profile.removeAvatar())
            pictureStatus.say("Picture removed", .ok)
        } catch {
            if !ctx.failed(error) { pictureProblem = Api.errorText(error) }
        }
    }

    func choosePicture() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.image]
        panel.message = "Choose a picture"
        panel.prompt = "Choose"
        let done: (NSApplication.ModalResponse) -> Void = { [weak self] answer in
            if answer == .OK, let url = panel.url { self?.take(url) }
        }
        if let window = ctx.window.nsWindow { panel.beginSheetModal(for: window, completionHandler: done) } else { panel.begin(completionHandler: done) }
    }

    /// The first picture among what was dropped, else the first file (which then says that it is none).
    private func takeDropped(_ providers: [NSItemProvider]) {
        dropping = false
        func isPicture(_ p: NSItemProvider) -> Bool { p.hasItemConformingToTypeIdentifier(UTType.image.identifier) }
        Task {
            var files: [URL] = []
            for provider in providers where provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
                if let url = await Self.fileURL(provider) { files.append(url) }
            }
            if let file = files.first(where: { UTType(filenameExtension: $0.pathExtension)?.conforms(to: .image) == true }) ?? files.first { return take(file) }
            // A picture out of a browser or Photos comes without a file.
            if let provider = providers.first(where: isPicture), let data = await Self.pictureData(provider) { return take(data) }
            pictureProblem = "That picture could not be opened."
        }
    }

    private static func fileURL(_ provider: NSItemProvider) async -> URL? {
        await withCheckedContinuation { done in
            _ = provider.loadDataRepresentation(for: .fileURL) { data, _ in done.resume(returning: data.flatMap { URL(dataRepresentation: $0, relativeTo: nil) }) }
        }
    }

    private static func pictureData(_ provider: NSItemProvider) async -> Data? {
        await withCheckedContinuation { done in
            _ = provider.loadDataRepresentation(for: .image) { data, _ in done.resume(returning: data) }
        }
    }

    nonisolated static func pictureURL(_ board: NSPasteboard) -> URL? {
        let found = board.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true, .urlReadingContentsConformToTypes: [UTType.image.identifier]])
        return (found as? [URL])?.first
    }
    nonisolated static func pictureType(_ board: NSPasteboard) -> NSPasteboard.PasteboardType? {
        // The best one first: a copied photo is there as PNG and as TIFF.
        let types = board.types ?? []
        return [.png, .init(UTType.jpeg.identifier), .init(UTType.heic.identifier), .init(UTType.webP.identifier), .tiff].first(where: types.contains)
            ?? types.first { UTType($0.rawValue)?.conforms(to: .image) == true }
    }

    func takePasted(_ board: NSPasteboard) {
        if let url = Self.pictureURL(board) { take(url) } else if let type = Self.pictureType(board), let data = board.data(forType: type) { take(data) }
    }

    // MARK: the name

    var typedName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
    var nameChanged: Bool { typedName != ctx.user.displayName }
    private func markName() { ctx.dirty("display-name", nameChanged) }

    func saveName() async {
        guard nameChanged else { return }
        nameProblem = ""
        do {
            let user = try await ctx.api.profile.update(displayName: typedName)
            ctx.setUser(user)
            name = user.displayName
            nameStatus.say("Saved", .ok)
        } catch {
            if !ctx.failed(error) { nameProblem = Api.errorText(error) }
        }
        markName()
    }

    // MARK: facts and storage

    var memberSince: String? {
        if let p = profile.value {
            let day = Format.formatDay(p.createdAt)
            return day.isEmpty ? "Unknown" : day
        }
        return profile.error == nil ? nil : "Unknown"
    }

    struct Storage: Equatable {
        /// "182 MB"
        var used: String
        /// " of 2 GB used", " used"
        var rest: String
        /// "9%"; "" without a limit.
        var percent: String
        var meter: (value: Double, max: Double)?
        var note: String
        static func == (a: Storage, b: Storage) -> Bool {
            a.used == b.used && a.rest == b.rest && a.percent == b.percent && a.note == b.note && a.meter?.value == b.meter?.value && a.meter?.max == b.meter?.max
        }
    }

    nonisolated static func storage(_ p: Profile) -> Storage {
        let use = Format.usage(p.storageBytes, p.quotaBytes)
        let limited = use.ratio != nil
        let advice: String
        if p.quotaBytes == 0 {
            advice = " Your account has no storage, so boards cannot be saved: ask an admin of this server for a limit."
        } else {
            switch use.level {
            case .full: advice = " Your storage is full: new files and changes may be refused until you delete boards or files."
            case .near: advice = " You are close to your limit."
            case .ok: advice = ""
            }
        }
        let boards = p.boards == 0
            ? "You own no boards yet. Boards you own count here, with the pictures and files on them."
            : "\(Format.count(p.boards, "board", "boards")) you own, with the pictures and files on them."
        return Storage(
            used: Format.formatBytes(p.storageBytes), rest: limited ? " of \(Format.formatBytes(p.quotaBytes)) used" : " used", percent: use.percent,
            // A limit of 0 shows full: nothing fits.
            meter: limited ? (p.quotaBytes <= 0 ? (1, 1) : (p.storageBytes, p.quotaBytes)) : nil, note: boards + advice)
    }
}

struct ProfileSection: View {
    @Bindable var model: ProfileModel

    private var user: User { model.ctx.user }

    var body: some View {
        Kit.SectionHeader(title: "Profile", description: "How you appear to the people you share boards with.")
        picture
        name
        Kit.Card(title: "Account details") {
            Kit.Facts {
                Kit.Fact("Username") {
                    HStack(spacing: 8) {
                        Text(user.username)
                        if user.role == .admin { Kit.Badge("Admin", .strong) }
                    }
                }
                Kit.Fact("Member since") { Text(model.memberSince ?? "…").foregroundStyle(model.memberSince == nil ? Theme.ink3 : Theme.ink) }
            }
            Kit.Note("You sign in with your username, and people use it to share boards with you. It cannot be changed.")
        }
        Kit.Card(title: "Storage") {
            Kit.LoaderView(model.profile, problem: "Could not load how much storage you use.") { StorageView(storage: ProfileModel.storage($0)) } skeleton: { Kit.Skeleton(lines: 2) }
        }
    }

    private var picture: some View {
        Kit.Card(title: "Picture", description: "Shown beside your name on boards you share.") {
            if let editor = model.editor {
                PictureEditorView(editor: editor).id(ObjectIdentifier(editor))
            } else {
                HStack(spacing: 20) {
                    AvatarView(user, url: model.ctx.api.avatarUrl(user), size: 88)
                    VStack(alignment: .leading, spacing: 12) {
                        Kit.Note("Drop a picture here, paste one, or choose a file. You can move and zoom it before it is saved.")
                        HStack(spacing: 8) {
                            Kit.Button(user.avatar > 0 ? "Change picture" : "Choose a picture") { model.choosePicture() }
                            if user.avatar > 0 { Kit.Button("Remove", kind: .quietDanger) { await model.removePicture() } }
                            Kit.InlineStatus(model.pictureStatus)
                        }
                    }
                }
            }
            Kit.ErrorLine(model.pictureProblem)
        }
        // A picture is held over the page: this is where it lands.
        .overlay { if model.dropping { RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(Theme.accent, lineWidth: 1.5).allowsHitTesting(false) } }
        .background { if model.dropping { RoundedRectangle(cornerRadius: Theme.radius + 3).fill(Theme.accent.opacity(0.24)).padding(-3) } }
        .animation(.easeOut(duration: 0.12), value: model.dropping)
    }

    private var name: some View {
        Kit.Card(title: "Name") {
            Kit.Field(
                "Display name",
                hint: "What other people see instead of your username. Up to \(Contract.displayNameMax) characters; leave it empty to show \(user.username).",
                error: model.nameProblem, narrow: true
            ) {
                Kit.TextInput($model.name, placeholder: user.username, maxLength: Contract.displayNameMax, contentType: .name)
            }
            // The name as it is typed, the way lists of people show it.
            HStack(spacing: 14) {
                Text("How others see you").font(.kitSmall).foregroundStyle(Theme.ink2)
                Kit.Person(shown, url: model.ctx.api.avatarUrl(user))
                    .padding(.vertical, 5).padding(.leading, 5).padding(.trailing, 14)
                    .background(Theme.surface2, in: .capsule)
                    .overlay { Capsule().strokeBorder(Theme.border).allowsHitTesting(false) }
            }
            Kit.CardFooter(model.nameStatus) {
                Kit.Button("Save name", kind: .primary, disabled: !model.nameChanged, busyLabel: "Saving…", work: model.savingName) { await model.saveName() }
            }
        }
        .onSubmit { model.savingName.run(model.saveName) }
    }

    private var shown: User {
        var shown = user
        shown.displayName = model.typedName
        return shown
    }
}

private struct StorageView: View {
    let storage: ProfileModel.Storage

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline) {
                Text("\(Text(storage.used).fontWeight(.semibold).foregroundStyle(Theme.ink))\(storage.rest)").monospacedDigit().foregroundStyle(Theme.ink2)
                Spacer(minLength: 12)
                Text(storage.percent).font(.kitSmall).monospacedDigit().foregroundStyle(Theme.ink2)
            }
            if let meter = storage.meter { Kit.Meter("Storage used", value: meter.value, max: meter.max, text: storage.used + storage.rest) }
            Kit.Note(storage.note).padding(.top, 2)
        }
    }
}
