import Foundation

/// From the store to the server (src/account/transfer.ts): the capture that BoardSync saves, and the upload of a whole
/// board as a new one (copying this Mac's board into an account, "Keep mine as a copy").
///
/// The server only takes asset ids matching Contract.isId, while an opened .qwb file may carry any string: such ids are
/// replaced in what is sent (not in the store).
enum BoardTransfer {
    /// `held` ids (failed downloads) stay listed even when nothing references them any more, so that an undo cannot
    /// find its file deleted on the server.
    @MainActor
    static func createCapture(_ store: Store, _ held: some Sequence<String> = []) -> @MainActor () -> Capture {
        createCapture(document: { store.toDocument() }, prefs: { store.prefs }, theme: { store.theme }, asset: { store.assets.get($0) }, held)
    }

    @MainActor
    static func createCapture(
        document: @escaping @MainActor () -> DocumentData, prefs: @escaping @MainActor () -> Style, theme: @escaping @MainActor () -> ThemeName,
        asset: @escaping @MainActor (String) -> Asset?, _ held: some Sequence<String> = []
    ) -> @MainActor () -> Capture {
        let kept = Array(held)
        /// original id -> id sent to the server, and back
        var sent: [String: String] = [:]
        var original: [String: String] = [:]
        func rename(_ id: String) -> String {
            if Contract.isId(id) { return id }
            if let safe = sent[id] { return safe }
            let safe = Serialize.randomId()
            sent[id] = safe
            original[safe] = id
            return safe
        }
        return {
            let doc = document()
            var ids = OrderedIds()
            let elements = doc.elements.map { el -> WBElement in
                guard let id = el.assetId else { return el }
                let safe = rename(id)
                ids.insert(safe)
                return safe == id ? el : withAsset(el, safe)
            }
            for id in kept { ids.insert(rename(id)) }
            return Capture(
                content: Capture.Content(elements: elements, camera: doc.camera, prefs: prefs(), theme: theme()), assetIds: ids.list,
                asset: { id in
                    guard let found = asset(original[id] ?? id) else { return nil }
                    return found.id == id ? found : Asset(id: id, data: found.data, mime: found.mime, name: found.name)
                })
        }
    }

    private static func withAsset(_ el: WBElement, _ id: String) -> WBElement {
        el.with { data in
            switch data.content {
            case .image(_, let page): data.content = .image(assetId: id, page: page)
            case .file(_, let name, let mime, let size): data.content = .file(assetId: id, name: name, mime: mime, size: size)
            default: break
            }
        }
    }

    /// A name the server takes: trimmed, without the characters it refuses, within the limit.
    static func boardName(_ name: String, _ suffix: String = "") -> String {
        let plain = Wire.plainName(name).trimmingCharacters(in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: "\u{FEFF}")))
        return Wire.cut(plain.isEmpty ? "Board" : plain, Contract.boardNameMax - suffix.utf16.count) + suffix
    }

    struct Uploaded: Equatable, Sendable {
        var meta: BoardMeta
        /// Files that are not in the new board (too large, or never downloaded).
        var skipped: Int
    }

    /// Creates a board holding `capture`. On failure the half-made board is removed again (best effort).
    @MainActor
    static func uploadBoard(_ api: any BoardApi, _ name: String, _ capture: Capture) async throws -> Uploaded {
        var meta = try await api.createBoard(boardName(name), nil)
        do {
            var sent = Set<String>()
            var tooLarge = Set<String>()
            func upload(_ id: String) async throws {
                guard let asset = capture.asset(id), !tooLarge.contains(id) else { return }
                if asset.data.count > Contract.maxAssetBytes {
                    tooLarge.insert(id)
                    return
                }
                do {
                    try await api.putAsset(meta.id, id, asset)
                    sent.insert(id)
                } catch let error as ApiFailure where error.code == "too_large" {
                    tooLarge.insert(id)
                }
            }
            for id in capture.assetIds { try await upload(id) }
            let body = await Capture.encode(capture.content, version: meta.version, assetIds: capture.assetIds)
            let saved = try await api.saveBoard(meta.id, body)
            for id in saved.missingAssets { try await upload(id) }
            meta.version = saved.version
            return Uploaded(meta: meta, skipped: capture.assetIds.filter { !sent.contains($0) }.count)
        } catch {
            try? await api.deleteBoard(meta.id)
            throw error
        }
    }
}
