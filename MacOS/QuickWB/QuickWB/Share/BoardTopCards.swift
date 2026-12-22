import SwiftUI

/// The cards at the top right of a board kept on the server: the account menu, who else is here, and Share (for a guest
/// "Sign in", then Share with what they may do: export and save to a file). Hidden while exporting, as on the web.
/// For the trailing side of BoardChromeView.
struct BoardTopCards: View {
    let app: BoardApp
    let rules: ChromeRules
    let session: BoardSession

    var body: some View {
        if app.state.mode != .export {
            if let mine = session as? SignedInBoard {
                AccountCard(app: app, username: mine.session.user.username).reportsChrome("account", in: app.chrome)
                people(mine.live?.room) { [api = mine.session.api] in api.avatarUrl($0) }
            } else if let guest = session as? GuestBoard {
                people(guest.live?.room) { [api = guest.guest.account] in api.avatarUrl($0) }
                SignInCard(showsLabel: rules.showsShareLabel) { Task { await guest.signIn() } }.reportsChrome("signin", in: app.chrome)
            }
            ShareCard(app: app, showsLabel: rules.showsShareLabel).reportsChrome("share", in: app.chrome)
        }
    }

    @ViewBuilder private func people(_ room: LiveRoom?, _ avatarUrl: @escaping (LivePeer) -> URL?) -> some View {
        // Reported outside the id: the bar of the last room goes after the one of the next has come.
        if let room, rules.showsPeople {
            PeersBarView(room: room, avatarUrl: avatarUrl).id(ObjectIdentifier(room)).reportsChrome("people", in: app.chrome)
        }
    }
}

/// The button of the account menu.
struct AccountCard: View {
    let app: BoardApp
    let username: String

    var body: some View {
        KitMenuButton("Account: \(username)", entries: { app.accountMenu?() ?? [] }) {
            IconView(.user, size: 15, weight: .medium)
                .foregroundStyle(Theme.ink2)
                .frame(width: WindowMetrics.barHeight, height: WindowMetrics.barHeight)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .chromeCard()
        .help("Account: \(username)")
    }
}

/// "Sign in" of a guest.
struct SignInCard: View {
    let showsLabel: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                IconView(.user, size: 14, weight: .medium)
                if showsLabel { Text("Sign in") }
            }
            .padding(.horizontal, showsLabel ? 13 : 11)
            .frame(height: WindowMetrics.barHeight)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(Theme.ink)
        .chromeCard()
        .help("Sign in to keep this board in your account")
        .accessibilityLabel("Sign in")
    }
}

/// Share: the dialog of a board of the account, else a small menu with the ways to hand a board on.
struct ShareCard: View {
    let app: BoardApp
    let showsLabel: Bool

    var body: some View {
        if let share = app.chromeModel.share {
            Button(action: share) { label(.people) }
                .buttonStyle(ShareCardStyle())
                .help("Share or export this board")
                .accessibilityLabel("Share")
        } else {
            KitMenuButton("Share: export or save to a file", entries: { MainMenu.shareEntries(app) }) { label(.export) }
            .buttonStyle(ShareCardStyle())
            .help("Share: export or save to a file")
        }
    }

    private func label(_ icon: Icon) -> some View {
        HStack(spacing: 6) {
            IconView(icon, size: 13, weight: .semibold)
            if showsLabel { Text("Share") }
        }
        .padding(.horizontal, showsLabel ? 14 : 11)
        .frame(height: WindowMetrics.barHeight)
    }
}

private struct ShareCardStyle: ButtonStyle {
    @State private var hovered = false
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(Theme.accentInk)
            .contentShape(.rect)
            // Solid: tinted glass turns grey while the window is not in front.
            .background(Theme.accent, in: .rect(cornerRadius: Theme.chromeRadius))
            .brightness(configuration.isPressed ? -0.08 : hovered ? 0.05 : 0)
            .onHover { hovered = $0 }
    }
}
