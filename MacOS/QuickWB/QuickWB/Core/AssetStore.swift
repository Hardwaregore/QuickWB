import Foundation

/// src/core/assets.ts: in-memory registry of binary assets (image / file payloads). Persistence is elsewhere.
@MainActor
final class AssetStore {
    /// Called with the asset id whenever an asset is added or removed.
    var onChange: ((String) -> Void)?

    private var map: [String: Asset] = [:]
    /// Ids in the order they were first added.
    private var order: [String] = []

    nonisolated init() {}

    func get(_ id: String) -> Asset? { map[id] }
    func has(_ id: String) -> Bool { map[id] != nil }

    /// Add (or replace) an asset.
    func put(_ asset: Asset) {
        if map.updateValue(asset, forKey: asset.id) == nil { order.append(asset.id) }
        onChange?(asset.id)
    }

    func delete(_ id: String) {
        guard map.removeValue(forKey: id) != nil else { return }
        order.removeAll { $0 == id }
        onChange?(id)
    }

    func all() -> [Asset] { order.compactMap { map[$0] } }

    func clear() {
        let ids = order
        map.removeAll()
        order.removeAll()
        for id in ids { onChange?(id) }
    }

    /// An Asset with a fresh id.
    nonisolated static func assetFromBlob(_ blob: Data, _ name: String, _ mime: String? = nil) -> Asset {
        Asset(id: Serialize.randomId(), data: blob, mime: mime.flatMap { $0.isEmpty ? nil : $0 } ?? "application/octet-stream", name: name)
    }
}
