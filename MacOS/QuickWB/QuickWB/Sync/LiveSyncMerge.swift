import Foundation

/// The merge of LiveSync: what the store shows is the server's board, the batch in flight and the unsent local
/// changes (see LiveSync.swift).
extension LiveSync {
    /// A refit changed derived sizes: fold them into base, so they are never sent.
    func absorbMeasure() {
        let prev = seen
        let cur = store.elements
        if prev === cur { return }
        var pairs: [(WBElement, WBElement)] = []
        if prev.count == cur.count {
            for i in cur.items.indices where prev[i] !== cur[i] && prev[i].id == cur[i].id { pairs.append((prev[i], cur[i])) }
        } else {
            for el in cur { if let was = prev.element(el.id), was !== el { pairs.append((was, el)) } }
        }
        if pairs.isEmpty { return }
        var next: [WBElement]?
        for (was, now) in pairs {
            guard let i = base.byId[now.id] else { continue }
            let b = base[i]
            let fitted: WBElement
            if b === was {
                fitted = now
            } else {
                guard case .fields(let fields) = LiveDiff.changedFields(was, now, false) else { continue }
                fitted = LiveDiff.overlay(b, now, fields)
            }
            if fitted === b { continue }
            if next == nil { next = base.items }
            next![i] = fitted
            if let v = views[now.id], v.element === b { v.element = fitted }
        }
        if let next { setBase(next) }
    }

    func busyIds() -> Set<String> {
        var s = Set<String>()
        if let id = store.editingId { s.insert(id) }
        if store.hasUncommitted { s.formUnion(store.selection.union(store.overlay.erasing)) }
        return s
    }

    var dirty: Bool {
        if !canEdit { return false }
        let els = store.elements
        if els === base { return false }
        if let c = dirtyCache, c.store === els, c.base === base { return c.value }
        let value = !LiveDiff.diffLists(base, els).isEmpty
        dirtyCache = (els, base, value)
        return value
    }

    /// The canonical local view of a raw server element (kept per id, for the raw element it was last made of).
    func view(_ id: String, _ raw: LiveElement, _ base: WBElement? = nil, _ local: WBElement? = nil) -> WBElement? {
        let this = ObjectIdentifier(raw)
        if let c = raw.view, c.of == this { return c.element }
        let c = views[id] ?? LiveView()
        var v = opts.sanitise(.object(raw.raw))
        if let el = v {
            if el.id != id { v = nil }
            else if let known = c.element, el.same(as: known) { v = known }
            else if let base, el.same(as: base) { v = base }
            else if let local, el.same(as: local) { v = local }
        }
        c.of = this
        c.element = v
        raw.view = c
        views[id] = c
        return v
    }

    /// shadow with the batch in flight applied.
    func optimistic() -> LiveDoc {
        guard let inflight else { return shadow }
        if let optimisticCache { return optimisticCache }
        var doc = shadow
        LiveOps.applyOps(&doc, inflight.ops)
        optimisticCache = doc
        return doc
    }

    /// After the events at hand: many of them make one merge.
    func queueReconcile() {
        if reconcileQueued { return }
        reconcileQueued = true
        Task { @MainActor [weak self] in
            guard let self, self.reconcileQueued, !self.disposed else { return }
            self.reconcile()
            self.afterRemote()
        }
    }

    private func setBase(_ items: [WBElement]) {
        // The same list object while nothing changed, the same index while only values did.
        var same = items.count == base.count
        var placed = same
        if placed {
            for i in items.indices where items[i] !== base[i] {
                same = false
                if items[i].id != base[i].id {
                    placed = false
                    break
                }
            }
        }
        if same { return }
        let next = ElementList(items)
        if placed { next.shareIndex(from: base) }
        base = next
    }

    /// Brings the store to shadow + inflight + the unsent local changes, and base to shadow + inflight. `forced` adds
    /// changes that count as the user's even though base already has them (a refused batch, own work a new epoch may
    /// have lost). `sent` are busy ids whose current values just went out.
    func reconcile(_ forced: LocalChanges? = nil, _ sent: Set<String> = []) {
        reconcileQueued = false
        let S = store.elements
        let oldBase = base
        var U = canEdit ? LiveDiff.diffLists(oldBase, S) { self.store.selection.contains($0) } : LocalChanges()
        if let forced { U.merge(forced) }
        let O = optimistic()
        let busy = busyIds()
        deferred.removeAll()
        // What the store will hold and what base will hold, by place in the server's order.
        var target = [WBElement?](repeating: nil, count: O.order.count)
        var next = target
        // By place in the store: what the element there becomes (nil = it goes).
        var wanted = [WBElement?](repeating: nil, count: S.count)
        var onServer = [Bool](repeating: false, count: S.count)
        /// Elements the store does not have yet.
        var incoming: [String: WBElement] = [:]
        /// Changes only undo snapshots see (elements the user deleted and has not sent yet).
        var history: [RemoteChange] = []
        /// Deleted here, not sent yet.
        var pending: [String] = []
        var changed: [(from: WBElement, to: WBElement)] = []
        let plain = U.isEmpty && busy.isEmpty

        var inBase = ElementFinder(oldBase)
        var inStore = ElementFinder(S)
        for (i, id) in O.order.enumerated() {
            guard let raw = O.els[id] else { continue }
            let l = inBase.index(of: id).map { oldBase[$0] }
            let at = inStore.index(of: id)
            let s = at.map { S[$0] }
            guard let o = view(id, raw, l, s) else { continue }
            if let at { onServer[at] = true }
            var t = o
            var n = o
            if plain, let s {
                // (Unchanged on the server: whatever the store holds stays, a refit, say.)
                if o === l {
                    t = s
                    n = s
                }
            } else if U.dels.has(id) {
                // Undoing that must bring back the server's version.
                if let l, o !== l, let change = LiveSync.patchBetween(l, o) { history.append(change) }
                next[i] = o
                pending.append(id)
                continue
            } else if let s {
                if busy.contains(id), !U.news.has(id) {
                    var keep = sent.contains(id) ? s : l ?? o
                    if let fields = forced?.fields[id], keep !== o { keep = LiveDiff.overlay(keep, o, fields) }
                    t = s
                    n = keep
                    if o !== keep { deferred.insert(id) }
                } else if U.replace.has(id) || U.news.has(id) {
                    t = s
                } else if let fields = U.fields[id] {
                    t = LiveDiff.overlay(o, s, fields)
                } else if o === l {
                    t = s
                    n = s
                }
            }
            target[i] = t
            next[i] = n
            if let at, let s {
                wanted[at] = t
                if s !== t { changed.append((s, t)) }
            } else {
                incoming[id] = t
            }
        }

        var gone: [String] = []
        if onServer.contains(false) {
            for (i, s) in S.items.enumerated() where !onServer[i] {
                if U.news.has(s.id), !tombstones.contains(s.id) {
                    wanted[i] = s
                } else if oldBase.byId[s.id] != nil {
                    // In the store but not on the server: deleted by someone else (delete wins), or unreadable there.
                    gone.append(s.id)
                }
            }
        }
        if !U.dels.isEmpty {
            // Deleted by someone else after this window deleted it too: also out of every undo snapshot (not when it
            // is this window's own deletion that just went out).
            var sending = Set<String>()
            for op in inflight?.ops ?? [] { if case .del(let id) = op { sending.insert(id) } }
            for id in U.dels where O.els[id] == nil && oldBase.byId[id] != nil && !sending.contains(id) {
                history.append(.del(id))
                gone.append(id)
            }
        }
        if views.count > O.order.count {
            for (id, v) in views where O.els[id] == nil {
                v.of = nil
                views[id] = nil
            }
        }

        // Order: the server's, with the local new and moved elements placed again.
        var order: [String] = []
        order.reserveCapacity(O.order.count)
        for (i, id) in O.order.enumerated() where target[i] != nil { order.append(id) }
        var lift: [String] = []
        if !U.news.isEmpty || !U.moved.isEmpty {
            for (i, s) in S.items.enumerated() where wanted[i] != nil && (U.news.has(s.id) || U.moved.has(s.id)) { lift.append(s.id) }
        }
        let finalOrder = LiveDiff.placeAbove(order, lift) { id in
            var j = (S.byId[id] ?? 0) - 1
            while j >= 0 {
                if wanted[j] != nil { return S[j].id }
                j -= 1
            }
            return nil
        }
        // The same with the elements deleted here but not yet on the server in their places: undo snapshots still hold
        // those, and what the others add next to them must land where it is there.
        var fullOrder = finalOrder
        if !pending.isEmpty {
            let isPending = Set(pending)
            var at = [String: Int](minimumCapacity: O.order.count)
            for (i, id) in O.order.enumerated() { at[id] = i }
            fullOrder = LiveDiff.placeAbove(finalOrder, pending) { id in
                var j = (at[id] ?? 0) - 1
                while j >= 0 {
                    if target[j] != nil || isPending.contains(O.order[j]) { return O.order[j] }
                    j -= 1
                }
                return nil
            }
        }

        let remoteIds = applyTarget(
            S, wanted, changed, incoming, fullOrder, pending, history,
            pendingBelow: { id, has in
                // Where those stood before (above the element below them in the old base), to see what the server moved.
                var j = (oldBase.byId[id] ?? 0) - 1
                while j >= 0 {
                    if has(oldBase[j].id) { return oldBase[j].id }
                    j -= 1
                }
                return nil
            })

        // The store's own objects where base meant "the same as the store".
        let S2 = store.elements
        var inStore2 = ElementFinder(S2)
        for (i, id) in O.order.enumerated() {
            guard let v = next[i], v === target[i], let at = inStore2.index(of: id) else { continue }
            let real = S2[at]
            if real === v { continue }
            next[i] = real
            if let c = views[id], c.element === v { c.element = real }
        }
        setBase(next.compactMap { $0 })
        seen = S2

        if !gone.isEmpty {
            tombstones.formUnion(gone)
            if gone.contains(where: busy.contains) { emit(.notice("Someone else deleted something you were working on.")) }
        }
        if !remoteIds.isEmpty {
            downloadReferenced(remoteIds)
            emit(.remote(ids: remoteIds))
        }
    }

    /// The change that turns `from` into `to` (same id), or nil when they are equal.
    private static func patchBetween(_ from: WBElement, _ to: WBElement) -> RemoteChange? {
        let had = from.fieldNames
        let has = to.fieldNames
        let fields = (has == had ? has : has + had.filter { !has.contains($0) }).filter { !from.sameField($0, as: to) }
        return fields.isEmpty ? nil : .set(id: to.id, fields: fields, from: to)
    }

    /// Applies the difference between the store and what it should hold as remote changes; returns the ids it touched.
    private func applyTarget(
        _ S: ElementList, _ wanted: [WBElement?], _ changed: [(from: WBElement, to: WBElement)], _ incoming: [String: WBElement],
        _ fullOrder: [String], _ pending: [String], _ history: [RemoteChange],
        pendingBelow: (String, (String) -> Bool) -> String?
    ) -> [String] {
        var changes = history
        var touched: [String] = []
        var current: [String] = []
        current.reserveCapacity(S.count)
        for (i, s) in S.items.enumerated() {
            if wanted[i] != nil {
                current.append(s.id)
            } else {
                changes.append(.del(s.id))
                touched.append(s.id)
            }
        }
        for (from, to) in changed {
            if from.type != to.type { changes.append(.put(to)) } else if let change = LiveSync.patchBetween(from, to) { changes.append(change) }
            touched.append(to.id)
        }
        if !incoming.isEmpty || !pending.isEmpty || current != fullOrder {
            // The elements deleted here but not sent yet count too, where they stood: the undo snapshots that hold them
            // must see what the server moved around them.
            let isPending = Set(pending)
            let inCurrent = Set(current)
            let inFull = { (id: String) in inCurrent.contains(id) || isPending.contains(id) }
            let currentFull = pending.isEmpty ? current : LiveDiff.placeAbove(current, pending) { pendingBelow($0, inFull) }
            let moved = LiveDiff.movedIds(currentFull, fullOrder.filter(inFull))
            // Anchors come from fullOrder (the final order plus those elements); with `order`, a list that lacks the
            // anchor uses the nearest element below it that it has.
            for (i, id) in fullOrder.enumerated() {
                let after = i > 0 ? RemoteAnchor.above(fullOrder[i - 1]) : .bottom
                if let el = incoming[id] {
                    changes.append(.put(el, after: after, order: fullOrder))
                    touched.append(id)
                } else if moved.has(id) {
                    changes.append(.move(id, after: after, order: fullOrder))
                }
            }
        }
        if changes.isEmpty { return [] }
        applying = true
        defer { applying = false }
        store.applyRemote(changes)
        // A safety net: the store's order must be exactly the target's.
        let isPending = Set(pending)
        let finalOrder = pending.isEmpty ? fullOrder : fullOrder.filter { !isPending.contains($0) }
        let els = store.elements
        if els.count != finalOrder.count || !zip(els.items, finalOrder).allSatisfy({ $0.data.id == $1 }) {
            store.applyRemote([.order(finalOrder)])
        }
        dirtyCache = nil
        return touched
    }

    func afterRemote() {
        emitStatus()
        if canEdit, dirty { kick() }
    }
}
