import SwiftUI

extension Kit {
    /// How much of a limit is used. Turns to the danger colour from 85%. `text` says the value in words ("182 MB of
    /// 2 GB") to VoiceOver.
    struct Meter: View {
        let label: String
        let value: Double
        let max: Double
        var text: String?
        init(_ label: String, value: Double, max: Double, text: String? = nil) { self.label = label; self.value = value; self.max = max; self.text = text }

        private var ratio: Double { let top = max > 0 ? max : 1; return Swift.min(top, Swift.max(0, value)) / top }

        var body: some View {
            GeometryReader { box in
                Capsule().fill(Theme.surface3).overlay(alignment: .leading) {
                    // Something stored always shows, however little.
                    if ratio > 0 { Capsule().fill(ratio >= 0.85 ? Theme.danger : Theme.accent).frame(width: Swift.max(6, box.size.width * ratio)) }
                }
            }
            .frame(height: 6)
            .animation(.easeOut(duration: 0.25), value: ratio)
            .accessibilityElement()
            .accessibilityLabel(label)
            .accessibilityValue(text ?? "\(Int((ratio * 100).rounded())) percent")
        }
    }

    enum StatusTone: Sendable { case info, ok, problem }

    /// What happened, for the line beside a Save button. `.ok` and `.info` fade after a few seconds; a `.problem`
    /// stays until the next say(), and so does anything said with `stay`. "" clears.
    @MainActor @Observable final class Status {
        private(set) var text = ""
        private(set) var tone = StatusTone.info
        @ObservationIgnored private var timer: Task<Void, Never>?

        func say(_ message: String, _ tone: StatusTone = .info, stay: Bool = false) {
            timer?.cancel()
            text = message
            self.tone = tone
            guard !message.isEmpty else { return }
            AccessibilityNotification.Announcement(message).post()
            guard tone != .problem, !stay else { return }
            timer = Task { [weak self] in
                try? await Task.sleep(for: .seconds(4))
                if !Task.isCancelled { self?.text = "" }
            }
        }
    }

    struct InlineStatus: View {
        let status: Status
        init(_ status: Status) { self.status = status }

        var body: some View {
            HStack(alignment: .firstTextBaseline, spacing: 5) {
                if !status.text.isEmpty {
                    if status.tone == .ok { IconView(.check, size: 11, weight: .semibold) }
                    if status.tone == .problem { Image(systemName: "exclamationmark.circle.fill").font(.system(size: 11)).accessibilityHidden(true) }
                    Text(status.text).fixedSize(horizontal: false, vertical: true)
                }
            }
            .font(.kitSmall)
            .foregroundStyle(status.tone == .problem ? Theme.dangerText : Theme.ink2)
            .animation(.easeOut(duration: 0.15), value: status.text)
        }
    }

    /// What a list shows before it has anything in it: what belongs here and how to add the first.
    struct EmptyState<Action: View>: View {
        let icon: Icon
        let title: String
        var text: (any KitText)?
        fileprivate var failed = false
        let action: Action
        @Environment(\.kitFlush) private var flush

        init(icon: Icon, title: String, text: (any KitText)? = nil, @ViewBuilder action: () -> Action = { EmptyView() }) {
            self.icon = icon
            self.title = title
            self.text = text
            self.action = action()
        }

        var body: some View {
            HStack(alignment: text == nil && Action.self == EmptyView.self ? .center : .top, spacing: 14) {
                IconView(icon, size: 16)
                    .foregroundStyle(failed ? Theme.dangerText : Theme.ink2)
                    .frame(width: 38, height: 38)
                    .background(failed ? Theme.dangerWash : Theme.surface2, in: .rect(cornerRadius: Theme.radius))
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.system(size: 13, weight: .semibold))
                    if let text { text.kitText.font(.kitSmall).foregroundStyle(Theme.ink2).lineSpacing(2).frame(maxWidth: 440, alignment: .leading) }
                    if Action.self != EmptyView.self { action.padding(.top, 10) }
                }
                .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, flush ? Theme.pad : 0)
            .padding(.vertical, flush ? 16 : 0)
            .accessibilityElement(children: .contain)
        }
    }

    /// Something could not be loaded: what, why, and a way to try again.
    struct ErrorState: View {
        let title: String
        var text: String?
        var onRetry: (@MainActor () async -> Void)?
        init(title: String, text: String? = nil, onRetry: (@MainActor () async -> Void)? = nil) { self.title = title; self.text = text; self.onRetry = onRetry }

        var body: some View {
            if let onRetry {
                failed(EmptyState(icon: .warning, title: title, text: text) { Button("Try again", action: onRetry) })
            } else {
                failed(EmptyState(icon: .warning, title: title, text: text))
            }
        }

        private func failed<A: View>(_ state: EmptyState<A>) -> EmptyState<A> {
            var state = state
            state.failed = true
            return state
        }
    }

    /// Grey bars in the shape of what is loading: `lines` of text, or `rows` of a list (a circle and two lines each).
    struct Skeleton: View {
        var lines = 3
        var rows = 0
        @Environment(\.kitFlush) private var flush
        @Environment(\.accessibilityReduceMotion) private var still
        @State private var dim = false

        private static let widths: [CGFloat] = [0.62, 1, 0.84, 0.70, 0.92]

        var body: some View {
            VStack(alignment: .leading, spacing: rows > 0 ? 18 : 10) {
                if rows > 0 {
                    ForEach(0..<rows, id: \.self) { _ in
                        HStack(spacing: 12) {
                            Circle().fill(Theme.surface3).frame(width: 30, height: 30)
                            VStack(alignment: .leading, spacing: 8) { line(0); line(3) }.frame(maxWidth: 260)
                        }
                    }
                } else {
                    ForEach(0..<lines, id: \.self) { line($0) }
                }
            }
            .padding(.horizontal, flush ? Theme.pad : 0)
            .padding(.vertical, flush ? 16 : 0)
            .opacity(dim ? 0.55 : 1)
            .animation(still ? nil : .easeInOut(duration: 0.8).repeatForever(autoreverses: true), value: dim)
            .onAppear { dim = !still }
            .accessibilityElement()
            .accessibilityLabel("Loading")
        }

        private func line(_ i: Int) -> some View {
            Capsule().fill(Theme.surface3).frame(height: 9).frame(maxWidth: .infinity)
                .scaleEffect(x: Self.widths[i % Self.widths.count], anchor: .leading)
        }
    }

    /// Content that comes from the server. Keep it in @State; LoaderView shows it and starts it.
    @MainActor @Observable final class Loader<T> {
        private(set) var value: T?
        private(set) var error: String?
        private(set) var loading = false
        @ObservationIgnored private var load: () async throws -> T
        @ObservationIgnored private let failed: (Error) -> Bool
        @ObservationIgnored private var run = 0

        /// `failed` sees every failure first; true when it was dealt with (the session ended).
        init(failed: @escaping (Error) -> Bool = { _ in false }, _ load: @escaping () async throws -> T) {
            self.load = load
            self.failed = failed
        }

        /// Load again (after a change, or to retry). What is shown stays until the new content is there.
        func reload() async {
            run += 1
            let mine = run
            loading = true
            do {
                let got = try await load()
                guard mine == run else { return }
                value = got
                error = nil
            } catch {
                guard mine == run else { return }
                if !(error is CancellationError), !failed(error) {
                    value = nil
                    self.error = Api.errorText(error)
                }
            }
            loading = false
        }

        /// Show a change at once, before or instead of loading again.
        func set(_ value: T) { self.value = value; error = nil }
    }

    /// A skeleton while `loader` loads, then `content`, or an ErrorState with "Try again".
    struct LoaderView<T, Content: View, Placeholder: View>: View {
        let loader: Loader<T>
        var problem: String
        let placeholder: Placeholder
        let content: (T) -> Content

        init(
            _ loader: Loader<T>, problem: String = "Could not load this.", @ViewBuilder content: @escaping (T) -> Content,
            @ViewBuilder skeleton: () -> Placeholder = { Skeleton() }
        ) {
            self.loader = loader
            self.problem = problem
            self.content = content
            placeholder = skeleton()
        }

        var body: some View {
            Group {
                if let value = loader.value { content(value) }
                else if let error = loader.error { ErrorState(title: problem, text: error) { await loader.reload() } }
                else { placeholder }
            }
            .task { if loader.value == nil, !loader.loading { await loader.reload() } }
        }
    }
}
