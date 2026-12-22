import SwiftUI

extension Kit {
    /// The frame of every dialog: a title, a sentence, what is asked, and the buttons at the end. Use it for the
    /// content of `WindowModel.present`.
    struct Dialog<Content: View, Buttons: View>: View {
        let title: String
        var message: (any KitText)?
        var width: CGFloat
        let content: Content
        let buttons: Buttons

        init(title: String, message: (any KitText)? = nil, width: CGFloat = 420, @ViewBuilder content: () -> Content = { EmptyView() }, @ViewBuilder buttons: () -> Buttons = { EmptyView() }) {
            self.title = title
            self.message = message
            self.width = width
            self.content = content()
            self.buttons = buttons()
        }

        var body: some View {
            VStack(alignment: .leading, spacing: 0) {
                Text(title).font(.system(size: 15, weight: .semibold)).accessibilityAddTraits(.isHeader).fixedSize(horizontal: false, vertical: true)
                if let message {
                    message.kitText.foregroundStyle(Theme.ink2).lineSpacing(2).fixedSize(horizontal: false, vertical: true).padding(.top, 6)
                }
                if Content.self != EmptyView.self {
                    VStack(alignment: .leading, spacing: 14) { content }.padding(.top, 16)
                }
                if Buttons.self != EmptyView.self {
                    HStack(spacing: 8) {
                        Spacer(minLength: 0)
                        buttons
                    }
                    .padding(.top, 20)
                }
            }
            .padding(20)
            .frame(width: width, alignment: .leading)
            .font(.kitBody)
            .foregroundStyle(Theme.ink)
            .tint(Theme.accent)
        }
    }

    struct ConfirmDialog: View {
        let title: String
        let message: String
        let confirmLabel: String
        var cancelLabel = "Cancel"
        var danger = false
        /// "" or what has to be typed first.
        var typed = ""
        let finish: (Bool) -> Void
        @State private var answer = ""

        private var matches: Bool { typed.isEmpty || answer.trimmingCharacters(in: .whitespacesAndNewlines) == typed }

        var body: some View {
            if typed.isEmpty {
                Dialog(title: title, message: message, buttons: { buttons })
            } else {
                Dialog(title: title, message: message) {
                    Field(Text("Type \(Text(verbatim: typed).font(.system(size: 13, weight: .heavy))) to confirm")) { TextInput($answer, focus: true) }
                } buttons: {
                    buttons
                }
            }
        }

        @ViewBuilder private var buttons: some View {
            Button(cancelLabel) { finish(false) }.keyboardShortcut(.cancelAction)
            Button(confirmLabel, kind: danger ? .danger : .primary, disabled: !matches) { finish(true) }.keyboardShortcut(.defaultAction)
        }
    }

    struct ChoiceDialog<T>: View {
        let title: String
        let message: String
        let choices: [Choice<T>]
        let finish: (T) -> Void

        /// Return presses the primary choice, else the first one.
        private var main: Int { choices.firstIndex { $0.kind == .primary } ?? 0 }

        var body: some View {
            Dialog(title: title, message: message, buttons: {
                ForEach(choices.indices, id: \.self) { i in
                    let choice = choices[i]
                    Button(choice.label, kind: choice.kind == .primary ? .primary : choice.kind == .danger ? .danger : .normal) { finish(choice.value) }
                        .keyboardShortcut(i == main ? .defaultAction : nil)
                }
            })
        }
    }

    struct FormDialog<Content: View>: View {
        let title: String
        var message: String?
        let confirmLabel: String
        var busyLabel: String?
        var cancelLabel = "Cancel"
        var danger = false
        let content: Content
        let submit: () async throws -> String
        let finish: (Bool) -> Void
        @State private var problem = ""
        @State private var work = Work()

        var body: some View {
            Dialog(title: title, message: message) {
                content
                ErrorLine(problem)
            } buttons: {
                Button(cancelLabel) { finish(false) }.keyboardShortcut(.cancelAction)
                Button(confirmLabel, kind: danger ? .danger : .primary, busyLabel: busyLabel, work: work, action: send).keyboardShortcut(.defaultAction)
            }
            .onSubmit { work.run(send) }
        }

        private func send() async {
            problem = ""
            do {
                problem = try await submit()
                if problem.isEmpty { finish(true) }
            } catch is CancellationError {
            } catch {
                problem = Api.errorText(error)
            }
        }
    }

    /// The field of WindowModel.prompt.
    struct PromptField: View {
        @Bindable var typed: TextValue
        let label: String
        var placeholder = ""
        var hint: String?
        var optional = false
        var maxLength: Int?
        var body: some View {
            Field(label, hint: hint, optional: optional) { TextInput($typed.text, placeholder: placeholder, maxLength: maxLength, focus: true) }
        }
    }

    struct BusyDialog: View {
        let title: String
        var body: some View {
            HStack(spacing: 10) {
                ProgressView().controlSize(.small)
                Text(title).font(.system(size: 13, weight: .medium))
            }
            .padding(.horizontal, 28)
            .padding(.vertical, 22)
            // (The size of the sheet comes from here, never the other way round.)
            .fixedSize()
            .accessibilityElement(children: .combine)
        }
    }
}

/// Texts used wherever a password is typed (src/account/dialogs.ts).
enum PasswordNotes {
    static let forgotten = "A forgotten password cannot be recovered: your data is encrypted with it, so keep it somewhere safe."
    private static let insecureText = "This connection is not encrypted: others on the network could read your password and your boards. Use https if you can."

    /// nil when the connection is safe: https, or this Mac itself.
    static func insecure(_ server: URL) -> String? {
        let host = server.host()?.lowercased() ?? ""
        let local = host == "localhost" || host.hasSuffix(".localhost") || host == "127.0.0.1" || host == "::1" || host == "[::1]"
        return server.scheme == "https" || local ? nil : insecureText
    }
}

extension WindowModel {
    /// An editor was made a viewer while the board held changes the server never stored: offer them as a file before
    /// the board goes back to what everyone else sees. Escape saves: nothing is lost by accident.
    func lostEditsDialog(_ message: String, saveToFile: @escaping () async -> Void) async {
        let answer = await choice(
            title: "Your latest changes were not saved", message: "\(message) Discarding them shows the board as everyone else sees it.",
            choices: [Choice(false, "Discard"), Choice(true, "Save to a file", .primary)])
        if answer ?? true { await saveToFile() }
    }
}
