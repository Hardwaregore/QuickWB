import SwiftUI

/// The Solve card under the toolbar: the question while the tool is active, a pill while a solve runs or its thinking can be read.
/// SolveChrome places it.
struct SolveBarView: View {
    let model: SolveBarModel
    private enum Spot: Hashable { case toggle, dismiss, cancel, selection, settings, send }
    @FocusState private var spot: Spot?
    @State private var fieldFocused = false

    static let width: CGFloat = 440

    var body: some View {
        VStack(spacing: 8) {
            if model.working || model.hasThinking { status }
            if !model.isPill { question }
        }
        .padding(.horizontal, model.isPill ? 8 : 10)
        .padding(.vertical, model.isPill ? 5 : 10)
        .frame(maxWidth: model.isPill ? nil : Self.width)
        .font(.kitBody)
        .foregroundStyle(Theme.ink)
        .chromeCard(cornerRadius: 18)
        .onHover { model.hovered = $0 }
        .onChange(of: spot != nil || fieldFocused) { _, now in model.focused = now }
        .onDisappear { (model.hovered, model.focused) = (false, false) }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Solve")
    }

    private var status: some View {
        HStack(spacing: 8) {
            if model.working {
                SolveProgress(message: model.message)
            }
            if model.hasThinking {
                Kit.Button(model.panel.isOpen ? "Hide thinking" : "Show thinking", small: true) { model.panel.toggle() }.focused($spot, equals: .toggle)
                if !model.working {
                    Kit.IconButton("Dismiss thinking", icon: .close, size: 11) { model.dismissThinking() }.focused($spot, equals: .dismiss)
                }
            }
            if model.working { Kit.Button("Cancel", small: true) { model.cancel() }.focused($spot, equals: .cancel) }
        }
    }

    @ViewBuilder private var question: some View {
        if let blocked = model.blocked {
            Text(blocked).foregroundStyle(Theme.ink2).multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity).padding(.vertical, 6).padding(.horizontal, 8)
        } else {
            field
            if let problem = model.keyProblem { keyNote(problem) }
            HStack(spacing: 6) {
                selection
                Spacer(minLength: 0)
                Kit.IconButton("Quick settings", icon: .settings) { model.openQuickSettings() }.focused($spot, equals: .settings)
                send
            }
        }
    }

    private var field: some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        return SolveQuestionField(
            text: model.question.questionDraft, placeholder: SolveBarModel.solveQuestionLabel, focusRequests: model.focusRequests,
            focusAnswered: model.focusAnswered, onFocusAnswered: model.answerFocus, onChange: model.question.setQuestionDraft, onSend: model.send, onEscape: model.escape, onFocus: { fieldFocused = $0 })
            .overlay(alignment: .topLeading) {
                if model.question.questionDraft.isEmpty {
                    Text(SolveBarModel.solveQuestionLabel).foregroundStyle(Theme.ink3).frame(height: SolveQuestionField.lineHeight)
                        .allowsHitTesting(false).accessibilityHidden(true)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .background(Theme.surface2.opacity(0.85), in: shape)
            .overlay { shape.strokeBorder(fieldFocused ? Theme.accent : Theme.fieldLine, lineWidth: fieldFocused ? 2 : 1).allowsHitTesting(false) }
            .contentShape(shape)
    }

    /// Without a key every question would be refused: say so before it is typed.
    private func keyNote(_ problem: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            IconView(.key, size: 11).foregroundStyle(Theme.ink2)
            Text(problem).foregroundStyle(Theme.ink2).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            Kit.LinkButton("Solve settings") { model.app.actions.openSolveSettings() }.fixedSize()
        }
        .font(.kitSmall)
        .padding(.horizontal, 6)
    }

    private var selection: some View {
        let on = model.hasSelection
        return Button { model.pressSelection() } label: {
            HStack(spacing: 6) {
                IconView(on ? .close : .crop, size: on ? 10 : 12, weight: .medium)
                Text(on ? "Selection" : "Add selection").fontWeight(.medium)
            }
        }
        .buttonStyle(SolveCapsuleStyle(on: on))
        .focused($spot, equals: .selection)
        .accessibilityLabel(on ? "Remove the selection" : "Add a selection")
    }

    private var send: some View {
        Button { model.send() } label: { IconView(.send, size: 13, weight: .bold).foregroundStyle(Theme.bg) }
            .buttonStyle(SolveSendStyle())
            .focused($spot, equals: .send)
            .help("Send")
            .accessibilityLabel("Send")
    }
}

/// A spinner and what is going on, two lines at most. VoiceOver hears it as an announcement (SolveBarModel.announce).
struct SolveProgress: View {
    let message: String

    var body: some View {
        HStack(spacing: 8) {
            Kit.Spinner(size: 14).foregroundStyle(Theme.ink2)
            Text(message).lineLimit(2).fixedSize(horizontal: false, vertical: true)
        }
        .padding(.leading, 4)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.updatesFrequently)
    }
}

private struct SolveCapsuleStyle: ButtonStyle {
    let on: Bool

    func makeBody(configuration: Configuration) -> some View { Look(on: on, configuration: configuration) }

    private struct Look: View {
        let on: Bool
        let configuration: ButtonStyleConfiguration
        @State private var hovered = false

        var body: some View {
            configuration.label
                .foregroundStyle(on ? Theme.accent : Theme.ink)
                .padding(.leading, 10)
                .padding(.trailing, 12)
                .frame(height: 28)
                .background(Theme.ink.opacity(configuration.isPressed ? 0.12 : hovered ? 0.07 : 0), in: Capsule(style: .circular))
                .overlay { Capsule(style: .circular).strokeBorder(on ? Theme.accent : Theme.fieldLine).allowsHitTesting(false) }
                .contentShape(.capsule)
                .onHover { hovered = $0 }
        }
    }
}

private struct SolveSendStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .frame(width: 28, height: 28)
            .background(Theme.ink.opacity(configuration.isPressed ? 0.7 : 1), in: .circle)
            .contentShape(.circle)
    }
}

/// The dialog behind the card's settings button: the switches that change with every question, saved as they are flipped, and the way
/// to the Solve settings on the account page (openSolveSettingsDialog of solvebar.ts).
struct SolveQuickSettings: View {
    let openAccount: () -> Void
    let done: () -> Void
    @State private var options = SolveTypes.solveOptions(SolveSettingsStore.loadSolveSettings())

    var body: some View {
        Kit.Dialog(title: "Quick settings", width: 440) {
            VStack(alignment: .leading, spacing: 14) {
                row("Show work", "Off: only the answer, graphs and diagrams.", \.showWork, \.showWork)
                row("Include graphs and diagrams", "Off: answers are text only.", \.visuals, \.visuals)
                row(
                    "Write and draw on the board",
                    "Solve may write answers onto the question, and change or remove what is there when you ask it to. Off: answers go beside the question, and nothing on the board is touched.",
                    \.annotate, \.annotate)
                row("Show thinking", "A summary of the model’s reasoning, in a side panel.", \.showThinking, \.showThinking)
            }
            .accessibilityElement(children: .contain)
            .accessibilityLabel("What to show")
            VStack(alignment: .leading, spacing: 2) {
                Text("Your API key, the model, effort and custom instructions are in the")
                Kit.LinkButton("Solve settings of your account", action: openAccount)
            }
            .font(.kitSmall).foregroundStyle(Theme.ink2)
        } buttons: {
            Kit.Button("Done", kind: .primary) { done() }.keyboardShortcut(.defaultAction)
        }
    }

    private func row(_ label: String, _ hint: String, _ shown: WritableKeyPath<SolveOptions, Bool>, _ stored: WritableKeyPath<SolveSettings, Bool?>) -> some View {
        Kit.SwitchRow(label, hint: hint, checked: options[keyPath: shown]) { on in
            options[keyPath: shown] = on
            // The other settings are read afresh so none is overwritten.
            var settings = SolveSettingsStore.loadSolveSettings()
            settings[keyPath: stored] = on
            SolveSettingsStore.saveSolveSettings(settings)
        }
    }
}
