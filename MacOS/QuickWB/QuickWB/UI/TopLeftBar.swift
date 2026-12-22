import SwiftUI

/// Beside the menu button: the way home, the board's name and where its changes are (src/home/topbar.ts).
struct TopLeftBar: View {
    let app: BoardApp
    var rules = ChromeRules()

    private var model: ChromeModel { app.chromeModel }

    /// Nothing to show: a guest whose board has no name yet.
    private var isEmpty: Bool { app.linkGuest && model.badge == nil && model.status == nil && (model.name.isEmpty || !rules.showsName) }

    var body: some View {
        if app.state.mode != .export, !isEmpty {
            HStack(spacing: 2) {
                if let badge = model.badge { GuestBadge(badge: badge) }
                if !app.linkGuest {
                    ChromeButton("All boards", icon: .boards, command: .home) { app.actions.goHome() }
                }
                BoardNameView(model: model, rules: rules)
            }
            .padding(.horizontal, 4)
            .frame(height: WindowMetrics.barHeight)
            .chromeCard()
            .reportsChrome("topleft", in: app.chrome)
        }
    }
}

private struct GuestBadge: View {
    let badge: ChromeModel.Badge

    var body: some View {
        HStack(spacing: 4) {
            IconView(badge.icon, size: 11).foregroundStyle(Theme.ink2)
            Text(badge.text).font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.ink)
        }
        .padding(.leading, 6)
        .padding(.trailing, 8)
        .frame(height: 22)
        .background(Theme.ink.opacity(0.07), in: .capsule)
        .padding(.leading, 3)
        .help(badge.help)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(badge.text). \(badge.help)")
    }
}

/// The name over the save status; a click on either renames the board.
private struct BoardNameView: View {
    let model: ChromeModel
    let rules: ChromeRules
    @State private var hovered = false

    private var renames: Bool { model.rename != nil }
    private var showsName: Bool { rules.showsName && !model.name.isEmpty }

    var body: some View {
        if showsName || model.status != nil {
            VStack(alignment: .leading, spacing: 0) {
                if showsName {
                    Button { if renames { Task { await model.askRename() } } } label: {
                        Text(model.name)
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(Theme.ink)
                            .underline(hovered && renames, color: Theme.ink3)
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .frame(height: 15)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .allowsHitTesting(renames)
                    .frame(maxWidth: rules.nameWidth, alignment: .leading)
                    .fixedSize(horizontal: true, vertical: false)
                    .padding(.horizontal, 6)
                    .help(renames ? "\(model.name) (click to rename)" : model.name)
                    .accessibilityLabel(renames ? "Rename \(model.name)" : model.name)
                }
                if let status = model.status {
                    SaveStatus(view: status, compact: showsName, showsText: rules.showsName || status.status == "readonly") { model.pressStatus() }
                }
            }
            .padding(.trailing, showsName ? 4 : 0)
            .onHover { hovered = $0 }
            .pointerStyle(renames ? .link : nil)
        }
    }
}

/// StatusChip, low enough to stand under a name, and only its dot in a narrow window. A viewer's board says so in
/// words ("readonly", src/collab/liveboard.css).
private struct SaveStatus: View {
    let view: StatusView
    var compact: Bool
    var showsText: Bool
    let action: () -> Void
    @State private var hovered = false

    private var problem: Bool { view.tone == .problem }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 4) {
                dot.frame(width: 12, height: 12)
                if showsText {
                    Text(view.text)
                        .font(.system(size: 11, weight: problem ? .semibold : .regular))
                        .foregroundStyle(problem ? Theme.dangerText : Theme.ink2)
                        .lineLimit(1)
                        .fixedSize()
                        .contentTransition(.opacity)
                }
            }
            .padding(.leading, showsText ? 3 : 4)
            .padding(.trailing, showsText ? 7 : 4)
            .frame(minWidth: showsText ? 0 : 24, minHeight: compact ? 14 : 24)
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
        if view.status == "readonly" {
            IconView(.eye, size: 9, weight: .medium).foregroundStyle(Theme.ink2)
        } else {
            switch view.tone {
            case .problem:
                Image(systemName: "exclamationmark.circle.fill").font(.system(size: 11)).symbolRenderingMode(.palette)
                    .foregroundStyle(Theme.dangerInk, Theme.danger)
            case .busy: Circle().fill(Theme.accent).frame(width: 7, height: 7)
            case .ok: Circle().fill(Theme.ink3).frame(width: 7, height: 7)
            }
        }
    }
}
