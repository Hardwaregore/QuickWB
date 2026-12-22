import Foundation

/// The pure half of LiveSync (src/collab/livediff.ts): how a list of elements differs from the list LiveSync last
/// left the store at, how those differences become live operations (ProtocolLive.swift), and how they are laid over
/// the server's state again. No timers, no network.
///
/// Vocabulary:
///   base    the element list as LiveSync last left it (server state plus its own batch in flight).
///   local   the store's elements now. Their difference from base is what the user did since, and the only thing
///           ever sent.
///
/// Field groups: a change to any of x, y, w, h, rotation, points, widths carries all of those the element has, and
/// a change to `text` carries w and h too. A w / h that changes together with the text belongs to the text (the box
/// grew with what was typed) and does not pull in x, y, rotation: otherwise typing would put back a position
/// somebody else just gave the element. A style change carries only the style fields that changed (the server
/// merges `props.style` field by field): a field name "style.<key>" stands for one such field.
///
/// Lists hold each id once (Store and Serialize see to it).

/// What the user changed since base, by element id.
struct LocalChanges {
    /// In base, gone from the store.
    var dels = OrderedIds()
    /// In the store, not in base.
    var news = OrderedIds()
    /// Changed fields (top-level names or "style.<key>"), group rule applied.
    var fields = OrderedMap<[String]>()
    /// The element's type changed: sent as a whole 'put'.
    var replace = OrderedIds()
    /// In both, but placed differently (outside the longest common subsequence).
    var moved = OrderedIds()

    var isEmpty: Bool { dels.isEmpty && news.isEmpty && fields.isEmpty && replace.isEmpty && moved.isEmpty }

    /// mergeChanges: adds `extra`.
    mutating func merge(_ extra: LocalChanges) {
        for id in extra.dels { dels.insert(id) }
        for id in extra.news { news.insert(id) }
        for id in extra.replace { replace.insert(id) }
        for id in extra.moved { moved.insert(id) }
        for (id, names) in extra.fields {
            var have = fields[id] ?? []
            for name in names { LiveDiff.add(name, to: &have) }
            fields[id] = have
        }
    }
}

enum LiveDiff {
    static let geometry = ["x", "y", "w", "h", "rotation", "points", "widths"]

    fileprivate static func add(_ name: String, to names: inout [String]) { if !names.contains(name) { names.append(name) } }

    static func emptyChanges() -> LocalChanges { LocalChanges() }

    /// Structural equality of JSON values; an absent value equals only an absent one. Text is compared as JavaScript
    /// does (Swift's == takes the two ways to write "é" for the same).
    static func same(_ a: JSONValue?, _ b: JSONValue?) -> Bool {
        guard let a, let b else { return a == nil && b == nil }
        switch (a, b) {
        case (.null, .null): return true
        case (.bool(let x), .bool(let y)): return x == y
        case (.number(let x), .number(let y)): return x == y
        case (.string(let x), .string(let y)): return x.utf8.elementsEqual(y.utf8)
        case (.array(let x), .array(let y)): return x.count == y.count && zip(x, y).allSatisfy { same($0, $1) }
        case (.object(let x), .object(let y)):
            return x.count == y.count && x.allSatisfy { key, value in y[key].map { same(value, $0) } ?? false }
        default: return false
        }
    }

    enum FieldChange: Equatable {
        /// The elements are equal.
        case none
        /// The type itself changed.
        case type
        case fields([String])
    }

    /// The fields of `local` that differ from `base` (same id), with the group rule applied unless `groups` is false.
    static func changedFields(_ base: WBElement, _ local: WBElement, _ groups: Bool = true) -> FieldChange {
        if base === local { return .none }
        if base.type != local.type { return .type }
        var out: [String] = []
        func compare(_ names: [String], besides: [String] = []) {
            for name in names where name != "id" && name != "type" && !besides.contains(name) && !local.sameField(name, as: base) {
                if name == "style" {
                    for key in Style.fieldNames + ["cornerRadius"] where !base.style.sameField(key, as: local.style) { out.append("style.\(key)") }
                } else {
                    out.append(name)
                }
            }
        }
        let known = base.fieldNames
        compare(known)
        let now = local.fieldNames
        if now != known { compare(now, besides: known) }
        if out.isEmpty { return .none }
        return .fields(groups ? withGroups(out, local) : out)
    }

    /// The group rule (see above) over the fields `el` has.
    static func withGroups(_ fields: [String], _ el: WBElement) -> [String] {
        var out = fields
        // (Fields the element lost are already in `fields`: they are sent as `unset`.)
        let text = fields.contains("text")
        if fields.contains(where: { geometry.contains($0) && !(text && ($0 == "w" || $0 == "h")) }) {
            for name in geometry where el.hasField(name) { add(name, to: &out) }
        }
        if text {
            add("w", to: &out)
            add("h", to: &out)
        }
        return out
    }

    /// `server` with the listed fields taken from `local` (absent there = removed; widths that no longer fit the
    /// points go too). Returns `local` itself when that is the whole difference.
    static func overlay(_ server: WBElement, _ local: WBElement, _ fields: [String]) -> WBElement {
        let next = server.taking(fields, from: local)
        return next.same(as: local) ? local : next
    }

    // MARK: Order

    /// The ids of `seq` (each a position in another sequence) that stay put in a longest increasing subsequence;
    /// among equally long ones, one that keeps the most elements `prefer` does not name. O(n log n).
    private static func keptByLis(_ seq: [Int], _ prefer: [Bool]) -> [Bool] {
        let n = seq.count
        // Weight: being kept counts n + 1 (length first), plus 1 when the element is not preferred to move.
        let big = n + 1
        let size = (seq.max() ?? 0) + 2
        var tree = [Int](repeating: 0, count: size + 1)
        var at = [Int](repeating: -1, count: size + 1)
        var parent = [Int](repeating: -1, count: n)
        var top = -1
        var topValue = 0
        for k in 0..<n {
            // The best over the positions 0...seq[k].
            var value = 0
            var who = -1
            var j = seq[k] + 1
            while j > 0 {
                if tree[j] > value {
                    value = tree[j]
                    who = at[j]
                }
                j -= j & -j
            }
            value += big + (prefer[k] ? 0 : 1)
            parent[k] = who
            j = seq[k] + 2
            while j <= size {
                if value > tree[j] {
                    tree[j] = value
                    at[j] = k
                }
                j += j & -j
            }
            if value > topValue {
                topValue = value
                top = k
            }
        }
        var kept = [Bool](repeating: false, count: n)
        var k = top
        while k >= 0 {
            kept[k] = true
            k = parent[k]
        }
        return kept
    }

    /// The fewest ids of `to` that have to move so that the ids both lists share end up in `to`'s order;
    /// `preferMoving` breaks ties.
    static func movedIds(_ from: [String], _ to: [String], _ preferMoving: ((String) -> Bool)? = nil) -> OrderedIds {
        if from == to { return [] }
        var at = [String: Int](minimumCapacity: from.count)
        for (i, id) in from.enumerated() where at[id] == nil { at[id] = i }
        var ids: [String] = []
        var seq: [Int] = []
        for id in to {
            guard let p = at.removeValue(forKey: id) else { continue }
            ids.append(id)
            seq.append(p)
        }
        if zip(seq, seq.dropFirst()).allSatisfy({ $0 < $1 }) { return [] }
        let kept = keptByLis(seq, ids.map { preferMoving?($0) ?? false })
        var out = OrderedIds()
        for (i, id) in ids.enumerated() where !kept[i] { out.insert(id) }
        return out
    }

    /// What `local` changed relative to `base` (see LocalChanges).
    static func diffLists(_ base: ElementList, _ local: ElementList, _ preferMoving: ((String) -> Bool)? = nil) -> LocalChanges {
        var out = LocalChanges()
        if base === local { return out }
        let a = base.items
        let b = local.items
        func compare(_ was: WBElement, _ now: WBElement) {
            if was === now { return }
            switch changedFields(was, now) {
            case .none: break
            case .type: out.replace.insert(now.id)
            case .fields(let names): out.fields[now.id] = names
            }
        }
        // What stands in the same place at either end needs no lookup: usually everything, or all but a few.
        let shorter = min(a.count, b.count)
        var head = 0
        while head < shorter, a[head] === b[head] || a[head].id == b[head].id {
            compare(a[head], b[head])
            head += 1
        }
        if head == a.count, head == b.count { return out }
        var tail = 0
        while tail < shorter - head {
            let was = a[a.count - 1 - tail]
            let now = b[b.count - 1 - tail]
            guard was === now || was.id == now.id else { break }
            tail += 1
        }
        let was = a[head..<(a.count - tail)]
        let now = b[head..<(b.count - tail)]
        var basePos = [String: Int](minimumCapacity: was.count)
        for i in was.indices { basePos[was[i].id] = i }
        var shared: [String] = []
        var here = Set<String>(minimumCapacity: now.count)
        for el in now {
            here.insert(el.id)
            guard let p = basePos[el.id] else {
                out.news.insert(el.id)
                continue
            }
            shared.append(el.id)
            compare(a[p], el)
        }
        for i in 0..<tail { compare(a[a.count - tail + i], b[b.count - tail + i]) }
        var from: [String] = []
        for el in was { if here.contains(el.id) { from.append(el.id) } else { out.dels.insert(el.id) } }
        if from != shared {
            // (Over the whole lists, so that ties fall as they do in the web client.)
            let gone = out.dels
            let news = out.news
            out.moved = movedIds(a.lazy.map(\.id).filter { !gone.has($0) }, b.lazy.map(\.id).filter { !news.has($0) }, preferMoving)
        }
        return out
    }

    // MARK: Operations

    /// One operation still to be written out: most of a large difference waits for a later batch.
    enum Planned {
        case del(String)
        case set(WBElement, [String])
        case put(WBElement, LiveAfter)
        case move(String, LiveAfter)

        var id: String {
            switch self {
            case .del(let id), .move(let id, _): return id
            case .set(let el, _), .put(let el, _): return el.id
            }
        }

        var op: LiveOp {
            switch self {
            case .del(let id): return .del(id: id)
            case .set(let el, let fields): return setOp(el, fields)
            case .put(let el, let after): return .put(el: el.data.object, after: after)
            case .move(let id, let after): return .move(id: id, after: after)
            }
        }

        /// The operation's JSON is certainly no longer than this (bytes).
        var sizeBound: Int {
            switch self {
            case .del, .move: return 1024
            case .set(let el, _), .put(let el, _): return LiveDiff.sizeBound(el.data)
            }
        }
    }

    /// The 'set' that sends `fields` of `el` (values from `el`, absent ones unset).
    static func setOp(_ el: WBElement, _ fields: [String]) -> LiveOp {
        var props: JSONObject = [:]
        var unset: [String] = []
        var style: JSONObject = [:]
        for name in fields {
            if name.hasPrefix("style.") {
                // The server merges style fields and cannot remove one: an optional field the element lost
                // (cornerRadius, undone) is sent as null, which every client's sanitiser reads as absent.
                style[String(name.dropFirst(6))] = el.fieldValue(name) ?? .null
            } else if let value = el.fieldValue(name) {
                props[name] = value
            } else {
                unset.append(name)
            }
        }
        if !style.isEmpty { props["style"] = .object(style) }
        return .set(id: el.id, props: props, unset: unset.isEmpty ? nil : unset)
    }

    /// The live operations for `changes` (`local` holds the elements): deletions first, then field changes, then new
    /// and moved elements bottom to top, each placed directly above the nearest element below it that the server
    /// will know (`known`, or sent earlier in the list), or at the bottom.
    static func planOps(
        _ changes: LocalChanges, _ local: ElementList, _ known: (String) -> Bool, _ skip: (String) -> Bool = { _ in false }
    ) -> [Planned] {
        var out: [Planned] = changes.dels.map { .del($0) }
        for (id, fields) in changes.fields where !changes.news.has(id) && !changes.replace.has(id) {
            if let el = local.element(id), !skip(id) { out.append(.set(el, fields)) }
        }
        if changes.news.isEmpty, changes.moved.isEmpty, changes.replace.isEmpty { return out }
        var below = LiveAfter.bottom
        // Where the element below a new or moved one is looked for: only when one comes.
        var searched = 0
        func anchor(_ i: Int) -> LiveAfter {
            var j = i - 1
            while j >= searched {
                let id = local[j].id
                if known(id), !changes.dels.has(id), !changes.news.has(id) {
                    below = .above(id)
                    break
                }
                j -= 1
            }
            searched = i
            return below
        }
        for (i, el) in local.enumerated() {
            let id = el.id
            let isNew = changes.news.has(id)
            let isMoved = changes.moved.has(id)
            let isReplaced = changes.replace.has(id)
            guard isNew || isMoved || isReplaced, !skip(id) else { continue }
            if isNew {
                out.append(.put(el, anchor(i)))
                below = .above(id)
                searched = i + 1
            } else {
                if isReplaced { out.append(.put(el, .top)) }
                if isMoved { out.append(.move(id, anchor(i))) }
            }
        }
        return out
    }

    static func buildOps(
        _ changes: LocalChanges, _ local: ElementList, _ known: (String) -> Bool, _ skip: (String) -> Bool = { _ in false }
    ) -> [LiveOp] {
        planOps(changes, local, known, skip).map(\.op)
    }

    /// Operations touching each id: the changes they stand for, as if they were not sent (to take a refused batch back).
    static func changesOf(_ ops: [LiveOp], _ existed: (String) -> Bool) -> LocalChanges {
        var out = LocalChanges()
        for op in ops {
            switch op {
            case .del(let id): out.dels.insert(id)
            case .put: if existed(op.id) { out.replace.insert(op.id) } else { out.news.insert(op.id) }
            case .set(let id, let props, let unset):
                var names = out.fields[id] ?? []
                for (name, _) in values(props, unset) { add(name, to: &names) }
                out.fields[id] = names
            case .move(let id, _): out.moved.insert(id)
            }
        }
        return out
    }

    /// Every field a 'set' gives, one by one ("style.<key>" for style fields); nil = unset. In a fixed order.
    private static func values(_ props: JSONObject, _ unset: [String]?) -> [(String, JSONValue?)] {
        var out: [(String, JSONValue?)] = []
        for (key, value) in props.sorted(by: { $0.key < $1.key }) {
            if key == "style", case .object(let style) = value {
                for (k, v) in style.sorted(by: { $0.key < $1.key }) { out.append(("style.\(k)", v)) }
            } else {
                out.append((key, value))
            }
        }
        for key in unset ?? [] { out.append((key, nil)) }
        return out
    }

    private static func fieldValue(_ el: JSONObject, _ field: String) -> JSONValue? {
        field.hasPrefix("style.") ? el["style"]?[String(field.dropFirst(6))] : el[field]
    }

    /// Own batches a new epoch may have lost (sent, but no 'saved' covered them): the part of them the fresh board
    /// does not show, as changes to send again. `known` is the board as this client last knew it, those batches
    /// included.
    ///
    /// Only what is missing comes back, so nobody else's work is overwritten:
    /// - a deletion, when the element is still there;
    /// - a creation, when the element is gone but this client last saw it (an element somebody else deleted stays
    ///   deleted);
    /// - a field, when the fresh board holds another value although this client last saw its own value there (a later
    ///   change by someone else wins);
    /// - a move, when the element is there.
    static func lostChanges(_ ops: [LiveOp], _ fresh: (String) -> JSONObject?, _ known: (String) -> JSONObject?) -> LocalChanges {
        var out = LocalChanges()
        var deleted = OrderedMap<Bool>()
        var created = OrderedMap<JSONObject>()
        var fields = OrderedMap<OrderedMap<JSONValue?>>()
        var moved = OrderedMap<Bool>()
        for op in ops {
            switch op {
            case .del(let id):
                deleted[id] = true
                created[id] = nil
                fields[id] = nil
                moved[id] = nil
            case .put(let el, _):
                deleted[op.id] = nil
                created[op.id] = el
                fields[op.id] = nil
            case .set(let id, let props, let unset):
                if deleted.has(id) { break }
                var f = fields[id] ?? OrderedMap()
                for (name, value) in values(props, unset) { f[name] = .some(value) }
                fields[id] = f
            case .move(let id, _): if !deleted.has(id) { moved[id] = true }
            }
        }
        for (id, _) in deleted where fresh(id) != nil { out.dels.insert(id) }
        for (id, el) in created {
            if let now = fresh(id) {
                if !same(now["type"], el["type"]) { out.replace.insert(id) }
            } else if known(id) != nil {
                out.news.insert(id)
            }
        }
        for (id, f) in fields {
            guard let now = fresh(id), let then = known(id), !out.news.has(id), !out.replace.has(id) else { continue }
            var names: [String] = []
            for (name, value) in f where !same(fieldValue(now, name), value) && same(fieldValue(then, name), value) { names.append(name) }
            if !names.isEmpty { out.fields[id] = names }
        }
        for (id, _) in moved where fresh(id) != nil && !out.news.has(id) { out.moved.insert(id) }
        return out
    }

    // MARK: Sizes

    /// Bytes of the value's JSON (UTF-8), without writing it.
    static func jsonSize(_ v: JSONValue) -> Int {
        switch v {
        case .null: return 4
        case .bool(let b): return b ? 4 : 5
        case .number(let n):
            guard n.isFinite else { return 4 }
            guard n.rounded() == n, abs(n) < 1e15 else { return n.description.utf8.count }
            var size = n < 0 ? 2 : 1
            var rest = abs(n)
            while rest >= 10 {
                rest = (rest / 10).rounded(.down)
                size += 1
            }
            return size
        case .string(let s): return textSize(s)
        case .array(let items): return items.reduce(1 + max(1, items.count)) { $0 + jsonSize($1) }
        case .object(let o): return o.reduce(1 + max(1, o.count)) { $0 + textSize($1.key) + 1 + jsonSize($1.value) }
        }
    }

    private static func textSize(_ s: String) -> Int {
        s.utf8.reduce(2) { size, b in
            switch b {
            case 0x22, 0x5C, 0x0A, 0x0D, 0x09: return size + 2
            case 0..<0x20: return size + 6
            default: return size + 1
            }
        }
    }

    private static func sizeBound(_ el: ElementData) -> Int {
        let number = 26
        func text(_ s: String) -> Int { 6 * s.utf8.count + 2 }
        // The field names, the style and every other small value.
        let small = 4096 + text(el.id) + text(el.group ?? "") + text(el.style.stroke) + text(el.style.fill)
        switch el.content {
        case .shape(_, let t), .text(let t): return small + text(t)
        case .path(let points, _, let widths): return small + number * (points.count + (widths?.count ?? 0))
        case .line(let points): return small + number * points.count
        case .image(let id, _): return small + text(id)
        case .file(let id, let name, let mime, _): return small + text(id) + text(name) + text(mime)
        case .graph: return max(small, jsonSize(el.json) + 1024)
        }
    }

    // MARK: Placing

    /// Builds the final order: `base` (ids bottom to top) with each of `lift` (in its own bottom-to-top order) taken
    /// out and put directly above `anchorOf(id)` (nil = bottom). An anchor is either in `base` or lifted earlier.
    static func placeAbove(_ base: [String], _ lift: [String], _ anchorOf: (String) -> String?) -> [String] {
        if lift.isEmpty { return base }
        let lifted = Set(lift)
        var bottom: [String] = []
        var above: [String: [String]] = [:]
        for id in lift { if let anchor = anchorOf(id) { above[anchor, default: []].append(id) } else { bottom.append(id) } }
        var out: [String] = []
        out.reserveCapacity(base.count + lift.count)
        // Later entries above the same anchor were placed later, so directly above it (as LiveOps places them).
        func emit(_ first: [String]) {
            var stack = first
            while let id = stack.popLast() {
                out.append(id)
                if let next = above[id] { stack.append(contentsOf: next) }
            }
        }
        emit(bottom)
        var inBase = 0
        for id in base {
            if lifted.contains(id) {
                inBase += 1
                continue
            }
            out.append(id)
            if let first = above[id] { emit(first) }
        }
        if out.count < base.count - inBase + lifted.count {
            // An anchor that is nowhere: what hangs from it goes on top (as LiveOps does with an unknown `after`).
            let done = Set(out)
            for id in lift where !done.contains(id) { out.append(id) }
        }
        return out
    }
}

private extension ElementData {
    var object: JSONObject { json.objectValue ?? [:] }
}
