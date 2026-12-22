import SwiftUI

/// Where a board's changes are, in a word and a dot beside its name (src/account/chrome.ts). A press says more.
struct StatusView: Equatable, Sendable {
    enum Tone: Sendable { case ok, busy, problem }
    /// The machine name of the state ("saved"), for tests.
    var status: String
    var tone: Tone
    var text: String
    /// More about it (tooltip and accessible name); may be "".
    var message: String

    private static let texts = [
        "saved": "Saved", "saving": "Saving…", "retrying": "Not saved, retrying", "signedout": "Signed out", "conflict": "Conflict",
        "gone": "Board deleted", "toolarge": "Too large", "failed": "Not saved",
    ]

    /// The state of a board of the account: `status` is the raw value of SyncStatus (syncStatusView of chrome.ts).
    static func sync(_ status: String, _ message: String = "") -> StatusView {
        StatusView(status: status, tone: status == "saved" ? .ok : status == "saving" ? .busy : .problem, text: texts[status] ?? "Not saved", message: message)
    }
}

struct StatusChip: View {
    let view: StatusView
    var action: () -> Void = {}
    @State private var hovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                dot.frame(width: 14, height: 14)
                Text(view.text)
                    .font(.system(size: 11, weight: view.tone == .problem ? .semibold : .regular))
                    .foregroundStyle(view.tone == .problem ? Theme.dangerText : Theme.ink2)
                    .lineLimit(1)
                    .contentTransition(.opacity)
            }
            .padding(.leading, 3)
            .padding(.trailing, 7)
            .frame(height: 22)
            .background(hovered ? Theme.ink.opacity(0.07) : .clear, in: .capsule)
            .contentShape(.capsule)
        }
        .buttonStyle(.plain)
        .onHover { hovered = $0 }
        .animation(.easeOut(duration: 0.15), value: view.tone)
        .help(view.message.isEmpty ? view.text : view.message)
        .accessibilityLabel(view.message.isEmpty ? view.text : "\(view.text). \(view.message)")
        .accessibilityIdentifier("status-\(view.status)")
    }

    @ViewBuilder private var dot: some View {
        switch view.tone {
        case .problem:
            Image(systemName: "exclamationmark.circle.fill").font(.system(size: 13)).symbolRenderingMode(.palette).foregroundStyle(Theme.dangerInk, Theme.danger)
        case .busy: Circle().fill(Theme.accent).frame(width: 7, height: 7)
        case .ok: Circle().fill(Theme.ink3).frame(width: 7, height: 7)
        }
    }
}

/// A notice with one thing to do, over the board: "You were signed out in another window" and the like.
struct NoticeBar: View {
    let text: String
    let actionLabel: String
    let action: () -> Void
    let onDismiss: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            IconView(.warning, size: 13).foregroundStyle(Theme.dangerText)
            Text(text).font(.kitBody).fixedSize(horizontal: false, vertical: true)
            Kit.Button(actionLabel, small: true, action: { action() })
            Kit.IconButton("Dismiss", icon: .close, size: 11, action: onDismiss)
        }
        .padding(.leading, 14)
        .padding(.trailing, 6)
        .padding(.vertical, 6)
        .background(Theme.card, in: .rect(cornerRadius: 12))
        .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(Theme.dangerLine).allowsHitTesting(false) }
        .shadow(color: Theme.shadow, radius: 10, y: 4)
        .accessibilityElement(children: .contain)
    }
}
