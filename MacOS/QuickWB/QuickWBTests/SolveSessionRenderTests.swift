import AppKit
import SwiftUI
import XCTest
@testable import QuickWB

/// Pictures of the Solve card, its pills, the thinking panel and the quick settings (RENDER_DIR).
@MainActor final class SolveSessionRenderTests: XCTestCase {
    typealias T = SolveSessionSupport
    private var attached: SolveSettingsStore.Attachment?

    override func setUp() async throws {
        try XCTSkipIf(ProcessInfo.processInfo.environment["RENDER_DIR"] == nil, "only with RENDER_DIR")
        SolveSettingsStore.forgetAccount()
        attached = SolveSettingsStore.useAccountSettings(T.own.account) { _ in }
    }

    override func tearDown() async throws { SolveSettingsStore.forgetAccount() }

    private var kept: [SolveBoardHarness] = []

    private func card(aiOff: [AiTool] = [], _ change: (BoardSolve, BoardApp) -> Void = { _, _ in }) -> BoardSolve {
        let board = SolveBoardHarness()
        kept.append(board)
        let solve = BoardSolve(board.app, aiOff: aiOff)
        board.store.setTool(.solve)
        change(solve, board.app)
        return solve
    }

    nonisolated private static let summary = """
        **Reading the board**

        The highlighted area shows the equation 2x + 3 = 11, written by hand, with a line under it. There is nothing else in the picture.

        **Solving it**

        Subtracting 3 from both sides gives 2x = 8, and halving that gives x = 4. I check it: 2 · 4 + 3 = 11, which is right. The answer should go to the right of the line, where there is room, in the colour of the writing.
        """

    private func thinking(_ solve: BoardSolve, _ text: String = summary, live: Bool = false) {
        solve.bar.thinking.begin()
        solve.bar.thinking.append(text)
        if !live { solve.bar.thinking.finish(Rect(x: 0, y: 0, w: 10, h: 10)) }
    }

    private func working(_ app: BoardApp, _ message: String) {
        app.store.setSolve(SolveState(rect: Rect(x: 0, y: 0, w: 1, h: 1), phase: .working, message: message))
    }

    func testCards() async throws {
        let empty = card(), typed = card { s, _ in s.bar.question.setQuestionDraft("What is the slope of this line?") }
        let long = card { s, _ in
            s.bar.question.setQuestionDraft(
                "Look at the triangle on the left. Which of the three angles is the largest one, and how do you know?\nThen draw the height from the top corner.\n\nWrite the length next to it, and say how you found it.\nThen do the same for the other two corners.\nThank you.")
            s.bar.question.setPendingSelection(Rect(x: 0, y: 0, w: 10, h: 10))
        }
        let blocked = card(aiOff: [.solve]), after = card { s, _ in self.thinking(s) }
        try await ShellRenderTests.render("solve-cards", width: 500, VStack(spacing: 24) {
            ForEach(Array([empty, typed, long, blocked, after].enumerated()), id: \.offset) { SolveBarView(model: $0.element.bar) }
        }.padding(30))
        attached?.detach()
        attached = SolveSettingsStore.useAccountSettings(nil) { _ in }
        let noKey = card()
        try await ShellRenderTests.render("solve-nokey", width: 500, SolveBarView(model: noKey.bar).padding(30))
    }

    func testPills() async throws {
        let reading = card { self.working($1, "Reading the board…") }
        let busy = card { s, app in
            self.thinking(s, live: true)
            s.bar.panel.close()
            self.working(app, "Thinking…")
        }
        let done = card { s, app in
            app.store.setTool(.select)
            self.thinking(s)
        }
        try await ShellRenderTests.render("solve-pills", width: 500, VStack(spacing: 24) {
            ForEach(Array([reading, busy, done].enumerated()), id: \.offset) { SolveBarView(model: $0.element.bar) }
            HandwritingStatusView(message: Handwriting.Msg.reading) {}
        }.padding(30))
    }

    func testPanels() async throws {
        let waiting = card { s, _ in s.bar.thinking.begin(); s.bar.panel.toggle() }
        let live = card { self.thinking($0, "Reading the board.", live: true); _ = $1 }
        let done = card { s, _ in self.thinking(s); s.bar.panel.toggle() }
        let long = card { s, _ in self.thinking(s, String(repeating: Self.summary + "\n\n", count: 6)); s.bar.panel.toggle() }
        try await ShellRenderTests.render("solve-panels", width: 760, height: 560, HStack(alignment: .top, spacing: 20) {
            VStack(spacing: 20) {
                ForEach(Array([waiting, live, done].enumerated()), id: \.offset) { ThinkingPanelView(panel: $0.element.bar.panel) }
            }
            ThinkingPanelView(panel: long.bar.panel)
        }.padding(20).frame(maxHeight: .infinity, alignment: .top))
        try await ShellRenderTests.render("solve-quick", width: 440, SolveQuickSettings(openAccount: {}, done: {}))
    }

    func testOverTheBoard() async throws {
        let solve = card { s, app in
            s.bar.question.setQuestionDraft("Why?")
            self.thinking(s)
            s.bar.panel.toggle()
            app.store.setViewport(Viewport(w: 1000, h: 640))
        }
        try await ShellRenderTests.render("solve-chrome", width: 1000, height: 640, SolveChrome(solve: solve, leading: 0).coordinateSpace(.named(ChromeLayout.space)))
        try await ShellRenderTests.render("solve-chrome-narrow", width: 700, height: 420, SolveChrome(solve: solve, leading: 250).coordinateSpace(.named(ChromeLayout.space)))
    }
}
