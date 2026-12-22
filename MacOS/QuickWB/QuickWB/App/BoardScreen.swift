import SwiftUI

/// A board window: `Route.board` and `Route.share`. A share link that was joined becomes a board of the account
/// without a new view.
struct BoardScreen: View {
    let window: WindowModel
    @State private var opening: BoardOpening?

    var body: some View {
        ZStack {
            switch opening?.phase {
            case .open(let board)?: BoardFrame(board: board)
            case .account(let model)?: AccountBoardCard(model: model)
            case .share(let model)?: ShareOpenCard(model: model)
            case .waiting?, nil: OpeningView()
            }
        }
        .onAppear {
            guard opening == nil else { return }
            let started = BoardOpening(window)
            opening = started
            started.start()
        }
        .onDisappear {
            opening?.dispose()
            opening = nil
        }
    }
}

/// The board edge to edge with everything that floats over it, back to front.
struct BoardFrame: View {
    let board: OpenBoard
    @FocusState private var cardFocused: Bool

    private var app: BoardApp { board.app }

    var body: some View {
        ZStack {
            BoardCanvasView(board.canvas)
            BoardEditorsView(board.editors)
            if let session = board.session { BoardPresenceView(app: app, session: session) }
            ZStack {
                GraphEditorPanel(app: app)
                SolveChrome(solve: board.solve, leading: leading)
                BoardChromeView(app: app) { rules in
                    if let session = board.session {
                        BoardTopCards(app: app, rules: rules, session: session)
                    } else {
                        if let guest = board.local?.guest, app.state.mode != .export {
                            SignInCard(showsLabel: false) { Task { await guest.signIn() } }.reportsChrome("signin", in: app.chrome)
                        }
                        ShareButton(app: app, showsLabel: rules.showsShareLabel)
                    }
                }
                if let local = board.local { LocalNotices(local: local) }
            }
            .padding(.top, app.window.titleBarDrop)
            .focused($cardFocused)
            .onChange(of: cardFocused) { app.chromeModel.focused = $1 }
            DropHintView(drop: board.drop)
        }
        .coordinateSpace(.named(ChromeLayout.space))
        .ignoresSafeArea()
        .accessibilityElement(children: .contain)
    }

    /// What the card at the left takes: the style panel, or the panel of a graph.
    private var leading: CGFloat {
        let style = app.chromeModel.style.content == nil || app.state.mode == .export ? 0 : StylePanelView.width + Theme.gap
        return max(style, app.graphEditor?.leading ?? 0)
    }
}

/// What there is to say about a board of this Mac, above the cards at the bottom: why it is not the account, and that
/// another window has it.
private struct LocalNotices: View {
    let local: LocalBoard

    var body: some View {
        let toasts = local.app.window.toasts.count
        VStack(spacing: 8) {
            if let notice = local.guest?.notice {
                NoticeBar(text: notice.text, actionLabel: notice.actionLabel, action: notice.run, onDismiss: notice.dismiss).frame(maxWidth: 640)
            }
            LocalNoticeView(persistence: local.persistence)
        }
        .padding(.horizontal, Theme.gap)
        .padding(.bottom, max(Theme.gap + WindowMetrics.barHeight + 8, toasts == 0 ? 0 : 32 + 42 * CGFloat(toasts)))
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
        .animation(.easeOut(duration: 0.18), value: toasts)
    }
}
