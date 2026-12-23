import Foundation
import ObjectiveC
import Observation

/// What the cards around one board know beyond its Store: its name and save status, the Share action, the state of
/// the cards themselves. One per BoardApp, `app.chromeModel`; the code that opened the board (Home, Share) fills it in.
@MainActor @Observable final class ChromeModel {
    /// "Guest" beside the menu button, for a visitor through a share link.
    struct Badge: Equatable {
        var icon: Icon
        var text: String
        /// More about it (tooltip).
        var help: String
    }

    @ObservationIgnored unowned let app: BoardApp

    // MARK: the card at the top left (TopBar of src/home/topbar.ts)

    private(set) var name = ""
    /// The save status; nil shows none.
    var status: StatusView?
    /// A press on the status (Share: tries again, explains).
    @ObservationIgnored var onStatus: (() -> Void)?
    var badge: Badge?
    /// Renames the board: throws the reason when it cannot. nil: the name cannot be changed here.
    var rename: ((String) async throws -> Void)?

    // MARK: Share

    /// Opens the Share dialog of a board of the account. nil: the board cannot be shared with people, and Share is a
    /// small menu with Export and Save to file (ShareMenuButton).
    var share: (() -> Void)?

    // MARK: the cards

    /// A control in one of them has the focus of SwiftUI.
    @ObservationIgnored var focused = false
    /// Which group of the toolbar shows its tools.
    var openGroup: ToolGroup?
    /// The tool each group shows and picks.
    var lastPen = ToolId.pen
    var lastShape = ToolId.rect
    var lastLine = ToolId.arrow

    @ObservationIgnored private(set) lazy var style = StylePanelModel(app)
    @ObservationIgnored private(set) lazy var export = ExportBarModel(app)

    init(_ app: BoardApp) { self.app = app }

    /// The name in the card and as the window's title.
    func setName(_ next: String) {
        name = next
        app.window.title = next.isEmpty ? Constants.appName : next
    }

    /// Asks for another name and applies it.
    func askRename() async {
        // (Kept until the answer is there, also when the board is left meanwhile.)
        let app = app
        guard let rename, !app.window.hasModal else { return }
        let before = name
        // The same sentence that the status shows, such as "Saved on this Mac."
        let note = status.map { $0.message.isEmpty ? $0.text : $0.message }
        _ = await app.window.prompt(
            title: "Rename board", label: "Board name", value: before, hint: note, maxLength: Contract.boardNameMax, confirmLabel: "Rename"
        ) { [weak self, app] next in
            defer { withExtendedLifetime(app) {} }
            guard !next.isEmpty, next != before else { return "" }
            do { try await rename(next) } catch is CancellationError { throw CancellationError() } catch {
                let text = Api.errorText(error)
                return text.isEmpty ? "Could not rename the board." : text
            }
            self?.setName(next)
            return ""
        }
    }

    /// A click on the name or the status: rename, except that a status that needs attention keeps its own action.
    func pressStatus() {
        if rename != nil, status?.tone != .problem { Task { [weak app] in if app != nil { await askRename() } } } else { onStatus?() }
    }
}

private nonisolated(unsafe) var chromeKey: UInt8 = 0

extension BoardApp {
    var chromeModel: ChromeModel {
        if let known = objc_getAssociatedObject(self, &chromeKey) as? ChromeModel { return known }
        let made = ChromeModel(self)
        objc_setAssociatedObject(self, &chromeKey, made, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        return made
    }
}

extension StatusView {
    /// The state of a board kept on this Mac (localStatusView of src/home/topbar.ts). `status`: "saved", "saving",
    /// "failed", or "off" when nothing is saved here; `otherWindow`: because it is open somewhere else.
    static func local(_ status: String, otherWindow: Bool = false) -> StatusView {
        switch status {
        case "saved": return StatusView(status: status, tone: .ok, text: "Saved", message: "Saved on this Mac.")
        case "saving": return StatusView(status: status, tone: .busy, text: "Saving…", message: "Saving on this Mac.")
        case "failed":
            return StatusView(
                status: status, tone: .problem, text: "Not saved",
                message: "This Mac could not store the board (is its disk full?). Save it to a file to keep it.")
        default:
            return StatusView(
                status: status, tone: .problem, text: "Not saved",
                message: otherWindow ? "This board is open in another window, so changes made here are not saved."
                    : "This Mac cannot store the board. Save it to a file to keep it.")
        }
    }
}
