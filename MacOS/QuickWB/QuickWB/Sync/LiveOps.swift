import Foundation

/// How live operations change a board (server/liveops.ts, contract: ProtocolLive.swift). The room and every client
/// get exactly the same result from the same operations in the same order.

/// One raw element of a board as the room holds it, fields this client does not know included. A class, so that
/// identity tells whether the element changed; never edited.
final class LiveElement {
    let raw: JSONObject
    /// Where LiveSync keeps the sanitised element made of this one.
    var view: LiveView?
    init(_ raw: JSONObject) { self.raw = raw }
    subscript(field: String) -> JSONValue? { raw[field] }
}

/// A board as the room sees it: elements by id, and their ids bottom to top.
struct LiveDoc {
    var els: [String: LiveElement] = [:]
    var order: [String] = []
}

enum LiveOps {
    private static let forbidden: Set<String> = ["id", "type", "__proto__", "constructor", "prototype"]

    static func emptyDoc() -> LiveDoc { LiveDoc() }

    /// An element the room accepts: an object with a valid `id` and a `type`.
    static func isLiveElement(_ value: JSONValue?) -> Bool { LiveOp.isElement(value) }

    /// Builds a document from stored elements (bottom to top); invalid ones and repeated ids are skipped.
    static func docFrom(_ elements: [JSONValue]) -> LiveDoc {
        var doc = LiveDoc()
        doc.els.reserveCapacity(elements.count)
        doc.order.reserveCapacity(elements.count)
        for value in elements {
            guard isLiveElement(value), case .object(let raw) = value, let id = raw["id"]?.stringValue, doc.els[id] == nil else { continue }
            doc.els[id] = LiveElement(raw)
            doc.order.append(id)
        }
        return doc
    }

    /// The elements bottom to top.
    static func docElements(_ doc: LiveDoc) -> [JSONObject] { doc.order.compactMap { doc.els[$0]?.raw } }

    /// The element with `props` merged in and `unset` removed (see 'set' in ProtocolLive.swift).
    static func mergeProps(_ el: JSONObject, _ props: JSONObject, _ unset: [String]? = nil) -> JSONObject {
        var next = el
        for (key, value) in props where !forbidden.contains(key) {
            if key == "style", case .object(let patch) = value, case .object(let old)? = next[key] {
                next[key] = .object(old.merging(patch) { _, new in new })
            } else {
                next[key] = value
            }
        }
        for key in unset ?? [] where !forbidden.contains(key) { next[key] = nil }
        return next
    }

    enum Outcome { case applied, ignored }

    /// Applies one operation in place. `.ignored` when it did nothing because its element is gone (or the operation
    /// is malformed).
    @discardableResult
    static func applyOp(_ doc: inout LiveDoc, _ op: LiveOp) -> Outcome {
        var order = PlainOrder(ids: doc.order)
        doc.order = []
        defer { doc.order = order.ids }
        return apply(&doc.els, &order, op)
    }

    /// Applies a batch in order; returns the ids whose 'set' / 'move' were ignored because the element is gone.
    @discardableResult
    static func applyOps(_ doc: inout LiveDoc, _ ops: [LiveOp]) -> [String] {
        // Finding a place in a plain list walks it: many such changes to a large board go through a linked one.
        var structural = 0
        for op in ops { if case .set = op {} else { structural += 1 } }
        if structural > 8, doc.order.count > 200 {
            var order = LinkedOrder(doc.order)
            let ignored = applyAll(&doc.els, &order, ops)
            doc.order = order.list()
            return ignored
        }
        var order = PlainOrder(ids: doc.order)
        doc.order = []
        let ignored = applyAll(&doc.els, &order, ops)
        doc.order = order.ids
        return ignored
    }

    private static func applyAll(_ els: inout [String: LiveElement], _ order: inout some IdOrder, _ ops: [LiveOp]) -> [String] {
        var ignored: [String] = []
        for op in ops where apply(&els, &order, op) == .ignored {
            switch op {
            case .set(let id, _, _), .move(let id, _): ignored.append(id)
            default: break
            }
        }
        return ignored
    }

    private static func apply(_ els: inout [String: LiveElement], _ order: inout some IdOrder, _ op: LiveOp) -> Outcome {
        switch op {
        case .put(let el, let after):
            guard isLiveElement(.object(el)), let id = el["id"]?.stringValue else { return .ignored }
            if els.updateValue(LiveElement(el), forKey: id) == nil { order.place(id, after) }
        case .set(let id, let props, let unset):
            guard let el = els[id] else { return .ignored }
            els[id] = LiveElement(mergeProps(el.raw, props, unset))
        case .del(let id):
            guard els.removeValue(forKey: id) != nil else { return .ignored }
            order.remove(id)
        case .move(let id, let after):
            guard els[id] != nil, after != .above(id) else { return .ignored }
            order.remove(id)
            order.place(id, after)
        }
        return .applied
    }

    /// One operation from untrusted JSON, or nil.
    static func parseOp(_ value: JSONValue) -> LiveOp? { LiveOp(json: value) }

    /// A list of operations from untrusted JSON; nil when it is not a list, too long, or any entry is malformed.
    static func parseOps(_ value: JSONValue?, _ max: Int) -> [LiveOp]? { LiveOp.list(json: value, max: max) }
}

private protocol IdOrder {
    mutating func remove(_ id: String)
    /// Where a new or moved element goes: above `after`, at the bottom, or on top (also when `after` is unknown).
    mutating func place(_ id: String, _ after: LiveAfter)
}

private struct PlainOrder: IdOrder {
    var ids: [String]
    mutating func remove(_ id: String) { if let i = ids.firstIndex(of: id) { ids.remove(at: i) } }
    mutating func place(_ id: String, _ after: LiveAfter) {
        switch after {
        case .bottom: ids.insert(id, at: 0)
        case .top: ids.append(id)
        case .above(let below):
            if let i = ids.firstIndex(of: below) { ids.insert(id, at: i + 1) } else { ids.append(id) }
        }
    }
}

/// A doubly linked list over the ids: each change takes constant time.
private struct LinkedOrder: IdOrder {
    // Node 0 stands before the first id and after the last.
    private var ids: [String]
    private var next: [Int]
    private var prev: [Int]
    private var at: [String: Int]

    init(_ order: [String]) {
        let n = order.count
        ids = [""] + order
        next = Array(1...(n + 1))
        next[n] = 0
        prev = Array(-1..<n)
        prev[0] = n
        at = Dictionary(minimumCapacity: n)
        for (i, id) in order.enumerated() where at[id] == nil { at[id] = i + 1 }
    }

    mutating func remove(_ id: String) {
        guard let i = at.removeValue(forKey: id) else { return }
        next[prev[i]] = next[i]
        prev[next[i]] = prev[i]
    }

    mutating func place(_ id: String, _ after: LiveAfter) {
        let below: Int
        switch after {
        case .bottom: below = 0
        case .top: below = prev[0]
        case .above(let a): below = at[a] ?? prev[0]
        }
        let i = ids.count
        ids.append(id)
        prev.append(below)
        next.append(next[below])
        prev[next[below]] = i
        next[below] = i
        at[id] = i
    }

    func list() -> [String] {
        var out: [String] = []
        out.reserveCapacity(at.count)
        var i = next[0]
        while i != 0 {
            out.append(ids[i])
            i = next[i]
        }
        return out
    }
}
