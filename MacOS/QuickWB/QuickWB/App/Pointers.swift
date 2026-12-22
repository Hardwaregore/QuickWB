import Foundation

struct AccountPointer: Equatable, Sendable {
    var username: String
    var boardId: String?
    init(username: String, boardId: String? = nil) { self.username = username; self.boardId = boardId }
}

/// Every copy made of a board of this Mac into an account.
struct Copied: Equatable, Sendable {
    /// hashText() of the account and the content that was copied.
    var print: String
    /// The board it went into.
    var boardId: String
}

/// What account mode keeps on this Mac (src/account/pointers.ts, hash.ts): who was signed in and which board was
/// open last, (as hashes) which boards were copied into an account, and that signing in was offered once.
/// Nothing secret, never board contents or the API key.
enum Pointers {
    static let pointerKey = "quickwb.account"
    static let promptedKey = "quickwb.signin-prompted"
    private static let copiedKey = "quickwb.copied"
    /// Older entries are forgotten: then the question merely comes again.
    private static let copiedMax = 200

    static func readPointer() -> AccountPointer? {
        guard let v = LocalStorage.json(pointerKey), let username = v["username"]?.stringValue, !username.isEmpty else { return nil }
        return AccountPointer(username: username, boardId: v["boardId"]?.stringValue)
    }

    static func writePointer(_ pointer: AccountPointer) {
        var value: [String: JSONValue] = ["username": .string(pointer.username)]
        if let id = pointer.boardId { value["boardId"] = .string(id) }
        LocalStorage.setJSON(.object(value), pointerKey)
    }

    static func clearPointer() { LocalStorage.remove(pointerKey) }

    static func readCopied() -> [Copied] {
        guard let v = LocalStorage.json(copiedKey) else { return [] }
        return (v.arrayValue ?? [v]).compactMap { c in
            guard let print = c["print"]?.stringValue, let id = c["boardId"]?.stringValue else { return nil }
            return Copied(print: print, boardId: id)
        }
    }

    static func writeCopied(_ copied: Copied) {
        let list = (readCopied().filter { $0.print != copied.print } + [copied]).suffix(copiedMax)
        LocalStorage.setJSON(.array(list.map { ["print": .string($0.print), "boardId": .string($0.boardId)] }), copiedKey)
    }

    /// True the first time it is called on this Mac.
    static func firstVisit() -> Bool {
        guard LocalStorage.string(promptedKey) == nil else { return false }
        LocalStorage.set("1", promptedKey)
        return true
    }

    /// A short fingerprint of a long string (length plus 53 bits of cyrb53), to recognise it later without
    /// keeping it. Not for anything an attacker chooses.
    static func hashText(_ text: String) -> String {
        var a: UInt32 = 0xdead_beef
        var b: UInt32 = 0x41c6_ce57
        for c in text.utf16 {
            a = (a ^ UInt32(c)) &* 2_654_435_761
            b = (b ^ UInt32(c)) &* 1_597_334_677
        }
        // `b` mixes with the new `a`, as in the web app.
        a = ((a ^ (a >> 16)) &* 2_246_822_507) ^ ((b ^ (b >> 13)) &* 3_266_489_909)
        b = ((b ^ (b >> 16)) &* 2_246_822_507) ^ ((a ^ (a >> 13)) &* 3_266_489_909)
        let value = UInt64(b & 2_097_151) << 32 | UInt64(a)
        return "\(text.utf16.count):\(String(value, radix: 36))"
    }
}
