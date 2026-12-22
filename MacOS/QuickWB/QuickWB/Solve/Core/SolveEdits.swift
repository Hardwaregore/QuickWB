import Foundation

/// What the model was told it may name, and which element each handle stands for.
struct EditTargets: Equatable, Sendable {
    var listed: [SolveEditable] = []
    /// handle ("e1") -> element id
    var ids: [String: String] = [:]
}

/// What a set of edits comes to: elements with their new content, and the ids to remove.
struct EditOutcome: Sendable {
    var updated: [WBElement] = []
    var removed: [String] = []
    var isEmpty: Bool { updated.isEmpty && removed.isEmpty }
}

/// src/solve/edits.ts: Solve changing what is already on the board: which elements the model is told about
/// (editablesOf), and what its edits do to the board (applyEdits).
///
/// The model names a listed element by its handle ("e3"), or reaches what is not listed (handwriting) with a box
/// on the picture: everything whose middle lies in the box. Never changed: locked elements, anything outside the
/// picture, and, by a box, an element much larger than the box (a photo whose middle happens to lie under a word
/// that is being erased).
enum SolveEdits {
    static let noEditTargets = EditTargets()
    static let noEdits = EditOutcome()

    /// A box-targeted edit leaves alone what is this many times wider or taller than its box.
    private static let boxOversize = 2.0

    private static func kindOf(_ el: WBElement) -> String {
        switch el.type {
        case .text: return "text"
        case .rect: return "rectangle"
        case .ellipse: return "ellipse"
        case .diamond: return "diamond"
        case .note: return "sticky note"
        case .line: return el.style.arrowStart != .none || el.style.arrowEnd != .none ? "arrow" : "line"
        case .path: return el.isHighlighter ? "highlighter stroke" : "pen stroke"
        case .image: return "image"
        case .file: return "file"
        case .graph: return "graph"
        }
    }

    private static func textOf(_ el: WBElement) -> String { el.graph?.title ?? el.text ?? "" }

    private static func middle(_ r: Rect) -> Point { Point(r.x + r.w / 2, r.y + r.h / 2) }

    private static func contains(_ r: Rect, _ p: Point) -> Bool { p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h }

    /// The elements of the picture the model may name: unlocked, middle inside the picture, everything but pen
    /// strokes (too many to list; they are reached by a box), in reading order, at most SolveLimits.editables.
    /// Boxes are pixels of the picture as sent.
    static func editablesOf(_ elements: some Sequence<WBElement>, _ picture: SolvePicture?) -> EditTargets {
        guard let picture else { return noEditTargets }
        let sx = picture.width / picture.rect.w
        let sy = picture.height / picture.rect.h
        var inside: [(el: WBElement, box: Rect, order: Int)] = []
        for el in elements where !el.locked && !(el.type == .path && !el.isHighlighter) {
            let box = Elements.elementAABB(el)
            if contains(picture.rect, middle(box)) { inside.append((el, box, inside.count)) }
        }
        inside.sort { a, b in
            let (ay, by) = (a.box.y + a.box.h / 2, b.box.y + b.box.h / 2)
            return ay != by ? ay < by : a.box.x != b.box.x ? a.box.x < b.box.x : a.order < b.order
        }
        func clampX(_ v: Double) -> Double { max(0, min(picture.width, v)) }
        func clampY(_ v: Double) -> Double { max(0, min(picture.height, v)) }
        var out = EditTargets()
        for (i, (el, box, _)) in inside.prefix(SolveLimits.editables).enumerated() {
            let ref = "e\(i + 1)"
            out.ids[ref] = el.id
            out.listed.append(SolveEditable(
                ref: ref, kind: kindOf(el),
                left: clampX((box.x - picture.rect.x) * sx), top: clampY((box.y - picture.rect.y) * sy),
                right: clampX((box.x + box.w - picture.rect.x) * sx), bottom: clampY((box.y + box.h - picture.rect.y) * sy),
                text: SolveText.cut(textOf(el), SolveLimits.editableTextChars)))
        }
        return out
    }

    /// The board while edits are applied: elements by id, in their order.
    private struct Board {
        private(set) var order: [String] = []
        private var elements: [String: WBElement] = [:]

        init(_ given: some Sequence<WBElement>) { for el in given { self[el.id] = el } }

        subscript(id: String) -> WBElement? {
            get { elements[id] }
            set { if elements.updateValue(newValue!, forKey: id) == nil { order.append(id) } }
        }
        mutating func remove(_ id: String) { elements[id] = nil }
        var all: some Sequence<WBElement> { order.lazy.compactMap { elements[$0] } }
    }

    /// The elements one edit is about, as they are now.
    private static func targetsOf(_ edit: SolveEdit, _ current: Board, _ picture: SolvePicture, _ targets: EditTargets) -> [WBElement] {
        if !edit.element.isEmpty {
            guard let id = targets.ids[edit.element.lowercased()], let el = current[id], !el.locked else { return [] }
            return [el]
        }
        let a = SolveVision.pictureToWorld(picture, edit.left, edit.top)
        let b = SolveVision.pictureToWorld(picture, edit.right, edit.bottom)
        let box = Rect(x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y)
        guard box.w > 0, box.h > 0 else { return [] }
        return current.all.filter { el in
            if el.locked { return false }
            let r = Elements.elementAABB(el)
            return contains(box, middle(r)) && !(r.w > box.w * boxOversize || r.h > box.h * boxOversize)
        }
    }

    private static func withText(_ el: WBElement, _ text: String) -> WBElement {
        if let old = el.text { return SolveText.same(old, text) ? el : Elements.relayout(el.with { $0.text = text }) }
        if let graph = el.graph { return SolveText.same(graph.title, text) ? el : el.with { $0.graph?.title = text } }
        return el
    }

    /// What `edits` do to `elements`, in order (a later edit sees the earlier ones; an element that was removed
    /// stays removed). Without a picture there is nothing to place them by: no change.
    ///  - delete: the targets are removed.
    ///  - update: a new text goes to the one target that can hold text (never several at once); a colour becomes the
    ///    stroke colour of every target; dx / dy move every target, in pixels of the picture.
    static func applyEdits(_ edits: [SolveEdit], _ elements: some Sequence<WBElement>, _ picture: SolvePicture?, _ targets: EditTargets) -> EditOutcome {
        guard let picture, !edits.isEmpty else { return noEdits }
        let original = Board(elements)
        var current = original
        var removed: [String] = []
        let kx = picture.rect.w / picture.width
        let ky = picture.rect.h / picture.height
        for edit in edits {
            let found = targetsOf(edit, current, picture, targets)
            if found.isEmpty { continue }
            if edit.action == .delete {
                for el in found {
                    current.remove(el.id)
                    removed.append(el.id)
                }
                continue
            }
            let writable = found.filter { $0.type != .path && $0.type != .line && $0.type != .image && $0.type != .file }
            for el in found {
                var next = el
                if !edit.text.isEmpty && writable.count == 1 && writable[0] === el { next = withText(next, edit.text) }
                if let color = edit.color {
                    let stroke = SolveLayout.solveStrokeColor(color)
                    if next.style.stroke != stroke && next.type != .image && next.type != .file { next = next.with { $0.style.stroke = stroke } }
                }
                next = Elements.translateElement(next, edit.dx * kx, edit.dy * ky)
                if next !== el { current[el.id] = next }
            }
        }
        return EditOutcome(updated: current.all.filter { original[$0.id] !== $0 }, removed: removed)
    }

    /// `elements` as they are once `outcome` is applied (for laying the answer out around them).
    static func afterEdits(_ elements: some Sequence<WBElement>, _ outcome: EditOutcome) -> [WBElement] {
        if outcome.isEmpty { return Array(elements) }
        let gone = Set(outcome.removed)
        let changed = Dictionary(outcome.updated.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        return elements.filter { !gone.contains($0.id) }.map { changed[$0.id] ?? $0 }
    }
}
