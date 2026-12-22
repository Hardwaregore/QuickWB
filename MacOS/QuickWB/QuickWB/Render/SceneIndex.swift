import CoreGraphics
import Foundation
import os

/// What drawing needs to know of an element at any zoom, worked out once per (immutable) element.
final class ElementFacts: Sendable {
    /// renderBounds, or nil when it is not finite ("unknown": draw it and let clipping handle it).
    let bounds: Rect?
    /// Nothing for elements without text.
    private let slots: OSAllocatedUnfairLock<[TextFacts]>?

    init(_ el: WBElement) {
        let r = Elements.renderBounds(el)
        bounds = r.x.isFinite && r.y.isFinite && r.w.isFinite && r.h.isFinite ? r : nil
        switch el.content {
        case .shape(_, let text): slots = text.isEmpty ? nil : OSAllocatedUnfairLock(initialState: [])
        case .text, .file: slots = OSAllocatedUnfairLock(initialState: [])
        default: slots = nil
        }
    }

    /// The element's texts (a file card has three), from `make` the first time.
    func texts(_ make: () -> [TextFacts]) -> [TextFacts] {
        // All bands ask at once: one makes them, the others wait.
        slots?.withLockUnchecked {
            if $0.isEmpty { $0 = make() }
            return $0
        } ?? []
    }
}

/// The facts of a whole board, kept for the next frame and carried over to the next version of the board.
final class SceneIndex: Sendable {
    let items: [WBElement]
    let facts: [ElementFacts]
    let generation: Int
    let hasPages: Bool

    init(_ items: [WBElement], from old: SceneIndex?) {
        self.items = items
        // Label layouts (and with them bounds) depend on the measurer and the math engine.
        generation = TextMetrics.layoutGeneration()
        hasPages = items.contains(where: Paper.isPaper)
        var facts = [ElementFacts?](repeating: nil, count: items.count)
        var fresh: [Int] = []
        if let old, old.generation == generation {
            var j = 0
            var places: [ObjectIdentifier: Int]?
            for (i, el) in items.enumerated() {
                if j < old.items.count {
                    if old.items[j] === el {
                        facts[i] = old.facts[j]
                        j += 1
                        continue
                    }
                    if old.items[j].id == el.id {
                        j += 1
                    } else {
                        // Moved, or its neighbours went: look it up (`old` keeps its elements alive, so ids are not reused).
                        if places == nil {
                            places = Dictionary(old.items.enumerated().map { (ObjectIdentifier($1), $0) }, uniquingKeysWith: { a, _ in a })
                        }
                        if let k = places?[ObjectIdentifier(el)] {
                            facts[i] = old.facts[k]
                            j = k + 1
                            continue
                        }
                    }
                }
                fresh.append(i)
            }
        } else {
            fresh = Array(items.indices)
        }
        if fresh.count < 256 {
            for i in fresh { facts[i] = ElementFacts(items[i]) }
        } else {
            let chunks = (fresh.count + 127) / 128
            facts.withUnsafeMutableBufferPointer { out in
                nonisolated(unsafe) let out = out
                let fresh = fresh
                DispatchQueue.concurrentPerform(iterations: chunks) { c in
                    for i in fresh[(c * 128)..<min(fresh.count, (c + 1) * 128)] { out[i] = ElementFacts(items[i]) }
                }
            }
        }
        self.facts = facts.compactMap { $0 }
    }

    // MARK: The latest boards

    private struct Entry {
        weak var list: ElementList?
        let index: SceneIndex
    }
    /// Newest first. An index outlives its list: the next version of the board starts from it.
    private static let recent = OSAllocatedUnfairLock<[Entry]>(uncheckedState: [])

    static func of(_ list: ElementList) -> SceneIndex {
        let generation = TextMetrics.layoutGeneration()
        let known = recent.withLockUnchecked { $0 }
        if let hit = known.first(where: { $0.list === list }), hit.index.generation == generation { return hit.index }
        // Several boards may be open: start from the one most like this.
        let last = known.map { (index: $0.index, alike: $0.index.likeness(list.items)) }.max { $0.alike < $1.alike }
        let old = last.flatMap { $0.alike > 0 ? $0.index : nil }
        let made = SceneIndex(list.items, from: old)
        recent.withLockUnchecked { entries in
            entries.removeAll { $0.list === list || $0.index === old }
            entries.insert(Entry(list: list, index: made), at: 0)
            if entries.count > 3 { entries.removeLast() }
        }
        return made
    }

    /// How many of a few places hold the same element.
    private func likeness(_ other: [WBElement]) -> Int {
        let n = min(items.count, other.count)
        return n == 0 ? 0 : stride(from: 0, to: n, by: max(1, n / 16)).reduce(0) { $0 + (items[$1].id == other[$1].id ? 1 : 0) }
    }
}

/// The elements a camera shows, in z-order, with the pages each lies on.
struct VisibleScene {
    struct Item {
        let el: WBElement
        let facts: ElementFacts
        /// Dark theme: the PDF pages under it.
        let under: Paper.Under?
    }
    private(set) var items: [Item] = []

    init(_ index: SceneIndex, _ camera: Camera, _ viewport: Viewport, _ theme: ThemeName) {
        guard camera.z > 0, camera.z.isFinite, viewport.w > 0, viewport.h > 0 else { return }
        let visible = CameraMath.visibleWorldRect(camera, viewport)
        let paper = theme == .dark && index.hasPages
        var pages: [WBElement] = []
        for (i, el) in index.items.enumerated() {
            let facts = index.facts[i]
            if let bounds = facts.bounds, !Geometry.rectsIntersect(bounds, visible) { continue }
            items.append(Item(el: el, facts: facts, under: paper ? Paper.paperUnder(el, pages) : nil))
            if paper && Paper.isPaper(el) { pages.append(el) }
        }
    }
}
