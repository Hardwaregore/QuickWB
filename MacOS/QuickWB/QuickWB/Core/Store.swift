import Foundation

/// src/core/store.ts: the single app state container.
///
/// - All state is read through read-only properties and changed ONLY through the methods below; each method
///   notifies subscribers synchronously with the set of ChangeKinds it touched (no notification when nothing
///   changed).
/// - Element edits are TRANSIENT until `commit()` is called. A gesture (drag, resize, typing) mutates freely, then
///   calls commit() once => one undo step. `rollback()` discards uncommitted edits (Escape during a drag).
/// - History stores snapshots of the (immutable) element list + selection, at most 200 undo steps.
/// - Selection invariant: the selection is empty unless the tool is 'select', except for the element being
///   text-edited (editingId), which stays selected while the editor is open. Every method below enforces it, so
///   creation tools never act on (style, delete) a hidden selection.
/// - Remote edits (live collaboration) arrive through `applyRemote`: they are not an undo step and are rebased
///   into every snapshot, so undo and redo only ever revert the local user's own changes.
/// - View only (`access == .view`, a viewer of a shared board): the one choke point for every local change.
///   Element edits, undo / redo, text editing and every tool but select and hand are refused (onRefused is told),
///   so nothing the server would refuse is ever made here. Remote changes, refit, loadDocument and the
///   per-person camera / prefs / theme still work.
@MainActor
final class Store {
    typealias Listener = @MainActor (Set<ChangeKind>) -> Void

    private static let maxUndoSteps = 200

    /// The tools a view-only board keeps: looking around and selecting (to copy).
    nonisolated static let viewTools: Set<ToolId> = [.select, .hand]

    private struct Snapshot {
        var elements: ElementList
        let selection: Set<String>
    }

    private struct HistoryKey: Equatable {
        let canUndo: Bool
        let canRedo: Bool
        let hasUncommitted: Bool
    }

    let assets = AssetStore()

    /// Z-ordered: later elements are drawn on top.
    private(set) var elements = ElementList.empty
    private(set) var selection: Set<String> = []
    private(set) var camera = Camera(x: 0, y: 0, z: 1)
    private(set) var viewport = Viewport(w: 0, h: 0)
    private(set) var tool = ToolId.select
    /// When true, creation tools stay active after creating an element.
    private(set) var toolLocked = false
    /// Defaults for new elements. strokeWidth / fontSize are SCREEN points.
    private(set) var prefs = Elements.defaultPrefs()
    private(set) var theme = ThemeName.light
    /// Id of the element whose text is being edited in the text editor overlay, or nil.
    private(set) var editingId: String?
    private(set) var overlay = Overlay()
    /// `.export` while the user is choosing a crop for export; tools are disabled then.
    private(set) var mode = AppMode.board
    /// Export crop rectangle in world units (only meaningful in `.export` mode).
    private(set) var crop: Rect?
    /// The solve tool's highlighted region while it is being dragged or solved, else nil.
    private(set) var solve: SolveState?
    /// Counts loadDocument() calls: lets async work notice that the board was replaced meanwhile.
    private(set) var documentEpoch = 0
    /// See BoardAccessMode.
    private(set) var access = BoardAccessMode.edit

    /// Told when a change was refused because the board is view only (the UI says so).
    var onRefused: (() -> Void)?

    /// states[index] is the last committed state; undo steps back, redo forward.
    private var states = [Snapshot(elements: .empty, selection: [])]
    private var index = 0

    private var listeners: [(id: Int, call: Listener)] = []
    private var nextListener = 0

    init() {
        assets.onChange = { [weak self] _ in self?.emit([.assets]) }
    }

    // MARK: - Reading

    /// True when nothing on the board may be changed here (access `.view`).
    var readOnly: Bool { access == .view }
    var canUndo: Bool { index > 0 || hasUncommitted }
    var canRedo: Bool { index < states.count - 1 }
    /// True when there are element edits not yet commit()ed.
    var hasUncommitted: Bool { elements !== states[index].elements }
    /// The elements of the last commit (the same list as `elements` unless hasUncommitted).
    var committedElements: ElementList { states[index].elements }

    /// The (first) element with this id in the working copy. O(1) after the first lookup on a given list.
    func getElement(_ id: String) -> WBElement? { elements.element(id) }

    /// Selected elements in z-order.
    func selectedElements() -> [WBElement] {
        selection.isEmpty ? [] : elements.filter { selection.contains($0.id) }
    }

    /// Returns an unsubscribe function.
    @discardableResult
    func subscribe(_ listener: @escaping Listener) -> @MainActor () -> Void {
        nextListener += 1
        let id = nextListener
        listeners.append((id, listener))
        return { [weak self] in self?.listeners.removeAll { $0.id == id } }
    }

    // MARK: - Element edits

    /// Replace the whole element list (transient). Drops selected / editing ids that no longer exist.
    func setElements(_ next: ElementList) {
        if next === elements || refused() { return }
        mutateElements { self.elements = next }
    }

    func setElements(_ next: [WBElement]) { setElements(ElementList(next)) }

    /// Append on top (transient). With `select` the selection becomes exactly these elements.
    func addElements(_ els: [WBElement], select: Bool = false) {
        if refused() { return }
        let known = elements.byId
        var seen = Set<String>()
        let fresh = els.filter { known[$0.id] == nil && seen.insert($0.id).inserted }
        mutateElements(select ? Set(fresh.map(\.id)) : nil) {
            if !fresh.isEmpty { self.elements = ElementList(self.elements.items + fresh) }
        }
    }

    /// Replace existing elements, matched by id (transient). Unknown ids are ignored.
    func updateElements(_ updated: [WBElement]) {
        if updated.isEmpty || refused() { return }
        let positions = elements.byId
        var items = elements.items
        var changed = false
        if positions.count == items.count {
            // (A repeated id in `updated`: the last one counts.)
            var last: [Int: WBElement] = [:]
            for el in updated { if let i = positions[el.id] { last[i] = el } }
            for (i, el) in last where items[i] !== el {
                items[i] = el
                changed = true
            }
        } else {
            let byId = Dictionary(updated.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
            for i in items.indices {
                guard let el = byId[items[i].id], el !== items[i] else { continue }
                items[i] = el
                changed = true
            }
        }
        if !changed { return }
        let next = ElementList(items)
        next.shareIndex(from: elements)
        mutateElements { self.elements = next }
    }

    /// Remove by id (transient). Also removes them from the selection.
    func removeElements(_ ids: some Sequence<String>) {
        let drop = Set(ids)
        if drop.isEmpty || refused() { return }
        let next = elements.items.filter { !drop.contains($0.id) }
        if next.count == elements.count { return }
        mutateElements { self.elements = ElementList(next) }
    }

    /// Replace derived geometry (text sizes, once the math engine can typeset) with `fn`'s result everywhere,
    /// history included: not an edit and not an undo step. Notifies `.measure` only, so nothing is saved because
    /// of it.
    func refit(_ fn: (WBElement) -> WBElement) {
        var done: [ObjectIdentifier: (from: WBElement, to: WBElement)] = [:]
        var lists: [ObjectIdentifier: ElementList] = [:]
        // Neighbouring snapshots hold mostly the same elements in the same places.
        var near: (from: [WBElement], to: [WBElement]) = ([], [])
        func one(_ el: WBElement) -> WBElement {
            if let known = done[ObjectIdentifier(el)] { return known.to }
            let next = fn(el)
            done[ObjectIdentifier(el)] = (el, next)
            return next
        }
        func all(_ els: ElementList) -> ElementList {
            if let known = lists[ObjectIdentifier(els)] { return known }
            var changed = false
            var mapped: [WBElement] = []
            mapped.reserveCapacity(els.count)
            for (i, el) in els.items.enumerated() {
                let next = i < near.from.count && near.from[i] === el ? near.to[i] : one(el)
                if next !== el { changed = true }
                mapped.append(next)
            }
            near = (els.items, mapped)
            let next = changed ? ElementList(mapped) : els
            if changed { next.shareIndex(from: els) }
            lists[ObjectIdentifier(els)] = next
            return next
        }
        let before = states
        let next = all(elements)
        for i in states.indices { states[i].elements = all(states[i].elements) }
        // `lists` goes by identity: the old lists stay alive until here.
        withExtendedLifetime(before) {}
        if next === elements { return }
        elements = next
        emit([.measure])
    }

    /// Applies element changes made by someone else (see RemoteChange) without an undo step. The batch is written
    /// into the working copy and rebased into every snapshot, undo and redo alike: an added element appears in all
    /// of them, a deleted one leaves all of them, a 'set' patches each snapshot's own version of the element (other
    /// fields stay as the local user had them), 'order' reorders the ids each snapshot has, 'move' moves the element
    /// in each snapshot that holds it. A 'put' of an element the working copy already holds only replaces it where
    /// it exists, so undoing its local creation still removes it.
    ///
    /// canUndo, canRedo and hasUncommitted do not change: during a gesture the gesture's own edits are kept, and a
    /// later rollback() returns to the (rebased) committed state. A 'put' leaves exactly its element in the working
    /// copy. Selection, hover / eraser ids and the text-editing id are dropped for removed elements; replacing the
    /// edited element keeps the editor open.
    func applyRemote(_ changes: [RemoteChange]) {
        if changes.isEmpty { return }
        let before = elements
        let historyBefore = historyKey
        let rebase = RemoteRebase(changes)
        // The working copy first: it decides which 'put's are additions. Then the newest snapshot, which is closest to it.
        let next = rebase.list(before, true)
        for i in states.indices.reversed() {
            let list = rebase.list(states[i].elements)
            if list !== states[i].elements { states[i].elements = list }
        }
        elements = next
        var kinds = Set<ChangeKind>()
        if next !== before {
            kinds.insert(.elements)
            reconcile(&kinds)
            pruneOverlay(&kinds)
        }
        if historyKey != historyBefore { kinds.insert(.history) }
        emit(kinds)
    }

    // MARK: - History

    /// Record the current elements as one undo step (no-op if nothing changed since the last commit). Clears redo.
    func commit() {
        let before = historyKey
        if pushState(), historyKey != before { emit([.history]) }
    }

    private func pushState() -> Bool {
        if !hasUncommitted { return false }
        states.removeSubrange((index + 1)...)
        states.append(Snapshot(elements: elements, selection: selection))
        if states.count > Store.maxUndoSteps + 1 { states.removeFirst() }
        index = states.count - 1
        return true
    }

    /// Discard uncommitted element edits.
    func rollback() {
        if !hasUncommitted { return }
        mutateElements { self.elements = self.states[self.index].elements }
    }

    /// Commits pending edits first, then steps back. Restores the selection of that step (existing ids only;
    /// nothing outside the select tool). Clears editingId.
    func undo() {
        if refused() { return }
        _ = pushState()
        if index == 0 { return }
        restore(index - 1)
    }

    func redo() {
        if refused() { return }
        if index >= states.count - 1 { return }
        restore(index + 1)
    }

    // MARK: - UI state

    /// Outside the select tool only the element being edited can be selected (see the selection invariant).
    func setSelection(_ ids: some Sequence<String>) {
        let next = allowedSelection(withGroups(Set(ids)))
        if next == selection { return }
        selection = next
        emit([.selection])
    }

    /// `ids` plus every element that is grouped with one of them (a group is selected as a whole).
    private func withGroups(_ ids: Set<String>) -> Set<String> {
        if ids.isEmpty { return ids }
        var groups = Set<String>()
        for el in elements { if let group = el.group, ids.contains(el.id) { groups.insert(group) } }
        if groups.isEmpty { return ids }
        var ids = ids
        for el in elements { if let group = el.group, !el.locked, groups.contains(group) { ids.insert(el.id) } }
        return ids
    }

    /// Zoom is clamped with clampZoom; non-finite x/y are rejected (camera unchanged).
    func setCamera(_ camera: Camera) {
        guard let next = Store.usable(camera), next != self.camera else { return }
        self.camera = next
        emit([.camera])
    }

    private static func usable(_ c: Camera) -> Camera? {
        guard c.x.isFinite, c.y.isFinite, c.z.isFinite, c.z > 0 else { return nil }
        return Camera(x: c.x, y: c.y, z: CameraMath.clampZoom(c.z))
    }

    func setViewport(_ viewport: Viewport) {
        guard viewport.w.isFinite, viewport.h.isFinite, viewport.w >= 0, viewport.h >= 0, viewport != self.viewport else { return }
        self.viewport = viewport
        emit([.viewport])
    }

    /// Always clears editingId; switching away from 'select' also clears the selection.
    func setTool(_ tool: ToolId) {
        if !Store.viewTools.contains(tool), refused() { return }
        var kinds = Set<ChangeKind>()
        if tool != self.tool {
            self.tool = tool
            kinds.insert(.tool)
        }
        stopEditing(&kinds)
        if tool != .select, !selection.isEmpty {
            selection = []
            kinds.insert(.selection)
        }
        emit(kinds)
    }

    func setToolLocked(_ locked: Bool) {
        if locked == toolLocked { return }
        toolLocked = locked
        emit([.tool])
    }

    func setPrefs(_ patch: StylePatch) {
        let next = patch.applied(to: prefs)
        if next == prefs { return }
        prefs = next
        emit([.prefs])
    }

    func setTheme(_ theme: ThemeName) {
        if theme == self.theme { return }
        self.theme = theme
        emit([.theme])
    }

    /// Start (id) or stop (nil) text editing. Starting selects only that element; stopping outside the select tool
    /// clears the selection.
    func setEditing(_ id: String?) {
        if id != nil, refused() { return }
        var kinds = Set<ChangeKind>()
        if let id {
            if getElement(id) == nil { return }
            if selection != [id] {
                selection = [id]
                kinds.insert(.selection)
            }
        }
        if id != editingId {
            editingId = id
            kinds.insert(.editing)
        }
        let allowed = allowedSelection(selection)
        if allowed != selection {
            selection = allowed
            kinds.insert(.selection)
        }
        emit(kinds)
    }

    /// Change some of the overlay: `store.setOverlay { $0.marquee = r }`.
    func setOverlay(_ change: (inout Overlay) -> Void) {
        var next = overlay
        change(&next)
        let cur = overlay
        if next.marquee == cur.marquee, next.draft === cur.draft, next.eraserTrail == cur.eraserTrail,
            next.erasing == cur.erasing, next.hoverId == cur.hoverId
        { return }
        overlay = next
        emit([.overlay])
    }

    /// Entering 'export' clears editingId and the overlay; leaving it clears crop.
    func setMode(_ mode: AppMode) {
        if mode == self.mode { return }
        self.mode = mode
        var kinds: Set<ChangeKind> = [.mode]
        if mode == .export {
            stopEditing(&kinds)
            if !overlay.isEmpty {
                overlay = Overlay()
                kinds.insert(.overlay)
            }
        } else if crop != nil {
            crop = nil
            kinds.insert(.crop)
        }
        emit(kinds)
    }

    func setCrop(_ crop: Rect?) {
        if crop == self.crop { return }
        self.crop = crop
        emit([.crop])
    }

    /// Set / clear the solve highlight (see SolveState). Not affected by tool or mode changes.
    func setSolve(_ solve: SolveState?) {
        if solve == self.solve { return }
        self.solve = solve
        emit([.solve])
    }

    /// Switch between editing and view only (see BoardAccessMode). Becoming view only drops what the user had not
    /// committed, closes the text editor and leaves a creation tool for the select tool.
    func setAccess(_ access: BoardAccessMode) {
        if access == self.access { return }
        var kinds: Set<ChangeKind> = [.access]
        if access == .view {
            let before = elements
            let historyBefore = historyKey
            elements = states[index].elements
            if elements !== before { kinds.insert(.elements) }
            stopEditing(&kinds)
            if !Store.viewTools.contains(tool) {
                tool = .select
                kinds.insert(.tool)
            }
            reconcile(&kinds)
            if historyKey != historyBefore { kinds.insert(.history) }
        }
        self.access = access
        emit(kinds)
    }

    // MARK: - Document

    /// Replace the board. Resets history, selection, editing; applies doc.camera if present.
    func loadDocument(_ doc: DocumentData) {
        var kinds: Set<ChangeKind> = [.elements, .history]
        documentEpoch += 1
        elements = ElementList(doc.elements)
        states = [Snapshot(elements: elements, selection: [])]
        index = 0
        if !selection.isEmpty {
            selection = []
            kinds.insert(.selection)
        }
        stopEditing(&kinds)
        if let next = doc.camera.flatMap(Store.usable), next != camera {
            camera = next
            kinds.insert(.camera)
        }
        emit(kinds)
    }

    func toDocument() -> DocumentData { DocumentData(elements: elements.items, camera: camera) }

    // MARK: - Internals

    /// True (and onRefused told) when the board is view only: the caller must not change anything.
    private func refused() -> Bool {
        if access != .view { return false }
        onRefused?()
        return true
    }

    private var historyKey: HistoryKey { HistoryKey(canUndo: canUndo, canRedo: canRedo, hasUncommitted: hasUncommitted) }

    private func stopEditing(_ kinds: inout Set<ChangeKind>) {
        if editingId == nil { return }
        editingId = nil
        kinds.insert(.editing)
    }

    /// Runs an element mutation, then prunes selection / editing ids that vanished and emits one notification
    /// covering everything that changed.
    private func mutateElements(_ selectOverride: Set<String>? = nil, _ fn: () -> Void) {
        let before = elements
        let historyBefore = historyKey
        fn()
        var kinds = Set<ChangeKind>()
        if elements !== before { kinds.insert(.elements) }
        reconcile(&kinds, selectOverride)
        if historyKey != historyBefore { kinds.insert(.history) }
        emit(kinds)
    }

    /// Drops hover / eraser ids of elements that no longer exist.
    private func pruneOverlay(_ kinds: inout Set<ChangeKind>) {
        if overlay.hoverId == nil && overlay.erasing.isEmpty { return }
        let ids = elements.byId
        let hoverGone = overlay.hoverId.map { ids[$0] == nil } ?? false
        let erasing = overlay.erasing.filter { ids[$0] != nil }
        if !hoverGone && erasing.count == overlay.erasing.count { return }
        if hoverGone { overlay.hoverId = nil }
        overlay.erasing = erasing
        kinds.insert(.overlay)
    }

    private func reconcile(_ kinds: inout Set<ChangeKind>, _ selectOverride: Set<String>? = nil) {
        if let id = editingId, elements.byId[id] == nil { stopEditing(&kinds) }
        let pruned = allowedSelection(existing(selectOverride ?? selection))
        if pruned != selection {
            selection = pruned
            kinds.insert(.selection)
        }
    }

    private func existing(_ ids: Set<String>) -> Set<String> {
        if ids.isEmpty { return ids }
        let known = elements.byId
        return ids.filter { known[$0] != nil }
    }

    /// `sel` restricted by the selection invariant: unchanged in the select tool; otherwise at most the element
    /// being edited.
    private func allowedSelection(_ sel: Set<String>) -> Set<String> {
        if tool == .select || sel.isEmpty { return sel }
        if let id = editingId, sel.contains(id) { return [id] }
        return []
    }

    private func restore(_ target: Int) {
        let before = elements
        var kinds: Set<ChangeKind> = [.history]
        index = target
        let snap = states[target]
        elements = snap.elements
        if elements !== before { kinds.insert(.elements) }
        stopEditing(&kinds)
        let sel = allowedSelection(existing(snap.selection))
        if sel != selection {
            selection = sel
            kinds.insert(.selection)
        }
        emit(kinds)
    }

    private func emit(_ kinds: Set<ChangeKind>) {
        if kinds.isEmpty { return }
        for listener in listeners { listener.call(kinds) }
    }
}
