import Foundation

// src/core/remote.ts: remote element changes (live collaboration) and how one element list takes them. Pure
// helpers for `Store.applyRemote`, which runs the same batch over the working copy and every history snapshot.
//
// - Element lists are immutable; a list that a batch leaves alone comes back as the same object, and elements a
//   batch leaves alone keep their identity.
// - Insertions are collected as "above this element" chains and the list is flattened once at the end, so many
//   inserts do not each splice the array.
// - Only the working copy needs a full id index. The snapshots differ little from one another, so ids are
//   followed from list to list (ListCursor) instead of indexing each of up to 200 lists again after every batch.

/// Where a new or moved element goes (`after` in protocol-live.ts).
enum RemoteAnchor: Equatable, Sendable {
    /// `after` absent: on top.
    case top
    /// `after: null`.
    case bottom
    /// Directly above this element; on top when the list does not have it.
    case above(String)
}

/// One remote change, the client-side form of protocol-live.ts LiveOp (the element is already sanitised).
///
///   put    add the element, or replace the one with its id in place. A new element goes where `after` says.
///   set    take the listed fields (WBElement.fieldNames, "style.<key>") from the element `from`; a field `from`
///          lacks is removed. Never changes the id. Ignored where the element does not exist.
///   del    remove the element.
///   order  new bottom-to-top order; unknown ids are skipped, elements not listed keep their relative order on top.
///   move   put the element where `after` says. Ignored where the element does not exist, so a snapshot only
///          moves what it holds.
///
/// 'put' and 'move' may carry `order`, the whole bottom-to-top order the batch leads to (with the element in it).
/// Then a list that lacks `after` places the element above the nearest element below it in `order` that the list
/// does hold (bottom when none), instead of on top: an undo snapshot that lacks the anchor (an element created
/// after it) keeps the order the others gave the board.
enum RemoteChange: Sendable {
    case put(WBElement, after: RemoteAnchor = .top, order: [String]? = nil)
    case set(id: String, fields: [String], from: WBElement)
    case del(String)
    case order([String])
    case move(String, after: RemoteAnchor = .top, order: [String]? = nil)
}

enum Remote {
    /// `el` with `fields` taken from `from`; `el` itself when that changes nothing.
    static func patchElement(_ el: WBElement, _ fields: [String], _ from: WBElement) -> WBElement { el.taking(fields, from: from) }
}

/// id -> first position, for the `order` of a change.
private final class OrderIndex {
    let ids: [String]
    private lazy var at: [String: Int] = {
        var m = [String: Int](minimumCapacity: ids.count)
        for (i, id) in ids.enumerated() where m[id] == nil { m[id] = i }
        return m
    }()

    init(_ ids: [String]) { self.ids = ids }

    /// Where `after` is missing from the list: above the nearest id below `id` that `has`.
    func fallbackAnchor(_ id: String, _ has: (String) -> Bool) -> RemoteAnchor {
        guard let start = at[id] else { return .top }
        var j = start - 1
        while j >= 0 {
            if ids[j] != id, has(ids[j]) { return .above(ids[j]) }
            j -= 1
        }
        return .bottom
    }
}

/// The addresses of the elements of two arrays: comparing those needs no reference counting, which matters over
/// 200 snapshots of a large board.
private func withAddresses(_ a: [WBElement], _ b: [WBElement], _ body: (UnsafeBufferPointer<UInt>, UnsafeBufferPointer<UInt>) -> Void) {
    a.withUnsafeBytes { p in b.withUnsafeBytes { q in body(p.bindMemory(to: UInt.self), q.bindMemory(to: UInt.self)) } }
}

private func sameObjects(_ a: [WBElement], _ b: [WBElement]) -> Bool {
    if a.count != b.count { return false }
    var same = true
    withAddresses(a, b) { p, q in same = p.elementsEqual(q) }
    return same
}

/// Finds ids in one list after another. The first list is looked up in its index; for the next ones only what
/// differs from the list before is recorded.
private final class ListCursor {
    private(set) var list: ElementList
    private let base: [String: Int]
    /// Ids of the first list that this one lacks, and the other way round.
    private var absent = Set<String>()
    private var extra = Set<String>()
    /// Where an id was last seen: the search starts there.
    private var seen: [String: Int] = [:]
    /// A list with a repeated id cannot be followed: from then on every list uses its own index.
    private var plain: Bool

    init(_ list: ElementList) {
        self.list = list
        base = list.byId
        plain = base.count != list.count
    }

    func move(to next: ElementList) {
        let a = list.items
        let b = next.items
        list = next
        if plain { return }
        let shorter = min(a.count, b.count)
        var head = 0
        var tail = 0
        withAddresses(a, b) { p, q in
            while head < shorter, p[head] == q[head] || a[head].data.id == b[head].data.id { head += 1 }
            let m = a.count - 1
            let n = b.count - 1
            while tail < shorter - head, p[m - tail] == q[n - tail] || a[m - tail].data.id == b[n - tail].data.id { tail += 1 }
        }
        for el in a[head..<(a.count - tail)] { if base[el.id] != nil { absent.insert(el.id) } else { extra.remove(el.id) } }
        for i in head..<(b.count - tail) {
            let id = b[i].id
            if base[id] != nil { absent.remove(id) } else { extra.insert(id) }
            seen[id] = i
        }
        plain = base.count - absent.count + extra.count != b.count
    }

    func position(_ id: String) -> Int? {
        if plain { return list.byId[id] }
        let first = base[id]
        if first == nil ? !extra.contains(id) : absent.contains(id) { return nil }
        let items = list.items
        let start = min(items.count - 1, seen[id] ?? first ?? 0)
        var low = start
        var high = start + 1
        while low >= 0 || high < items.count {
            if low >= 0 {
                if items[low].data.id == id {
                    if low != start { seen[id] = low }
                    return low
                }
                low -= 1
            }
            if high < items.count {
                if items[high].data.id == id {
                    seen[id] = high
                    return high
                }
                high += 1
            }
        }
        return nil
    }
}

/// One list being edited by one batch.
private final class ListEdit {
    /// An element inserted by this batch, with the ones later inserted directly above it.
    final class Node {
        var el: WBElement?
        /// In insertion order; the newest sits lowest (directly above this node).
        var above: [Node] = []
        init(_ el: WBElement) { self.el = el }
    }

    private(set) var changed = false
    /// True once positions moved (insert, delete, reorder).
    private var structural = false
    private let source: ElementList
    private var items: [WBElement]
    private var removed = Set<Int>()
    private let cursor: ListCursor
    /// The positions after an 'order' (nil before one: ask the cursor).
    private var reordered: [String: Int]?
    private var added: [String: Node] = [:]
    private var bottom: [Node] = []
    private var top: [Node] = []
    private var aboveBase: [Int: [Node]] = [:]
    /// Every node made. A board that arrives whole is one chain of them, which released itself would go as deep as it is long.
    private var nodes: [Node] = []

    init(_ cursor: ListCursor) {
        self.cursor = cursor
        source = cursor.list
        items = source.items
    }

    deinit { for node in nodes { node.above = [] } }

    private func basePos(_ id: String) -> Int? {
        guard let p = reordered == nil ? cursor.position(id) : reordered?[id], !removed.contains(p) else { return nil }
        return p
    }

    func has(_ id: String) -> Bool { get(id) != nil }

    func get(_ id: String) -> WBElement? {
        if let node = added[id] { return node.el }
        return basePos(id).map { items[$0] }
    }

    /// Swap in a new version of an existing element (same position).
    func replace(_ id: String, _ el: WBElement) {
        if let node = added[id] {
            if node.el === el { return }
            node.el = el
        } else {
            guard let p = basePos(id), items[p] !== el else { return }
            items[p] = el
        }
        changed = true
    }

    func remove(_ id: String) {
        if let node = added.removeValue(forKey: id) {
            node.el = nil
        } else {
            guard let p = basePos(id) else { return }
            removed.insert(p)
        }
        changed = true
        structural = true
    }

    func insert(_ el: WBElement, _ after: RemoteAnchor) {
        let node = Node(el)
        nodes.append(node)
        switch after {
        case .bottom: bottom.append(node)
        case .top: top.append(node)
        case .above(let id):
            if let anchor = added[id] {
                anchor.above.append(node)
            } else if let p = basePos(id) {
                aboveBase[p, default: []].append(node)
            } else {
                top.append(node)
            }
        }
        added[el.id] = node
        changed = true
        structural = true
    }

    func order(_ ids: [String]) {
        let flat = flatten()
        var at = [String: Int](minimumCapacity: flat.count)
        for (i, el) in flat.enumerated() where at[el.id] == nil { at[el.id] = i }
        var taken = [Bool](repeating: false, count: flat.count)
        var next: [WBElement] = []
        next.reserveCapacity(flat.count)
        for id in ids {
            guard let i = at[id], !taken[i] else { continue }
            taken[i] = true
            next.append(flat[i])
        }
        for (i, el) in flat.enumerated() where !taken[i] { next.append(el) }
        if sameObjects(next, flat) { return }
        items = next
        removed.removeAll()
        var pos = [String: Int](minimumCapacity: next.count)
        for (i, el) in next.enumerated() where pos[el.id] == nil { pos[el.id] = i }
        reordered = pos
        added.removeAll()
        bottom.removeAll()
        top.removeAll()
        aboveBase.removeAll()
        changed = true
        structural = true
    }

    private func flatten() -> [WBElement] {
        var out: [WBElement] = []
        out.reserveCapacity(items.count - removed.count + added.count)
        // `nodes` is in insertion order and is emitted newest first (each newest one is lowest).
        func emit(_ nodes: [Node], newestFirst: Bool) {
            var stack = newestFirst ? nodes : nodes.reversed()
            while let n = stack.popLast() {
                if let el = n.el { out.append(el) }
                stack.append(contentsOf: n.above)
            }
        }
        emit(bottom, newestFirst: true)
        var done = 0
        for p in removed.union(aboveBase.keys).sorted() {
            out.append(contentsOf: items[done..<p])
            if !removed.contains(p) { out.append(items[p]) }
            if let nodes = aboveBase[p] { emit(nodes, newestFirst: true) }
            done = p + 1
        }
        out.append(contentsOf: items[done...])
        emit(top, newestFirst: false)
        return out
    }

    func result() -> ElementList {
        if !changed { return source }
        if !structural {
            let next = ElementList(items)
            next.shareIndex(from: source)
            return next
        }
        let flat = flatten()
        return sameObjects(flat, source.items) ? source : ElementList(flat)
    }
}

/// Applies one batch to any number of lists. Call `list()` on the working copy first with `decide`: a 'put' whose
/// id is missing there is an addition, which every other list then gets too; a 'put' of an element the working
/// copy has is a replacement, applied only where that id exists (so undoing the local creation of an element
/// still removes it).
final class RemoteRebase {
    private struct Patched {
        let from: WBElement
        let to: WBElement
    }

    private let changes: [RemoteChange]
    private var orders: [OrderIndex?]
    private var adds: [Bool]
    /// What a 'set' made of each version of its element, so that lists that share one still do afterwards.
    private var patched: [[ObjectIdentifier: Patched]]
    private var lists: [ObjectIdentifier: (from: ElementList, to: ElementList)] = [:]
    private var cursor: ListCursor?

    init(_ changes: [RemoteChange]) {
        self.changes = changes
        adds = Array(repeating: false, count: changes.count)
        patched = Array(repeating: [:], count: changes.count)
        var last: OrderIndex?
        orders = changes.map { change in
            switch change {
            case .put(_, _, let order?), .move(_, _, let order?):
                // One batch usually passes the same array with every change, which compares at once.
                if let last, last.ids == order { return last }
                last = OrderIndex(order)
                return last
            default: return nil
            }
        }
    }

    func list(_ els: ElementList, _ decide: Bool = false) -> ElementList {
        if let known = lists[ObjectIdentifier(els)] { return known.to }
        let cursor = self.cursor ?? ListCursor(els)
        self.cursor = cursor
        if cursor.list !== els { cursor.move(to: els) }
        let edit = ListEdit(cursor)
        for (i, change) in changes.enumerated() {
            switch change {
            case .put(let el, let after, _):
                let cur = edit.get(el.id)
                if decide { adds[i] = cur == nil }
                if cur != nil {
                    edit.replace(el.id, el)
                } else if adds[i] {
                    edit.insert(el, anchor(edit, el.id, after, orders[i]))
                }
            case .set(let id, let fields, let from):
                guard let cur = edit.get(id) else { break }
                let key = ObjectIdentifier(cur)
                let next: WBElement
                if let known = patched[i][key] {
                    next = known.to
                } else {
                    next = Remote.patchElement(cur, fields, from)
                    patched[i][key] = Patched(from: cur, to: next)
                }
                edit.replace(id, next)
            case .del(let id):
                edit.remove(id)
            case .order(let ids):
                edit.order(ids)
            case .move(let id, let after, _):
                guard let cur = edit.get(id), after != .above(id) else { break }
                edit.remove(id)
                edit.insert(cur, anchor(edit, id, after, orders[i]))
            }
        }
        let next = edit.result()
        lists[ObjectIdentifier(els)] = (els, next)
        return next
    }

    /// `after`, or (when the list lacks it and the change carries `order`) the fallback anchor.
    private func anchor(_ edit: ListEdit, _ id: String, _ after: RemoteAnchor, _ order: OrderIndex?) -> RemoteAnchor {
        guard let order else { return after }
        switch after {
        case .bottom: return after
        case .above(let a) where edit.has(a): return after
        default: return order.fallbackAnchor(id) { edit.has($0) }
        }
    }
}
