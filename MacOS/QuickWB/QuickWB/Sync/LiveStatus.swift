import Foundation

/// How a board is kept in step with the server.
enum BoardEngine: Sendable {
    /// LiveSync.
    case live
    /// BoardSync: only this user edits it, and it is saved whole.
    case `private`
}

/// The live engine as the status beside the board's name needs it.
struct LiveState: Equatable, Sendable {
    var status: SyncStatus
    var message: String
    /// False for a viewer (or an editor who was just made one).
    var mayEdit: Bool
    /// Changes the room has not stored.
    var unsaved: Bool
    init(status: SyncStatus, message: String = "", mayEdit: Bool = true, unsaved: Bool = false) {
        self.status = status
        self.message = message
        self.mayEdit = mayEdit
        self.unsaved = unsaved
    }
}

/// What a fresh read of the record means for the open board.
struct RecordChange: Equatable, Sendable {
    enum Role: Sendable { case view, edit }
    /// The role changed that way; nil: no change.
    var role: Role?
    /// The new name, or nil when it is the same.
    var name: String?
    /// The AI tools turned off, when they changed; else nil.
    var aiOff: [AiTool]?
    /// The board is now edited live (it was saved whole until now).
    var becameLive: Bool
}

/// The decisions about a shared board that need no view (src/collab/livestatus.ts):
///  - which engine opens a board: LiveSync for a board whose record has `live`, else BoardSync;
///  - what the status beside the name says for the live engine's status;
///  - what a fresh read of the board's record changes (role, name, AI tools);
///  - the record a new LiveSync starts from when the window already holds work the room has not seen (a board that
///    became shared while open, a role change): the last state both sides agreed on, with a live position that matches
///    no room, so the engine's first connection merges three ways.
enum LiveStatus {
    /// A record with `live` is shared (members, links, an organization, a write access token): it is edited live.
    static func engineFor(_ record: BoardRecord) -> BoardEngine { record.live != nil ? .live : .private }

    /// May this person change the board? Viewers may only look.
    static func canEditRole(_ role: BoardRole) -> Bool { role != .viewer }

    /// The store's access mode for a board opened with `engine` by someone with `role`.
    static func accessMode(_ engine: BoardEngine, _ role: BoardRole) -> BoardAccessMode {
        engine == .private ? .edit : canEditRole(role) ? .live : .view
    }

    /// A whole-board save answered "this board is shared now": open it live instead.
    static func isSharedConflict(_ error: Error?) -> Bool {
        guard let error = error as? ApiFailure else { return false }
        return error.status == 409 && error.code == "shared"
    }

    static let viewOnlyText = "View only"
    static let viewOnlyMessage = "You can look at this board, but not change it."

    /// The fields of a StatusView.
    struct Shown: Equatable, Sendable {
        enum Tone: Sendable { case ok, busy, problem }
        /// The machine name of the state ("saved", "readonly").
        var status: String
        var tone: Tone
        var text: String
        var message: String
    }

    /// liveStatusView: "Saved" only when the engine says the room stored everything; a viewer sees "View only" in
    /// place of a save status.
    static func shown(_ s: LiveState) -> Shown {
        func shown(_ tone: Shown.Tone, _ text: String, _ message: String) -> Shown {
            Shown(status: s.status.rawValue, tone: tone, text: text, message: message)
        }
        func said(_ fallback: String) -> String { s.message.isEmpty ? fallback : s.message }
        switch s.status {
        case .signedout: return shown(.problem, "Signed out", said("Your session has ended. Sign in again."))
        case .gone: return shown(.problem, "No access", said("You no longer have access to this board."))
        case .toolarge: return shown(.problem, "Too large", s.message)
        case .failed: return shown(.problem, "Not saved", s.message)
        // LiveSync never reports it; kept total.
        case .conflict: return shown(.problem, "Conflict", s.message)
        case .retrying:
            guard s.unsaved else { return shown(.busy, "Reconnecting…", said("The live connection was lost. Reconnecting.")) }
            // (errorText's sentence for a request that got no answer.)
            let offline = ["cannot reach", "no connection", "offline", "network"].contains { s.message.lowercased().contains($0) }
            return shown(.problem, offline ? "Offline, retrying" : "Not saved, retrying", s.message)
        case .saving: return shown(.busy, "Saving…", "")
        case .saved:
            if !s.mayEdit { return Shown(status: "readonly", tone: .ok, text: viewOnlyText, message: viewOnlyMessage) }
            return shown(.ok, "Saved", "Everyone on this board sees your changes.")
        }
    }

    static func recordChange(engine: BoardEngine, canEdit: Bool, name: String, aiOff: [AiTool], _ record: BoardRecord) -> RecordChange {
        let edits = canEditRole(record.meta.access.role)
        return RecordChange(
            role: edits == canEdit ? nil : edits ? .edit : .view,
            name: record.meta.name == name ? nil : record.meta.name,
            aiOff: aiOff.count == record.aiOff.count && aiOff.allSatisfy(record.aiOff.contains) ? nil : record.aiOff,
            becameLive: engine == .private && engineFor(record) == .live)
    }

    /// The toast for a role change.
    static func roleChangeText(_ role: RecordChange.Role) -> String {
        role == .view ? "You can only view this board now." : "You can edit this board now."
    }

    /// Never an epoch a room makes, so the engine always starts with a merge.
    static let mergeEpoch = ""

    /// The record to start a LiveSync from when the window holds changes the room may not have: `fresh` (for its
    /// assets, access and name) with `base` as its data (the last state this window and the server agreed on) and a
    /// live position no room has. The engine's first connection then reloads the board and merges three ways (base /
    /// the room's board / what is on screen), so nothing made here since `base` is lost and nothing of anyone else's
    /// is undone.
    static func mergeStart(_ fresh: BoardRecord, _ base: BoardData?) -> BoardRecord {
        var record = fresh
        record.data = base
        record.live = LiveInfo(epoch: mergeEpoch, seq: 0)
        return record
    }

    /// The board as the window shows it now, as BoardData (for mergeStart's base).
    static func dataOf(_ elements: some Sequence<WBElement>) -> BoardData {
        BoardData(document: ["elements": .array(elements.map(\.json))], prefs: .null, theme: .null)
    }

    /// The type of a downloaded file, from its first bytes (a room reports only ids; the elements of other people may
    /// reference files this window never listed).
    static func sniffMime(_ data: Data) -> String {
        let head = [UInt8](data.prefix(256))
        func starts(_ bytes: UInt8...) -> Bool { head.starts(with: bytes) }
        if starts(0x89, 0x50, 0x4e, 0x47) { return "image/png" }
        if starts(0xff, 0xd8, 0xff) { return "image/jpeg" }
        if starts(0x47, 0x49, 0x46, 0x38) { return "image/gif" }
        if starts(0x52, 0x49, 0x46, 0x46), head.count >= 12, head[8..<12].elementsEqual([0x57, 0x45, 0x42, 0x50]) { return "image/webp" }
        if starts(0x25, 0x50, 0x44, 0x46, 0x2d) { return "application/pdf" }
        if starts(0x42, 0x4d) { return "image/bmp" }
        let text = String(String.UnicodeScalarView(head.map { Unicode.Scalar($0) }))
        // From the first "<!--" to the last "-->" is what the web app's `(<!--[\s\S]*?-->\s*)*` matches as well, but that tries
        // every way to divide a row of comments.
        let svg = #"^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*-->\s*)?<svg[\s>]"#
        if text.range(of: svg, options: [.regularExpression, .caseInsensitive]) != nil { return "image/svg+xml" }
        return "application/octet-stream"
    }

    /// Throttles a repeated message (the view-only note on every refused change): true when it may be shown.
    static func throttle(_ ms: Double, _ now: @escaping () -> Double = SystemTimers.now) -> () -> Bool {
        var last = -Double.infinity
        return {
            let t = now()
            if t - last < ms { return false }
            last = t
            return true
        }
    }
}
