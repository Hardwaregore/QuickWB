import AppKit
import SwiftUI

extension Kit {
    /// A control with its label, a hint and room for an error. The label, the hint and the error are tied to the
    /// control inside for VoiceOver. `narrow`: for a short value (a password, a number, a name) in a wide card.
    struct Field<Control: View>: View {
        let label: any KitText
        var hint: (any KitText)?
        /// "" for none. Read out when it appears.
        var error: String
        var optional: Bool
        var hideLabel: Bool
        var narrow: Bool
        let control: Control

        init(
            _ label: any KitText, hint: (any KitText)? = nil, error: String = "", optional: Bool = false, hideLabel: Bool = false, narrow: Bool = false,
            @ViewBuilder control: () -> Control
        ) {
            self.label = label
            self.hint = hint
            self.error = error
            self.optional = optional
            self.hideLabel = hideLabel
            self.narrow = narrow
            self.control = control()
        }

        var body: some View {
            VStack(alignment: .leading, spacing: 6) {
                if !hideLabel {
                    HStack(spacing: 4) {
                        label.kitText.font(.kitLabel)
                        if optional { Text("(optional)").foregroundStyle(Theme.ink2) }
                    }
                    .accessibilityHidden(true)
                }
                control
                    .frame(maxWidth: narrow ? 360 : .infinity, alignment: .leading)
                    .environment(\.kitField, FieldInfo(label: label.kitText, hint: hint?.kitText, invalid: !error.isEmpty))
                if let hint { Note(hint).accessibilityHidden(true) }
                ErrorLine(error)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    /// Fields side by side, or in a narrow window one under the other.
    struct FieldRow<Content: View>: View {
        let content: Content
        init(@ViewBuilder _ content: () -> Content) { self.content = content() }
        var body: some View {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .top, spacing: 16) { content }.frame(minWidth: 0, idealWidth: 400, maxWidth: .infinity)
                VStack(alignment: .leading, spacing: 16) { content }
            }
        }
    }

    /// An error under a control or above a dialog's buttons; nothing while "".
    struct ErrorLine: View {
        let message: String
        init(_ message: String) { self.message = message }
        var body: some View {
            Group {
                if !message.isEmpty {
                    HStack(alignment: .firstTextBaseline, spacing: 5) {
                        Image(systemName: "exclamationmark.circle.fill").font(.system(size: 11)).accessibilityHidden(true)
                        Text(message).fixedSize(horizontal: false, vertical: true)
                    }
                    .font(.kitSmall)
                    .foregroundStyle(Theme.dangerText)
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel("Error: \(message)")
                }
            }
            .onChange(of: message) { _, now in if !now.isEmpty { AccessibilityNotification.Announcement(now).post() } }
        }
    }

    /// The box around a text field: a clear outline, the accent when it has the focus, red when it is refused.
    struct InputBox: ViewModifier {
        let focused: Bool
        var minHeight: CGFloat = Kit.control
        @Environment(\.kitField) private var field
        @Environment(\.isEnabled) private var enabled
        @State private var hovered = false

        func body(content: Content) -> some View {
            let shape = RoundedRectangle(cornerRadius: Theme.radiusSmall, style: .continuous)
            let invalid = field?.invalid == true
            content
                .frame(minHeight: minHeight)
                .background(enabled ? Theme.surface : Theme.surface2, in: shape)
                .overlay {
                    shape.strokeBorder(invalid ? Theme.danger : focused ? Theme.accent : hovered && enabled ? Theme.fieldLineHover : Theme.fieldLine).allowsHitTesting(false)
                }
                .background {
                    if focused { shape.inset(by: -3).fill((invalid ? Theme.danger : Theme.accent).opacity(0.24)) }
                }
                .onHover { hovered = $0 }
                .animation(.easeOut(duration: 0.12), value: focused)
        }
    }

    /// What an empty field says. A TextField's own prompt is drawn in a colour that reads as typed text.
    private struct Placeholder: ViewModifier {
        let text: String
        func body(content: Content) -> some View {
            content.background(alignment: .leading) {
                if !text.isEmpty { Text(text).foregroundStyle(Theme.ink3).lineLimit(1).allowsHitTesting(false).accessibilityHidden(true) }
            }
        }
    }

    /// Text typed into a dialog, kept outside its view.
    @MainActor @Observable final class TextValue {
        var text: String
        init(_ text: String = "") { self.text = text }
        var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
    }

    /// A one-line text input. `contentType` lets Passwords fill it (.username, .password, .newPassword).
    struct TextInput: View {
        @Binding var text: String
        var placeholder: String
        var mono: Bool
        var maxLength: Int?
        var contentType: NSTextContentType?
        var readOnly: Bool
        var secure: Bool
        /// Has the focus when it appears.
        var focus: Bool
        /// Kept free of text at its end, for a button that is drawn there.
        var room: CGFloat

        init(
            _ text: Binding<String>, placeholder: String = "", mono: Bool = false, maxLength: Int? = nil, contentType: NSTextContentType? = nil,
            readOnly: Bool = false, secure: Bool = false, focus: Bool = false, room: CGFloat = 0
        ) {
            _text = text
            self.placeholder = placeholder
            self.mono = mono
            self.maxLength = maxLength
            self.contentType = contentType
            self.readOnly = readOnly
            self.secure = secure
            self.focus = focus
            self.room = room
        }

        @FocusState private var focused: Bool
        @Environment(\.kitField) private var field

        var body: some View {
            Group {
                if secure {
                    SecureField("", text: $text)
                } else if readOnly {
                    Text(text).textSelection(.enabled).lineLimit(1).truncationMode(.middle).frame(maxWidth: .infinity, alignment: .leading)
                } else {
                    TextField("", text: $text)
                }
            }
            .textFieldStyle(.plain)
            .textContentType(contentType)
            .autocorrectionDisabled()
            .font(mono ? .kitMono : .kitBody)
            .focused($focused)
            .modifier(Placeholder(text: text.isEmpty ? placeholder : ""))
            .padding(.trailing, room)
            .padding(.horizontal, 9)
            .modifier(InputBox(focused: focused))
            .accessibilityLabel(field?.label ?? Text(placeholder))
            .accessibilityHint(field?.hint ?? Text(""))
            .onChange(of: text) { _, now in
                if let maxLength, now.utf16.count > maxLength { text = String(decoding: Array(now.utf16.prefix(maxLength)), as: UTF16.self) }
            }
            // A turn later: the content of a dialog appears before its window does, and focus asked for by then is forgotten.
            .onAppear { if focus { DispatchQueue.main.async { focused = true } } }
        }
    }

    /// A text input of several lines.
    struct TextArea: View {
        @Binding var text: String
        var placeholder: String
        var lines: Int
        var maxLength: Int?
        var mono: Bool

        init(_ text: Binding<String>, placeholder: String = "", lines: Int = 4, maxLength: Int? = nil, mono: Bool = false) {
            _text = text
            self.placeholder = placeholder
            self.lines = lines
            self.maxLength = maxLength
            self.mono = mono
        }

        @FocusState private var focused: Bool
        @Environment(\.kitField) private var field

        var body: some View {
            TextEditor(text: $text)
                .font(mono ? .kitMono : .kitBody)
                .scrollContentBackground(.hidden)
                .focused($focused)
                .padding(.horizontal, 4)
                .padding(.vertical, 6)
                .frame(minHeight: CGFloat(lines) * 17 + 14)
                .background(alignment: .topLeading) {
                    if text.isEmpty {
                        Text(placeholder).foregroundStyle(Theme.ink3).padding(.horizontal, 9).padding(.vertical, 6).accessibilityHidden(true)
                    }
                }
                .modifier(InputBox(focused: focused))
                .accessibilityLabel(field?.label ?? Text(placeholder))
                .accessibilityHint(field?.hint ?? Text(""))
                .onChange(of: text) { _, now in
                    if let maxLength, now.utf16.count > maxLength { text = String(decoding: Array(now.utf16.prefix(maxLength)), as: UTF16.self) }
                }
        }
    }

    /// A password-type input with Show / Hide (revealInput). `what` names the value: "Show API key".
    struct SecretInput: View {
        @Binding var text: String
        let what: String
        var placeholder: String
        var contentType: NSTextContentType?
        var focus: Bool
        @State private var shown = false
        @State private var button: CGFloat = 40

        init(_ text: Binding<String>, what: String, placeholder: String = "", contentType: NSTextContentType? = nil, focus: Bool = false) {
            _text = text
            self.what = what
            self.placeholder = placeholder
            self.contentType = contentType
            self.focus = focus
        }

        var body: some View {
            TextInput($text, placeholder: placeholder, mono: shown, contentType: contentType, secure: !shown, focus: focus, room: button)
                .overlay(alignment: .trailing) {
                    SwiftUI.Button(shown ? "Hide" : "Show") { shown.toggle() }
                        .buttonStyle(.kitQuiet(small: true))
                        .onGeometryChange(for: CGFloat.self, of: \.size.width) { button = $0 }
                        .padding(.trailing, 3)
                        .accessibilityLabel("\(shown ? "Hide" : "Show") \(what)")
                }
        }
    }

    /// One of several, as a pop-up button.
    struct Select<T: Hashable>: View {
        let options: [Option<T>]
        @Binding var value: T
        /// Names it for VoiceOver where it is not in a Field.
        var label: String

        init(_ options: [Option<T>], value: Binding<T>, label: String = "") {
            self.options = options
            _value = value
            self.label = label
        }

        @Environment(\.kitField) private var field

        var body: some View {
            // (Its name is below: given here too, VoiceOver says it twice.)
            Picker("", selection: $value) {
                ForEach(options) { option in
                    if let icon = option.icon, let symbol = icon.symbol { Label(option.label, systemImage: symbol).tag(option.value) }
                    else { Text(option.label).tag(option.value) }
                }
            }
            .pickerStyle(.menu)
            .labelsHidden()
            .controlSize(.large)
            .buttonBorderShape(.roundedRectangle(radius: Theme.radiusSmall))
            .accessibilityLabel(label.isEmpty ? field?.label ?? Text("") : Text(label))
            .accessibilityHint(field?.hint ?? Text(""))
        }
    }

    // MARK: numbers with a unit

    /// A number with a unit, for money and storage limits: "5" + "GB", "$" + "2.50". `value` is in whole base units
    /// (bytes, cents), nil = nothing typed: say with `placeholder` what that means ("No limit"). It changes with every
    /// valid input. `problem` gets the reason while what is typed is not valid: pass it to the Field's `error`.
    struct NumberUnit: View {
        @Binding var value: Double?
        let units: [Format.Unit]
        /// Show a single unit before the number ("$").
        var prefix: Bool
        var placeholder: String
        var min: Double?
        var max: Double?
        var unitLabel: String
        @Binding var problem: String

        @State private var text = ""
        @State private var unitId = ""
        /// The last value this view gave out; another one coming in replaces what is typed.
        @State private var given: Double??
        @FocusState private var focused: Bool
        @Environment(\.kitField) private var field

        init(
            _ value: Binding<Double?>, units: [Format.Unit], prefix: Bool = false, placeholder: String = "", min: Double? = nil, max: Double? = nil,
            unitLabel: String = "Unit", problem: Binding<String> = .constant("")
        ) {
            _value = value
            self.units = units
            self.prefix = prefix
            self.placeholder = placeholder
            self.min = min
            self.max = max
            self.unitLabel = unitLabel
            _problem = problem
            let unit = value.wrappedValue.map { Format.pickUnit($0, units) } ?? units[0]
            _unitId = State(initialValue: unit.id)
            _text = State(initialValue: value.wrappedValue.map { Format.unitText($0, unit) } ?? "")
            _given = State(initialValue: .some(value.wrappedValue))
        }

        private var unit: Format.Unit { units.first { $0.id == unitId } ?? units[0] }

        var body: some View {
            HStack(spacing: 6) {
                HStack(spacing: 5) {
                    if units.count == 1, prefix { fixed }
                    TextField("", text: $text)
                        .textFieldStyle(.plain)
                        .monospacedDigit()
                        .focused($focused)
                        .modifier(Placeholder(text: text.isEmpty ? placeholder : ""))
                        .accessibilityLabel(field?.label ?? Text(placeholder))
                        .accessibilityHint(units.count == 1 ? Text(unit.label == "$" ? "In dollars" : "In \(unit.label)") : field?.hint ?? Text(""))
                    if units.count == 1, !prefix { fixed }
                }
                .padding(.horizontal, 9)
                .modifier(InputBox(focused: focused))
                if units.count > 1 {
                    Select(units.map { Option($0.id, $0.label) }, value: $unitId, label: unitLabel).fixedSize()
                }
            }
            .frame(maxWidth: 320, alignment: .leading)
            .onChange(of: text) { report() }
            .onChange(of: unitId) { report() }
            .onChange(of: value) { _, now in if given != .some(now) { set(now) } }
        }

        private var fixed: some View { Text(unit.label).foregroundStyle(Theme.ink2).accessibilityHidden(true) }

        private func report() {
            switch Format.parseUnitValue(text, unit, min: min, max: max) {
            case .invalid(let reason): problem = reason
            case .empty: give(nil)
            case .value(let base): give(base)
            }
        }

        private func give(_ next: Double?) {
            problem = ""
            given = .some(next)
            if value != next { value = next }
        }

        private func set(_ next: Double?) {
            given = .some(next)
            let unit = next.map { Format.pickUnit($0, units) } ?? unit
            unitId = unit.id
            text = next.map { Format.unitText($0, unit) } ?? ""
            problem = ""
        }
    }

    // MARK: things to take elsewhere

    /// "Copy", which says "Copied" for two seconds once it worked.
    struct CopyButton: View {
        let value: String
        var small = false
        /// What is copied, for VoiceOver.
        var what = ""
        @State private var copied = 0
        @Environment(\.kitCopied) private var onCopied

        var body: some View {
            SwiftUI.Button {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(value, forType: .string)
                copied += 1
                AccessibilityNotification.Announcement("Copied.").post()
                onCopied?()
            } label: {
                // Both labels take part in the layout, so the button keeps its width.
                ZStack {
                    label("Copy", .copy).opacity(copied > 0 ? 0 : 1)
                    label("Copied", .check).opacity(copied > 0 ? 1 : 0)
                }
            }
            .buttonStyle(.kit(small: small))
            .accessibilityLabel(what.isEmpty ? "Copy" : "Copy \(what)")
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

    /// A value to take elsewhere (a link, a token, an address) with a Copy button.
    struct CopyField: View {
        let label: String
        let value: String
        var hint: (any KitText)?
        init(_ label: String, value: String, hint: (any KitText)? = nil) { self.label = label; self.value = value; self.hint = hint }

        var body: some View {
            Field(label, hint: hint) {
                HStack(spacing: 8) {
                    // The value as a tooltip, for a field that is too narrow. (A tooltip takes the place of the hint for VoiceOver, and the
                    // label that of the text: both are said again.)
                    TextInput(.constant(value), mono: true, readOnly: true).help(value).accessibilityValue(value).accessibilityHint(hint?.kitText ?? Text(""))
                    CopyButton(value: value, what: label)
                }
            }
        }
    }

    /// Text of several lines to take elsewhere (a command, a settings file): wraps instead of scrolling.
    struct CopyBlock: View {
        let label: String
        let value: String
        var hint: (any KitText)?
        init(_ label: String, value: String, hint: (any KitText)? = nil) { self.label = label; self.value = value; self.hint = hint }

        var body: some View {
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Text(label).font(.kitLabel)
                    Spacer()
                    CopyButton(value: value, small: true, what: label)
                }
                Text(value)
                    .font(.kitMono)
                    .lineSpacing(3)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .background(Theme.surface2, in: .rect(cornerRadius: Theme.radiusSmall))
                if let hint { Note(hint) }
            }
        }
    }
}
