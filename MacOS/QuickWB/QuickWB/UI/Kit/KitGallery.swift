import SwiftUI

/// Every part of the kit on one page, with made-up content: the reference for whoever builds a page, and the place
/// to check a change in both themes (src/account/sections/kit-gallery.ts). It asks the server nothing.
struct KitGallery: View {
    enum Part: String, CaseIterable { case header, fields, choices, buttons, dialogs, figures, members, numbers, states, floating }

    var window: WindowModel?
    var parts: [Part] = Part.allCases

    var body: some View {
        ScrollView {
            KitGalleryContent(window: window, parts: parts)
                .frame(maxWidth: Kit.pageWidth)
                .padding(.vertical, 28)
                .padding(.horizontal, 28)
                .frame(maxWidth: .infinity)
        }
        .background(Theme.bg)
        .overlay(alignment: .bottom) { if let window { ToastStack(window: window) } }
    }
}

/// The column of cards, without the scroll view (an off-screen render shows all of it).
struct KitGalleryContent: View {
    var window: WindowModel?
    var parts = KitGallery.Part.allCases

    private struct Someone: UserIdentity {
        var id: String, username: String, displayName: String, role: String, used: Double
        var avatar: Int { 0 }
    }
    private static let people = [
        Someone(id: "u-ada", username: "ada", displayName: "Ada Lovelace", role: "Owner", used: 1_288_490_188),
        Someone(id: "u-grace", username: "grace.h", displayName: "Grace Hopper", role: "Admin", used: 190_840_832),
        Someone(id: "u-linus", username: "linus", displayName: "", role: "Member", used: 4_404_019),
    ]

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            ForEach(parts, id: \.self) { part in
                switch part {
                case .header: header
                case .fields: fields
                case .choices: choices
                case .buttons: buttons
                case .dialogs: dialogs
                case .figures: figures
                case .members: members
                case .numbers: numbers
                case .states: states
                case .floating: floating
                }
            }
        }
        .font(.kitBody)
        .foregroundStyle(Theme.ink)
        .tint(Theme.accent)
    }

    private var header: some View {
        Kit.SectionHeader(title: "Kit", description: "Everything in UI/Kit, with made-up content.", back: ("Profile", {})) {
            Kit.Button("Header action", icon: .plus) {}
        }
    }

    // MARK: fields

    @State private var name = ""
    @State private var username = "no spaces please"
    @State private var role = "editor"
    @State private var secret = "sk-ant-example-0000"
    @State private var notes = ""
    @State private var saved = Kit.Status()
    @State private var saving = Kit.Work()

    private func save() async {
        try? await Task.sleep(for: .seconds(0.9))
        saved.say("Saved", .ok)
    }

    private var fields: some View {
        Kit.Card(title: "Fields", description: "Field with TextInput, Select, SecretInput and TextArea; the footer holds a status and the buttons.") {
            Kit.FieldRow {
                Kit.Field("Name", hint: "A hint says what the value is for.") { Kit.TextInput($name, placeholder: "Maths club") }
                Kit.Field("Role") { Kit.Select([Kit.Option("viewer", "Can view"), Kit.Option("editor", "Can edit")], value: $role) }
            }
            Kit.Field("Username", error: username.contains(" ") ? "Use 3 to 32 letters, digits, dots, dashes or underscores." : "") { Kit.TextInput($username) }
            Kit.Field("Secret", hint: "SecretInput adds Show and Hide.", narrow: true) { Kit.SecretInput($secret, what: "secret") }
            Kit.Field("Notes", optional: true) { Kit.TextArea($notes, placeholder: "Anything else") }
            Kit.CardFooter(saved) {
                Kit.Button("Cancel", kind: .quiet) {}
                Kit.Button("Save", kind: .primary, busyLabel: "Saving…", work: saving, action: save)
            }
        }
        .onSubmit { saving.run(save) }
    }

    // MARK: choices

    @State private var signup = "approval"
    @State private var shared = true
    @State private var adds = true
    @State private var chosen = Kit.Status()

    private var choices: some View {
        Kit.Card(title: "Choices", description: "Segmented for a few short options, SwitchRow for on and off.", flush: true) {
            Kit.Field("Who may create an account") {
                Kit.Segmented("Who may sign up", options: [Kit.Option("open", "Anyone"), Kit.Option("approval", "With approval"), Kit.Option("closed", "Nobody")], value: $signup)
            }
            .padding(.horizontal, Theme.pad)
            .padding(.vertical, 14)
            Kit.Hairline()
            Kit.List("Switches") {
                Kit.SwitchRow("Let members use shared keys", hint: "Applies at once.", checked: $shared)
                Kit.SwitchRow("Members can add boards", hint: adds ? "Members can add boards." : "Only admins can add boards.", checked: $adds)
                Kit.SwitchRow("LaTeX figures", hint: "Compiled on the server.", checked: .constant(false), disabled: true, reason: "Turned off by your organization.")
            }
        } actions: {
            Kit.InlineStatus(chosen)
        }
        .onChange(of: signup) { chosen.say("Chosen: \(signup)") }
    }

    private var buttons: some View {
        Kit.Card(title: "Buttons", description: "Kinds: normal, primary, quiet, danger, quietDanger; small; with an icon; disabled; busy.") {
            HStack(spacing: 8) {
                Kit.Button("Default") {}
                Kit.Button("Primary", kind: .primary) {}
                Kit.Button("Quiet", kind: .quiet) {}
                Kit.Button("Danger", kind: .danger) {}
                Kit.Button("Quiet danger", kind: .quietDanger) {}
            }
            HStack(spacing: 8) {
                Kit.Button("New token", icon: .plus) {}
                Kit.Button("Small", small: true) {}
                Kit.Button("Disabled", disabled: true) {}
                Kit.Button("Disabled", kind: .primary, disabled: true) {}
                Kit.Button("Press to be busy", kind: .primary, busyLabel: "Working…") { try? await Task.sleep(for: .seconds(1.5)) }
                Kit.IconButton("Undo", icon: .undo, command: .undo) {}
                Kit.IconButton("Pen", icon: .pen, active: true) {}
            }
            HStack(spacing: 8) {
                Kit.Badge("Member")
                Kit.Badge("Invited", .accent)
                Kit.Badge("Suspended", .danger)
                Kit.Badge("Admin", .strong)
            }
        }
    }

    // MARK: dialogs

    @State private var said = Kit.Status()

    private var dialogs: some View {
        Kit.Card(title: "Dialogs", description: "window.confirm for yes or no; window.form when a value is asked for and the server may refuse it.") {
            Kit.CardFooter(said) {
                Kit.Button("Sign out everywhere…") {
                    guard let window else { return }
                    let ok = await window.confirm(title: "Sign Grace out everywhere?", message: "Every session and access token of hers ends.", confirmLabel: "Sign out everywhere")
                    said.say(ok ? "Signed out (not really)." : "Kept.", ok ? .ok : .info)
                }
                Kit.Button("Ban…", kind: .danger) {
                    guard let window else { return }
                    var tries = 0
                    let reason = await window.prompt(
                        title: "Ban linus?", message: "They are signed out everywhere and cannot sign in again until unbanned.", label: "Reason",
                        hint: "Shown to them when they try to sign in.", optional: true, maxLength: 200, confirmLabel: "Ban account", busyLabel: "Banning…", danger: true
                    ) { _ in
                        try await Task.sleep(for: .seconds(0.7))
                        tries += 1
                        return tries == 1 ? "Made up refusal: press the button again." : ""
                    }
                    said.say(reason == nil ? "Not banned." : "Banned (not really).", reason == nil ? .info : .ok)
                }
            }
        }
    }

    // MARK: figures

    @State private var waiting = 2

    private var figures: some View {
        Kit.Card(title: "Figures", description: "Stats: four across; tone draws attention to a figure.") {
            Kit.Stats(
                [
                    Kit.Stat(label: "Accounts", value: "12", detail: "of 20 allowed"),
                    Kit.Stat(label: "Waiting", value: String(waiting), detail: waiting == 1 ? "person" : "people", tone: waiting > 0 ? .accent : .normal),
                    Kit.Stat(label: "Banned", value: "1", tone: .danger),
                    Kit.Stat(label: "Storage used", value: Format.formatBytes(1_483_735_000), detail: "Ada stores the most"),
                ], label: "Server figures")
        } actions: {
            Kit.Button("Approve one", small: true) { waiting = max(0, waiting - 1) }
        }
    }

    // MARK: rows

    @State private var mayUse = true

    private var members: some View {
        Kit.Card(title: "Members", description: "List of Row with Person, Badge, facts and a menu.", flush: true) {
            Kit.List("Members") {
                ForEach(Array(Self.people.enumerated()), id: \.element.id) { i, person in
                    Kit.Row(menu: Kit.RowMenu("Actions for \(person.shownName)") { entries(person) }) {
                        Kit.Person(person)
                    } meta: {
                        Kit.Badge(person.role, person.role == "Owner" ? .strong : .neutral)
                        Text(Format.formatBytes(person.used))
                        Text("Seen \(Format.formatAgo(Format.nowMs - Double(i) * 3 * 86_400_000))")
                    }
                }
                Kit.Row(
                    "Laptop script", icon: .key, subtitle: "Made 3 March 2026",
                    meta: {
                        Kit.Badge("Read only")
                        Text("Never used")
                    },
                    trailing: { Kit.Button("Delete", kind: .quietDanger, small: true) {} })
                Kit.Row("Maths club", icon: .building, subtitle: "12 members", meta: { Kit.Badge("Admin") })
                    .onOpen { window?.toast("A row with onOpen opens its own page.") }
                Kit.Row {
                    Kit.Person(Self.people[2])
                } meta: {
                    Text("SwitchButton at the end of a row")
                } trailing: {
                    Kit.SwitchButton("Let linus use this key", checked: $mayUse)
                }
                Kit.Row(
                    "Grace Hopper set Ada Lovelace’s storage limit to 50 MB, and the title of a row with wrap runs on to a second line instead of being cut off.",
                    icon: .shield, wrap: true, meta: { Text("Today at 9:56 AM") })
            }
        } actions: {
            Kit.Button("Invite", icon: .plus, small: true) {}
        }
    }

    private func entries(_ person: Someone) -> [MenuEntry] {
        [
            .item("Make admin", icon: .shield) { window?.toast("\(person.username) is now an admin (not really).") },
            .item("Set storage limit…", icon: .settings) {},
            .separator,
            .item("Remove…", icon: .trash, danger: true) {
                Task {
                    let ok = await window?.confirm(
                        title: "Remove \(person.shownName)?", message: "They lose access to the organization’s boards and shared keys. This cannot be undone.",
                        confirmLabel: "Remove", danger: true, typed: person.username)
                    window?.toast(ok == true ? "Removed (not really)." : "Kept.")
                }
            },
        ]
    }

    // MARK: numbers

    @State private var quota: Double? = 5 * 1_073_741_824
    @State private var quotaProblem = ""
    @State private var spend: Double? = 250
    @State private var spendProblem = ""

    private var numbers: some View {
        Kit.Card(title: "Numbers and values", description: "NumberUnit for limits, Meter for use, CopyField for things to take elsewhere, Facts for what cannot be changed.") {
            Kit.FieldRow {
                Kit.Field("Storage limit", hint: "Empty uses the server default.", error: quotaProblem) {
                    Kit.NumberUnit($quota, units: Format.storageUnits, placeholder: "Server default", unitLabel: "Storage limit unit", problem: $quotaProblem)
                }
                Kit.Field("Monthly spending limit", hint: spend.map { "\(Format.formatCents($0)) a month." } ?? "No limit.", error: spendProblem) {
                    Kit.NumberUnit($spend, units: Format.dollars, prefix: true, placeholder: "No limit", problem: $spendProblem)
                }
            }
            Kit.Meter("Storage used", value: 1.2, max: 5, text: "1.2 GB of 5 GB")
            Kit.Meter("Spent this month", value: 9.4, max: 10, text: "$9.40 of $10")
            Kit.CopyField("Share link", value: "https://quickwb.example/#s/3q2-8kXw0vJm1pT7", hint: "Anyone with the link can view the board.")
            Kit.CopyBlock(
                "Claude Code",
                value: "claude mcp add --transport http quickwb https://quickwb.example/api/mcp --header \"Authorization: Bearer qwb_made-up-token-0000000000000000\"",
                hint: "CopyBlock for text of several lines: it wraps instead of scrolling.")
            Kit.Facts {
                Kit.Fact("Made", "3 March 2026")
                Kit.Fact("Docs") { Kit.ExternalLink("modelcontextprotocol.io", "https://modelcontextprotocol.io") }
            }
        }
    }

    // MARK: states

    @State private var tab = "empty"
    @State private var flaky = {
        var fail = true
        return Kit.Loader<[String]> {
            try await Task.sleep(for: .seconds(1.2))
            fail.toggle()
            if !fail { throw ApiFailure.network }
            return ["One", "Two"]
        }
    }()

    private var states: some View {
        Kit.Card(title: "States", description: "Tabs over EmptyState, Skeleton, ErrorState and a Loader that fails every other time.") {
            Kit.Tabs("States", selected: $tab, tabs: [
                Kit.Tab("empty", "Empty") {
                    Kit.EmptyState(icon: .key, title: "No access tokens", text: "A token lets a program open your boards without your password.") {
                        Kit.Button("New token", kind: .primary, icon: .plus) {}
                    }
                },
                Kit.Tab("loading", "Loading") {
                    Kit.Skeleton(rows: 3)
                    Kit.Skeleton(lines: 3)
                },
                Kit.Tab("failed", "Failed") { Kit.ErrorState(title: "Could not load your organizations.", text: "Cannot reach the server.") {} },
                Kit.Tab("loader", "Loader") {
                    Kit.LoaderView(flaky, problem: "Could not load the list.") { items in
                        Kit.List("Loaded") { ForEach(items, id: \.self) { Kit.Row($0) } }
                    } skeleton: {
                        Kit.Skeleton(rows: 2)
                    }
                    Kit.CardFooter { Kit.Button("Load again", small: true) { await flaky.reload() } }
                },
            ])
            Kit.Note("A Note is for a sentence of explanation with nothing to press.")
        }
    }

    // MARK: over the board

    private var floating: some View {
        Kit.Card(title: "Over the board", description: "Status chips, a notice, toasts, avatars and every icon.") {
            HStack(spacing: 10) {
                StatusChip(view: .sync("saved"))
                StatusChip(view: .sync("saving"))
                StatusChip(view: .sync("conflict", "This board was changed elsewhere."))
                Spacer()
                HStack(spacing: 8) {
                    AvatarView(Self.people[0], size: 26, ring: .orange)
                    AvatarView(Self.people[1], size: 26, ring: .green)
                    AvatarView(Self.people[2], size: 26)
                }
            }
            NoticeBar(text: "Your session has ended.", actionLabel: "Sign in", action: {}, onDismiss: {})
            ToastView(toast: Toast(id: 1, message: "Board saved to a file.", kind: .info)) {}
            ToastView(toast: Toast(id: 2, message: "Solve needs an account: sign in to use it.", kind: .error)) {}
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 0), count: 16), spacing: 12) {
                ForEach(Icon.allCases, id: \.self) { IconView($0).foregroundStyle(Theme.ink2).help($0.rawValue) }
            }
        }
    }
}

#Preview("Gallery, light") {
    KitGallery().frame(width: 760, height: 1200).preferredColorScheme(.light)
}

#Preview("Gallery, dark") {
    KitGallery().frame(width: 760, height: 1200).preferredColorScheme(.dark)
}

#Preview("Dialogs") {
    HStack(alignment: .top, spacing: 24) {
        Kit.ConfirmDialog(title: "Clear the board?", message: "Everything on the board will be removed. You can undo this.", confirmLabel: "Clear board", danger: true) { _ in }
        Kit.ConfirmDialog(title: "Delete Maths club?", message: "Its boards are deleted for everyone. This cannot be undone.", confirmLabel: "Delete", danger: true, typed: "Maths club") { _ in }
    }
    .background(Theme.surface)
}
