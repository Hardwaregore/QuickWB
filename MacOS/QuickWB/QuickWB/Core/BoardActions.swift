import Foundation

/// src/core/actions.ts: editing commands that only need the Store. Each one leaves the store in a committed state
/// (calls store.commit() when it changed elements), except applyStyle() while text is being edited: that change
/// joins the editing session, which the text editor commits as one undo step.
@MainActor
enum BoardActions {
    /// Highlighter strokes are this many times wider than the chosen stroke width.
    private static let highlighterFactor = 5.0
    private static let fitPadding = 64.0
    /// Content smaller than this fraction of the viewport at 100% is zoomed to fit fully.
    private static let deepZoomFraction = 1.0 / 20

    static func deleteSelection(_ store: Store) {
        if store.selection.isEmpty { return }
        store.removeElements(store.selection)
        store.commit()
    }

    /// Duplicate the selection, offset by 16 screen points down-right, and select the copies.
    static func duplicateSelection(_ store: Store) {
        let sel = store.selectedElements()
        if sel.isEmpty { return }
        let d = 16 / store.camera.z
        store.addElements(Elements.cloneElements(sel, d, d), select: true)
        store.commit()
    }

    /// The selected elements become one group (at least two unlocked ones).
    static func groupSelection(_ store: Store) {
        let sel = store.selectedElements().filter { !$0.locked }
        if sel.count < 2 { return }
        // Already exactly one group.
        if let first = sel[0].group, sel.allSatisfy({ $0.group == first }) { return }
        let group = Elements.newId()
        store.updateElements(sel.map { el in el.with { $0.group = group } })
        store.commit()
    }

    /// Dissolve the groups of the selected elements.
    static func ungroupSelection(_ store: Store) {
        let sel = store.selectedElements().filter { $0.group != nil }
        if sel.isEmpty { return }
        store.updateElements(sel.map { el in el.with { $0.group = nil } })
        store.commit()
    }

    /// Select every unlocked element (switches to the select tool).
    static func selectAll(_ store: Store) {
        store.setTool(.select)
        store.setSelection(store.elements.filter { !$0.locked }.map(\.id))
    }

    enum ReorderDirection: Sendable { case front, back, forward, backward }

    /// Change z-order of the selection, preserving the relative order of the selected elements.
    static func reorderSelection(_ store: Store, _ direction: ReorderDirection) {
        let sel = store.selection
        if sel.isEmpty { return }
        let cur = store.elements.items
        let picked = cur.map { sel.contains($0.id) }
        var next: [WBElement]
        switch direction {
        case .front, .back:
            let chosen = zip(cur, picked).filter(\.1).map(\.0)
            let others = zip(cur, picked).filter { !$0.1 }.map(\.0)
            next = direction == .front ? others + chosen : chosen + others
        case .forward, .backward:
            // Hop each selected element over its nearest unselected neighbour; sweep away from the direction of
            // travel so a selected block moves as one.
            next = cur
            var picked = picked
            if direction == .forward {
                for i in stride(from: next.count - 2, through: 0, by: -1) where picked[i] && !picked[i + 1] {
                    next.swapAt(i, i + 1)
                    picked.swapAt(i, i + 1)
                }
            } else {
                for i in stride(from: 1, to: next.count, by: 1) where picked[i] && !picked[i - 1] {
                    next.swapAt(i, i - 1)
                    picked.swapAt(i, i - 1)
                }
            }
        }
        if zip(next, cur).allSatisfy({ $0 === $1 }) { return }
        store.setElements(next)
        store.commit()
    }

    /// Move the selection by a SCREEN delta (arrow keys).
    static func nudgeSelection(_ store: Store, _ dxScreen: Double, _ dyScreen: Double) {
        if !dxScreen.isFinite || !dyScreen.isFinite { return }
        if dxScreen == 0 && dyScreen == 0 { return }
        let sel = store.selectedElements()
        if sel.isEmpty { return }
        let z = store.camera.z
        store.updateElements(sel.map { Elements.translateElement($0, dxScreen / z, dyScreen / z) })
        store.commit()
    }

    // MARK: - Style

    /// Apply a style change coming from the style panel. `input` uses SCREEN points for strokeWidth / fontSize
    /// (same units as store.prefs).
    ///  - Always merges into store.prefs.
    ///  - If elements are selected: applies to each (strokeWidth / fontSize divided by the current zoom), re-runs
    ///    relayout() for text-bearing elements, commits.
    ///  - While text is being edited (store.editingId) it applies to that element only and does NOT commit: the text
    ///    editor commits (or rolls back) the whole session, so it stays one undo step and a new empty text leaves no
    ///    trace.
    ///  - Highlighter paths keep their 5x width factor.
    ///  - cornerRadius (a share, clamped to 0...0.5) only reaches rect / diamond / note.
    ///  - `preview`: applies to the selection without committing, for a slider that is still being dragged; the final
    ///    call without it commits the whole drag as one undo step (or store.rollback() drops it).
    static func applyStyle(_ store: Store, _ input: StylePatch, preview: Bool = false) {
        var patch = input
        patch.cornerRadius = Corners.cornerRadiusValue(input.cornerRadius)
        store.setPrefs(patch)
        let edited = store.editingId.flatMap(store.getElement)
        let sel = edited.map { [$0] } ?? store.selectedElements()
        if sel.isEmpty { return }
        let z = store.camera.z
        let retext = patch.fontSize != nil || patch.fontFamily != nil

        let updated = sel.map { el -> WBElement in
            var own = patch
            if !Corners.takesCornerRadius(el.type) { own.cornerRadius = nil }
            // Nothing in the patch is for this element (a corner radius on a mixed selection's ellipse).
            if own.isEmpty { return el }
            if let width = own.strokeWidth { own.strokeWidth = width * (el.isHighlighter ? highlighterFactor : 1) / z }
            if let size = own.fontSize { own.fontSize = size / z }
            let next = el.with { $0.style = own.applied(to: $0.style) }
            let hasText = next.text.map { !$0.isEmpty } ?? false
            return retext || hasText ? Elements.relayout(next) : next
        }
        store.updateElements(updated)
        if edited == nil && !preview { store.commit() }
    }

    /// The style the panel should display, in SCREEN units: the first selected element's style (strokeWidth /
    /// fontSize multiplied by zoom) or, with no selection, store.prefs.
    static func currentStyle(_ store: Store) -> Style {
        let sel = store.selection
        guard !sel.isEmpty, let first = store.elements.first(where: { sel.contains($0.id) }) else { return store.prefs }
        let z = store.camera.z
        var style = first.style
        style.strokeWidth = style.strokeWidth * z / (first.isHighlighter ? highlighterFactor : 1)
        style.fontSize *= z
        return style
    }

    // MARK: - Inserting

    /// Insert elements centred on a world point (or the viewport centre), select them, switch to select tool, commit.
    static func insertElements(_ store: Store, _ els: [WBElement], _ center: Point? = nil) {
        guard let box = Elements.elementsAABB(els) else { return }
        let c = center ?? viewportCenter(store)
        if !c.x.isFinite || !c.y.isFinite { return }
        let dx = c.x - (box.x + box.w / 2)
        let dy = c.y - (box.y + box.h / 2)
        store.setTool(.select)
        store.addElements(els.map { Elements.translateElement($0, dx, dy) }, select: true)
        store.commit()
    }

    /// Size of a new graph on screen, and the share of the free area it may fill.
    private static let newGraph = (w: 480.0, h: 360.0, fill: 0.8)
    /// Width the graph panel takes at the left of a wide window, margins included.
    static let graphPanelWidth = 312.0

    /// A new interactive graph (`content`, else a blank one) in the middle of `free` (screen), selected.
    static func insertGraph(_ store: Store, _ free: Rect, _ content: GraphContent = Elements.defaultGraphContent()) {
        let z = store.camera.z
        // On wide windows the new graph sits beside its panel, not under it.
        let shift = store.viewport.w >= 640 ? max(0, graphPanelWidth - free.x) : 0
        var area = free
        if free.w - shift >= 240 {
            area.x += shift
            area.w -= shift
        }
        let k = min(1, area.w * newGraph.fill / newGraph.w, area.h * newGraph.fill / newGraph.h)
        let w = newGraph.w * (k > 0 ? k : 1) / z
        let h = newGraph.h * (k > 0 ? k : 1) / z
        var style = Elements.styleForTool(store.prefs, z, .select)
        style.opacity = 1
        style.fontSize = 13 / z
        let centre = CameraMath.screenToWorld(store.camera, Point(area.x + area.w / 2, area.y + area.h / 2))
        insertElements(store, [Elements.createGraph(Rect(x: 0, y: 0, w: w, h: h), content, style)], centre)
    }

    // MARK: - Locking

    /// Lock every selected element, clear the selection, commit.
    static func lockSelection(_ store: Store) {
        let sel = store.selectedElements()
        if sel.isEmpty { return }
        store.updateElements(sel.map { el in el.locked ? el : el.with { $0.locked = true } })
        // Cleared before commit so the history step never has a locked element selected.
        store.setSelection([])
        store.commit()
    }

    /// Unlock one element, select it (switching to the select tool), commit. No-op for unknown / unlocked ids.
    static func unlockElement(_ store: Store, _ id: String) {
        guard let el = store.getElement(id), el.locked else { return }
        store.setTool(.select)
        store.updateElements([Elements.withoutLock(el)])
        store.setSelection([id])
        store.commit()
    }

    /// Unlock every locked element and select them (switching to the select tool), one commit: the keyboard path
    /// back from Mod+Shift+L (main menu and context menu "Unlock all"). No-op when nothing is locked.
    static func unlockAll(_ store: Store) {
        let locked = store.elements.filter(\.locked)
        if locked.isEmpty { return }
        store.setTool(.select)
        store.updateElements(locked.map(Elements.withoutLock))
        store.setSelection(locked.map(\.id))
        store.commit()
    }

    /// Remove everything (undoable).
    static func clearBoard(_ store: Store) {
        if store.elements.isEmpty { return }
        store.setElements(ElementList.empty)
        store.commit()
    }

    // MARK: - Camera

    private static func viewportCenterScreen(_ store: Store) -> Point { Point(store.viewport.w / 2, store.viewport.h / 2) }

    /// Zoom in (1) / out (-1) one step around the viewport centre.
    static func zoomStep(_ store: Store, _ direction: Int) {
        let cam = store.camera
        store.setCamera(CameraMath.zoomAt(cam, viewportCenterScreen(store), CameraMath.stepZoom(cam.z, direction)))
    }

    /// Zoom to exactly 100% around the viewport centre.
    static func zoomReset(_ store: Store) {
        store.setCamera(CameraMath.zoomAt(store.camera, viewportCenterScreen(store), 1))
    }

    /// Fit all content (or, when empty, centre the origin at 100%). Padding 64 screen points; never zooms in past
    /// 100% unless the content is under 1/20 of the viewport's smaller side at 100% (deep-zoom content), which is
    /// fitted fully. `area` (screen, default the whole viewport) is the part of the viewport to fit into, e.g. the
    /// part not covered by floating chrome.
    static func zoomToFit(_ store: Store, _ area: Rect? = nil) {
        let vp = store.viewport
        guard let bounds = Elements.contentBounds(store.elements) else {
            store.setCamera(Camera(x: -vp.w / 2, y: -vp.h / 2, z: 1))
            return
        }
        if !(vp.w > 0 && vp.h > 0) { return }
        var a = Rect(x: 0, y: 0, w: vp.w, h: vp.h)
        if let area, area.w > 0, area.h > 0 { a = area }
        let size = Viewport(w: a.w, h: a.h)
        let pad = min(fitPadding, a.w / 8, a.h / 8)
        let fit = CameraMath.fitRect(bounds, size, pad)
        let tiny = max(bounds.w, bounds.h) < min(vp.w, vp.h) * deepZoomFraction
        let cam = fit.z > 1 && !tiny ? CameraMath.fitRect(bounds, size, pad, maxZoom: 1) : fit
        store.setCamera(Camera(x: cam.x - a.x / cam.z, y: cam.y - a.y / cam.z, z: cam.z))
    }

    /// Fit a world rect with padding (used by export auto-crop).
    static func zoomToRect(_ store: Store, _ rect: Rect, _ paddingPx: Double) {
        let vp = store.viewport
        if !(vp.w > 0 && vp.h > 0) { return }
        store.setCamera(CameraMath.fitRect(rect, vp, paddingPx))
    }

    /// World point at the centre of the viewport.
    static func viewportCenter(_ store: Store) -> Point { CameraMath.screenToWorld(store.camera, viewportCenterScreen(store)) }
}
