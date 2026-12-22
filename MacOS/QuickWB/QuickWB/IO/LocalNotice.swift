import SwiftUI

/// A quiet line at the bottom of a board kept on this Mac: another window has it (src/io/persist.ts mountOtherTabNotice),
/// or its file could not be read. Goes by itself once this window saves, or with its button.
struct LocalNoticeView: View {
    let persistence: LocalPersistence
    @State private var dismissed: Set<String> = []

    private var text: String? {
        let all = [persistence.problem, persistence.otherTabOpen ? LocalPersistence.otherTabNotice : nil]
        return all.compactMap { $0 }.first { !dismissed.contains($0) }
    }

    var body: some View {
        ZStack {
            if let text {
                Pill(text: text) { dismissed.insert(text) }.transition(.opacity)
            }
        }
        .animation(.easeInOut(duration: 0.15), value: text)
    }

    struct Pill: View {
        let text: String
        let onDismiss: () -> Void

        var body: some View {
            HStack(spacing: 6) {
                Text(text)
                    .font(.kitSmall)
                    .foregroundStyle(Theme.ink2)
                    .fixedSize(horizontal: false, vertical: true)
                Kit.IconButton("Dismiss", icon: .close, size: 11, action: onDismiss)
            }
            .padding(.leading, 14)
            .padding(.trailing, 4)
            .padding(.vertical, 3)
            .panelCard(cornerRadius: 12)
            .frame(maxWidth: 640)
            .accessibilityElement(children: .contain)
        }
    }
}
