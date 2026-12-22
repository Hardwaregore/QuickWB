import Network
import SwiftUI

/// What a window shows: nothing for a moment while the server is asked who is signed in, then the route's screen.
struct RootView: View {
    let window: WindowModel

    var body: some View {
        ZStack {
            Theme.bg
            // A board stays where it is, only its cards move (BoardFrame).
            content.id(window.viewID).padding(.top, window.route.isBoard || window.route.isShare ? 0 : window.titleBarDrop)
        }
        // NSHostingView makes the window as large as what is in it needs at least, whatever its sizingOptions: the size of a
        // window is the user's.
        .frame(minWidth: 0, maxWidth: .infinity, minHeight: 0, maxHeight: .infinity, alignment: .topLeading)
        .overlay(alignment: .bottom) { ToastStack(window: window) }
        .ignoresSafeArea()
        .environment(window)
        .font(.kitBody)
        .foregroundStyle(Theme.ink)
        .tint(Theme.accent)
        .task(id: window.viewID) { await window.prepare() }
    }

    @ViewBuilder private var content: some View {
        if let visit = window.visit {
            if needsServer(visit) { OfflineView(window: window) } else { Screens.view(window, visit) }
        } else {
            OpeningView()
        }
    }

    /// The very first launch, or a share link, with no QuickWB server to be reached. Later on there are boards on this Mac
    /// and the account's copies: HomeScreen shows them and says that it is offline.
    private func needsServer(_ visit: Visit) -> Bool {
        guard visit.startup == .none else { return false }
        return window.route.isShare || !(AppModel.shared.serverSeen || AppModel.shared.worksAlone)
    }
}

/// Shown only when the answer takes a while: a flash of a spinner reads as slower than a blank page.
struct OpeningView: View {
    @State private var late = false

    var body: some View {
        ZStack {
            VStack(spacing: 0) {
                WindowDragArea().frame(height: WindowMetrics.titleBar)
                Spacer()
            }
            if late { ProgressView().controlSize(.small).accessibilityLabel("Opening") }
        }
        .task {
            try? await Task.sleep(for: .seconds(0.7))
            withAnimation { late = true }
        }
    }
}

/// No server: try again, or go on with boards kept on this Mac. Tries by itself when the network comes back.
struct OfflineView: View {
    let window: WindowModel
    @State private var trying = Kit.Work()

    private var isShare: Bool { window.route.isShare }

    var body: some View {
        VStack(spacing: 0) {
            IconView(.offline, size: 34, weight: .light)
                .foregroundStyle(Theme.ink2)
                .padding(.bottom, 18)
            Text(isShare ? "This board cannot be opened now" : "Cannot reach \(AppModel.shared.serverName)")
                .font(.kitTitle)
                .multilineTextAlignment(.center)
                .accessibilityAddTraits(.isHeader)
            Text(
                isShare
                    ? "It is kept on \(AppModel.shared.serverName), which does not answer. Check your internet connection."
                    : "Check your internet connection. Without the server you can draw on boards kept on this Mac, and sign in later."
            )
            .foregroundStyle(Theme.ink2)
            .multilineTextAlignment(.center)
            .lineSpacing(2)
            .frame(maxWidth: 380)
            .padding(.top, 6)
            HStack(spacing: 10) {
                Kit.Button(isShare ? "All boards" : "Continue without an account") {
                    AppModel.shared.worksAlone = true
                    if isShare { await window.go(.home) } else { window.reload() }
                }
                Kit.Button("Try again", kind: .primary, busyLabel: "Trying…", work: trying) { await retry() }
            }
            .padding(.top, 22)
        }
        .padding(40)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(alignment: .top) { WindowDragArea().frame(height: WindowMetrics.titleBar) }
        .task {
            var wasOff = false
            for await path in NWPathMonitor() {
                if path.status != .satisfied { wasOff = true } else if wasOff { trying.run(retry) }
            }
        }
    }

    private func retry() async {
        if await AppModel.shared.detect().startup == .none { return }
        window.reload()
    }
}
