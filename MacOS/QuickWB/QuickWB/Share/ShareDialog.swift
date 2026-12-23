import AppKit
import SwiftUI

/// The Share dialog of a board (src/collab/sharedialog.ts and its parts; ShareModel has the behaviour).
///
/// Someone who may manage the board (its owner; an organization's admins) sees who has access and changes it: People,
/// Links and Organization. Everyone else sees who owns the board, what they can do with it and how they got access, and
/// can leave it when they were added to it directly. A link guest (no account) never gets this dialog. On an open board
/// the foot also has the board's Export button (`onExport`): Export is reached through Share.
struct ShareDialog: View {
    let model: ShareModel
    /// The most the part that scrolls may take.
    var maxHeight: CGFloat = 560
    var onExport: (() -> Void)?
    let close: () -> Void
    @State private var height: CGFloat = 0

    static let id = "share"

    /// Opens the dialog in `window`; returns when it is closed. It is only there once: asked again while it is open, this
    /// returns at once.
    /// - `onChanged`: after anything that changed who can open the board.
    /// - `onLeft`: the user gave up their own access (Leave); the dialog has closed.
    /// - `onExport`: present on an open board: "Export PNG / PDF…" closes the dialog and calls this.
    @MainActor static func open(
        window: WindowModel, api: Api, boardId: String, boardName: String, me: User, onChanged: @escaping () -> Void = {},
        onLeft: @escaping () -> Void = {}, onExport: (() -> Void)? = nil
    ) async {
        guard !window.modals.contains(where: { $0.name == id }) else { return }
        let model = ShareModel(window: window, api: api, boardId: boardId, boardName: boardName, me: me, onChanged: onChanged)
        let room = (window.nsWindow?.contentView?.bounds.height).map { max(240, $0 - 190) } ?? 560
        var after: (() -> Void)?
        await withCheckedContinuation { (closed: CheckedContinuation<Void, Never>) in
            let handle = window.present(id, onClosed: { closed.resume() }) { handle in
                ShareDialog(
                    model: model, maxHeight: room,
                    onExport: onExport.map { export in {
                        after = export
                        handle.close()
                    } },
                    close: { handle.close() })
            }
            model.onLeft = {
                after = onLeft
                handle.close()
            }
        }
        after?()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(model.title)
                .font(.system(size: 15, weight: .semibold)).lineLimit(2).accessibilityAddTraits(.isHeader)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 20).padding(.vertical, 14)
            Kit.Hairline()
            if !model.notice.isEmpty { LiveNotice(text: model.notice) }
            ScrollView {
                content
                    .padding(.horizontal, 20)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
            }
            .scrollBounceBehavior(.basedOnSize)
            .frame(height: min(max(height, 132), maxHeight))
            Kit.Hairline()
            HStack(spacing: 12) {
                if let onExport { Kit.Button("Export PNG / PDF…", icon: .export) { onExport() } }
                Kit.InlineStatus(model.status).frame(maxWidth: .infinity, alignment: .leading)
                // Return is the username field's: it only means Done elsewhere.
                Kit.Button("Done") { close() }.keyboardShortcut(.cancelAction)
            }
            .padding(.horizontal, 20).padding(.vertical, 12)
        }
        .frame(width: 560)
        .font(.kitBody)
        .foregroundStyle(Theme.ink)
        .tint(Theme.accent)
        .task { if model.board == nil { await model.load() } }
    }

    @ViewBuilder private var content: some View {
        if model.board == nil {
            if model.loadError.isEmpty {
                Kit.Skeleton(rows: 3).padding(.vertical, 20).accessibilityLabel("Loading who has access…")
            } else {
                Kit.ErrorState(title: "Could not load who has access.", text: model.loadError) { await model.load() }.padding(.vertical, 20)
            }
        } else if model.manages {
            VStack(alignment: .leading, spacing: 0) {
                SharePeople(model: model).padding(.vertical, 16)
                Kit.Hairline()
                ShareLinks(model: model).padding(.vertical, 16)
                if model.showsMove || model.showsExceptions {
                    Kit.Hairline()
                    ShareOrganization(model: model).padding(.vertical, 16)
                }
                Kit.Hairline()
                Kit.Note("Removing someone or deleting a link stops their access at once, also for anyone who has the board open.")
                    .padding(.top, 14).padding(.bottom, 18)
            }
        } else {
            ShareMemberView(model: model)
        }
    }
}

/// "This board is shared now, so it saves live for everyone on it."
private struct LiveNotice: View {
    let text: String
    var body: some View {
        Text(text)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 12).padding(.vertical, 9)
            .background(Theme.accentWash, in: .rect(cornerRadius: Theme.radiusSmall))
            .padding(.horizontal, 20).padding(.top, 12)
            .onAppear { AccessibilityNotification.Announcement(text).post() }
    }
}

private struct Heading: View {
    let text: String
    init(_ text: String) { self.text = text }
    var body: some View { Text(text).font(.system(size: 13, weight: .semibold)).accessibilityAddTraits(.isHeader) }
}

/// Why something cannot be done here.
private struct Unavailable: View {
    let text: String
    init(_ text: String) { self.text = text }
    var body: some View {
        Text(text).font(.kitSmall).lineSpacing(2)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 12).padding(.vertical, 10)
            .background(Theme.surface2, in: .rect(cornerRadius: Theme.radiusSmall))
    }
}

private let roleChoices = ShareLogic.roleOptions.map { Kit.Option($0, ShareLogic.roleLabel($0)) }

// MARK: people

private struct SharePeople: View {
    @Bindable var model: ShareModel

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Heading(model.peopleHeading)
            if model.sharesOutside { invite } else { Unavailable(model.peopleUnavailable) }
            Kit.List("People with access") {
                if let owner = model.board?.owner {
                    Kit.Row {
                        HStack(spacing: 8) {
                            Kit.Person(owner, url: model.api.avatarUrl(owner))
                            if owner.id == model.me.id { Kit.Badge("You") }
                        }
                    } trailing: {
                        Text("Owner").foregroundStyle(Theme.ink2).padding(.trailing, 10)
                    }
                }
                ForEach(model.members) { MemberRow(model: model, member: $0) }
            }
        }
    }

    private var invite: some View {
        VStack(alignment: .leading, spacing: 6) {
            Kit.Field("Invite someone by username", error: model.inviteError) {
                HStack(spacing: 8) {
                    Kit.TextInput($model.inviteText, placeholder: "Username", maxLength: 40, focus: true)
                    Kit.Select(roleChoices, value: $model.inviteRole, label: "What they can do").frame(width: 116, alignment: .leading)
                    Kit.Button("Invite", kind: .primary, disabled: !ShareLogic.canInvite(model.invite), busyLabel: "Inviting…", work: model.inviting) { await model.sendInvite() }
                }
            }
            // The rows below stay where they are while names are looked up.
            ZStack(alignment: .leading) {
                SwiftUI.Color.clear.frame(height: 24)
                LookupLine(model: model)
            }
        }
        .onSubmit { model.inviting.run(model.sendInvite) }
    }
}

/// Who the name in the field belongs to.
private struct LookupLine: View {
    let model: ShareModel

    var body: some View {
        let note = ShareLogic.inviteNote(model.invite)
        Group {
            switch note {
            case nil: EmptyView()
            case .quiet(let text)?: Text(text).foregroundStyle(Theme.ink2)
            case .problem(let text)?: Text(text).foregroundStyle(Theme.dangerText)
            case .person(let user, let text)?:
                HStack(spacing: 8) {
                    AvatarView(user, url: model.api.avatarUrl(user), size: 24, decorative: true)
                    Text(ShareLogic.nameOf(user)).fontWeight(.medium)
                    Text(text).foregroundStyle(Theme.ink2)
                }
                .lineLimit(1)
                .accessibilityElement(children: .combine)
            }
        }
        .font(.kitSmall)
        .onChange(of: note) { _, note in
            switch note {
            case .problem(let text)?: AccessibilityNotification.Announcement(text).post()
            case .person(let user, let text)?: AccessibilityNotification.Announcement("\(ShareLogic.nameOf(user)), \(text)").post()
            default: break
            }
        }
    }
}

private struct MemberRow: View {
    let model: ShareModel
    let member: BoardMember

    var body: some View {
        let name = ShareLogic.nameOf(member.user), busy = model.busyMembers.contains(member.id)
        Kit.Row {
            HStack(spacing: 8) {
                Kit.Person(member.user, url: model.api.avatarUrl(member.user))
                if member.user.id == model.me.id { Kit.Badge("You") }
                if model.paused.contains(member.id) { Kit.Badge("Paused", .danger) }
            }
        } trailing: {
            Kit.Select(
                roleChoices, value: Binding(get: { member.role }, set: { role in Task { await model.setRole(member.id, role) } }), label: "What \(name) can do")
                .frame(width: 116, alignment: .trailing)
                .disabled(busy)
            Kit.IconButton("Remove \(name)", icon: .close, size: 11) { Task { await model.removeMember(member.id) } }
                .disabled(busy)
                .padding(.trailing, -6)
        }
    }
}

// MARK: links

private struct ShareLinks: View {
    @Bindable var model: ShareModel

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Heading(model.linksHeading)
            if model.sharesOutside { Kit.Note(model.linksNote) } else { Unavailable(model.linksUnavailable) }
            if !model.links.isEmpty {
                Kit.List("Share links") { ForEach(model.links) { LinkRow(model: model, link: $0) } }
            } else if model.sharesOutside {
                Kit.Note("No links yet. A link lets anyone who has it open the board, with or without an account.")
            }
            if model.sharesOutside {
                HStack(spacing: 8) {
                    Kit.Select(roleChoices, value: $model.linkRole, label: "What people with the new link can do").frame(width: 116, alignment: .leading)
                    Kit.Button("Create link", icon: .plus, busyLabel: "Creating…", work: model.creating) { await model.createLink() }
                }
            }
        }
    }
}

private struct LinkRow: View {
    let model: ShareModel
    let link: BoardLink

    var body: some View {
        let title = ShareLogic.linkTitle(link.role), busy = model.busyLinks.contains(link.id), paused = !model.sharesOutside
        Kit.Row(subtitle: model.linkDetail(link)) {
            HStack(spacing: 8) {
                Text(title).foregroundStyle(paused ? Theme.ink2 : Theme.ink)
                if paused { Kit.Badge("Paused", .danger) }
            }
        } trailing: {
            CopyLinkButton(url: model.linkUrl(link), what: title).disabled(busy)
            Kit.IconButton("Delete link", icon: .trash, size: 12) { Task { await model.deleteLink(link.id) } }
                .accessibilityLabel("Delete link: \(title.lowercased())")
                .disabled(busy)
                .padding(.trailing, -6)
        } leading: {
            IconView(link.role == .editor ? .pencil : .eye, size: 14)
                .frame(width: 30, height: 30)
                .background(Theme.surface2, in: .rect(cornerRadius: 8))
        }
        .modifier(ShowsNew(isNew: model.newLink == link.id))
    }
}

/// Brings a link that was just made into view.
private struct ShowsNew: ViewModifier {
    let isNew: Bool
    @State private var anchor = ViewAnchor()
    func body(content: Content) -> some View {
        content.background(ViewAnchorSetter(anchor: anchor)).task {
            guard isNew else { return }
            // Once it is laid out.
            try? await Task.sleep(for: .milliseconds(30))
            guard let view = anchor.view else { return }
            view.scrollToVisible(view.bounds.insetBy(dx: 0, dy: -12))
        }
    }
}

/// "Copy link", which says "Copied" for two seconds.
private struct CopyLinkButton: View {
    let url: String
    let what: String
    @State private var copied = 0

    var body: some View {
        Button {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(url, forType: .string)
            copied += 1
            AccessibilityNotification.Announcement("Link copied.").post()
        } label: {
            // Both labels take part in the layout, so the button keeps its width.
            ZStack {
                label("Copy link", .copy).opacity(copied > 0 ? 0 : 1)
                label("Copied", .check).opacity(copied > 0 ? 1 : 0)
            }
        }
        .buttonStyle(.kit())
        .help(url)
        .accessibilityLabel("Copy link: \(what.lowercased())")
        .task(id: copied) {
            guard copied > 0 else { return }
            try? await Task.sleep(for: .seconds(2))
            if !Task.isCancelled { copied = 0 }
        }
    }

    private func label(_ text: String, _ icon: Icon) -> some View {
        HStack(spacing: 5) {
            IconView(icon, size: 11, weight: .medium)
            Text(text)
        }
    }
}

enum DeleteLinkAnswer { case cancel, removeMembers, keepMembers }

/// Asks before a link is deleted, and whether the people who joined through it keep their access.
struct DeleteLinkDialog: View {
    let joined: Int
    let finish: (DeleteLinkAnswer) -> Void
    @State private var keep = false

    private let message = "It stops working at once, also for anyone who has the board open through it."

    var body: some View {
        if joined > 0 {
            Kit.Dialog(title: "Delete this link?", message: message) {
                VStack(alignment: .leading, spacing: 8) {
                    Text("\(ShareLogic.people(joined)) joined through this link").font(.kitLabel).accessibilityHidden(true)
                    Picker("\(ShareLogic.people(joined)) joined through this link", selection: $keep) {
                        Text("Remove the \(ShareLogic.people(joined)) who joined through it").tag(false)
                        Text("Let \(joined == 1 ? "them" : "them all") keep their access").tag(true)
                    }
                    .pickerStyle(.radioGroup)
                    .labelsHidden()
                }
            } buttons: {
                buttons
            }
        } else {
            Kit.Dialog(title: "Delete this link?", message: message, buttons: { buttons })
        }
    }

    @ViewBuilder private var buttons: some View {
        Kit.Button("Cancel") { finish(.cancel) }.keyboardShortcut(.cancelAction)
        Kit.Button("Delete link", kind: .danger) { finish(keep ? .keepMembers : .removeMembers) }.keyboardShortcut(.defaultAction)
    }
}

// MARK: organization

private struct ShareOrganization: View {
    @Bindable var model: ShareModel

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Heading("Organization")
            whereText.fixedSize(horizontal: false, vertical: true)
            if model.showsMove { move }
            if model.showsExceptions { exceptions.padding(.top, 8) }
        }
    }

    private var whereText: Text {
        guard let org = model.board?.org else { return Text("This is a personal board.") }
        let name = Text(verbatim: org.name).fontWeight(.semibold)
        return model.otherOwner.map { Text("This board is in \(name). It belongs to \(Text(verbatim: $0)).") } ?? Text("This board is in \(name).")
    }

    @ViewBuilder private var move: some View {
        if model.orgs.isLoading { Kit.Skeleton(lines: 1).frame(maxWidth: 240) }
        if model.orgs.failed {
            HStack(spacing: 8) {
                Kit.ErrorLine("Your organizations could not be loaded.")
                Kit.Button("Try again", small: true) { model.loadOrgs() }
            }
        }
        if !model.places.isEmpty {
            // On a board in an organization the sentence above says where it is: the label is for VoiceOver.
            Kit.Field(model.board?.org == nil ? "Move it to" : "Organization for this board", hideLabel: model.board?.org != nil) {
                Kit.Select(model.places.map { Kit.Option($0.id, $0.label) }, value: Binding(get: { model.place }, set: model.choose)).frame(maxWidth: 320, alignment: .leading)
            }
        }
        if model.canMove {
            Kit.Note(model.moveSentence)
            Kit.Button(model.moveLabel, busyLabel: model.moveBusyLabel, work: model.moving) { await model.move() }
        }
        Kit.ErrorLine(model.moveError)
    }

    @ViewBuilder private var exceptions: some View {
        VStack(alignment: .leading, spacing: 8) {
            Heading(model.exceptionsTitle)
            Kit.Note(model.exceptionsNote)
            if model.orgDetail.failed {
                HStack(spacing: 8) {
                    Kit.ErrorLine(model.exceptionsProblem)
                    Kit.Button("Try again", small: true) { model.loadDetail() }
                }
            } else if model.orgDetail.value == nil {
                Kit.Skeleton(rows: 2)
            } else {
                if model.filtersExceptions {
                    Kit.Field("Find a member", hideLabel: true) { Kit.TextInput($model.exceptionQuery, placeholder: "Find a member") }.padding(.top, 4)
                }
                let rows = model.shownExceptions
                if rows.isEmpty { Kit.Note(model.noExceptions) }
                Kit.List("Exceptions for organization members") { ForEach(rows) { ExceptionRowView(model: model, row: $0) } }
            }
        }
    }
}

private struct ExceptionRowView: View {
    let model: ShareModel
    let row: ShareLogic.ExceptionRow

    var body: some View {
        Kit.Row {
            Kit.Person(row.user, url: model.api.avatarUrl(row.user))
        } trailing: {
            Kit.Select(
                ShareLogic.accessOrder.map { Kit.Option($0, ShareLogic.accessLabel($0, row.fallback)) },
                value: Binding(get: { row.access }, set: { access in Task { await model.setException(row.id, access) } }),
                label: "\(ShareLogic.nameOf(row.user))’s access to this board")
                .fontWeight(row.access == .default ? .regular : .medium)
                .frame(width: 176, alignment: .trailing)
                .disabled(model.busyExceptions.contains(row.id))
        }
    }
}

// MARK: someone who cannot manage the board

/// The owner, their own access, and Leave.
private struct ShareMemberView: View {
    let model: ShareModel

    var body: some View {
        if let board = model.board {
            let note = "Only \(ShareLogic.nameOf(board.owner)) and the people who manage it can change who has access."
            VStack(alignment: .leading, spacing: 0) {
                fact("Owner") { Kit.Person(board.owner, url: model.api.avatarUrl(board.owner)) }
                Kit.Hairline()
                fact("You") {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(ShareLogic.youCanText(board.access.role))
                        Text(ShareLogic.viaText(board.access.via, board.org)).font(.kitSmall).foregroundStyle(Theme.ink2)
                    }
                    .fixedSize(horizontal: false, vertical: true)
                }
                Kit.Hairline()
                VStack(alignment: .leading, spacing: 12) {
                    Kit.Note(note)
                    if model.canLeave {
                        Kit.Button("Leave board", kind: .quietDanger, busyLabel: "Leaving…", work: model.leaving) { await model.leave() }.padding(.leading, -12)
                        Kit.ErrorLine(model.leaveError)
                    }
                }
                .padding(.vertical, 14)
            }
            .padding(.top, 8)
        }
    }

    private func fact(_ label: String, @ViewBuilder value: () -> some View) -> some View {
        HStack(spacing: 12) {
            Text(label).foregroundStyle(Theme.ink2).frame(width: 72, alignment: .leading)
            value().frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.vertical, 12)
        .accessibilityElement(children: .combine)
    }
}
