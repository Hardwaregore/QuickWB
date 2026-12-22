import AppKit

/// The menu of a right click on the board (src/ui/contextmenu.ts). Board/ calls `open` from rightMouseDown and from
/// a click with Control, and `openCentered` for Shift+F10.
///
/// Over an unlocked element that is not selected, that element is selected first; over the empty board the selection
/// goes, unless the pointer is inside the frame drawn around it (between the strokes of selected handwriting, say).
/// Over a locked element, and no unlocked one, nothing is selected and the menu offers Unlock.
@MainActor enum ContextMenu {
    /// Screen points.
    private static let hitTolerance = 6.0

    /// `at`: the pointer on the board, in screen points from its top left. `view` is the canvas.
    static func open(_ app: BoardApp, at point: Point, in view: NSView) {
        // A gesture must not go on under the menu.
        _ = app.tools?.cancelGesture()
        let entries = entries(app, at: point)
        let place = view.isFlipped ? NSPoint(x: point.x, y: point.y) : NSPoint(x: point.x, y: view.bounds.height - point.y)
        KitMenu.popUp(entries, at: place, in: view)
    }

    /// In the middle of the board, from the keyboard.
    static func openCentered(_ app: BoardApp, in view: NSView) {
        open(app, at: Point(view.bounds.width / 2, view.bounds.height / 2), in: view)
    }

    /// Whether a world point lies in the frame drawn around the selection.
    private static func inSelectionFrame(_ store: Store, _ world: Point, _ pad: Double) -> Bool {
        guard let frame = Handles.selectionFrame(store.selectedElements()) else { return false }
        let p = Geometry.rotatePoint(world, Point(frame.cx, frame.cy), -frame.rotation)
        return abs(p.x - frame.cx) <= frame.w / 2 + pad && abs(p.y - frame.cy) <= frame.h / 2 + pad
    }

    /// Selects what the click is about and says what can be done with it. Nothing while exporting or editing text.
    static func entries(_ app: BoardApp, at point: Point) -> [MenuEntry] {
        let store = app.store, actions = app.actions!
        if store.mode == .export || store.editingId != nil { return [] }

        let tolerance = hitTolerance / store.camera.z
        let world = CameraMath.screenToWorld(store.camera, point)
        let finite = world.x.isFinite && world.y.isFinite
        let hit = finite ? Elements.hitTestAll(store.elements, world, tolerance) : nil
        // Locked elements are invisible to the pointer; the menu is the one place to unlock them.
        let lockedHit = hit == nil && finite ? Elements.hitTestAll(store.elements, world, tolerance, includeLocked: true) : nil
        // Locked or not: pages are often locked to draw on them, or covered in drawings.
        let pageUnder = finite ? AnnotatedPDF.pdfPageAt(store.elements, world, tolerance) : nil
        let kept = hit == nil && finite && inSelectionFrame(store, world, tolerance)

        let exportEntry = { (assetId: String) in
            MenuEntry.item("Export annotated PDF", icon: .export) { actions.exportAnnotatedPdf?(assetId) }
        }
        let paste = MenuEntry.item("Paste", icon: .paste, keys: "Mod+V") { actions.paste() }
        let copy = MenuEntry.item("Copy", icon: .copy, keys: "Mod+C") { actions.copy() }
        let selectAll = MenuEntry.item("Select all", icon: .select, keys: "Mod+A", disabled: !app.state.anyUnlocked) { actions.selectAll() }

        if store.readOnly {
            if let hit, !store.selection.contains(hit.id) { store.setSelection([hit.id]) }
            else if hit == nil, !kept, !store.selection.isEmpty { store.setSelection([]) }
            var viewing: [MenuEntry] = []
            if !store.selection.isEmpty { viewing.append(copy) }
            if let pdf = pageUnder?.assetId ?? actions.selectedPdfAsset?() { viewing.append(exportEntry(pdf)) }
            if !viewing.isEmpty { viewing.append(.separator) }
            return viewing + [selectAll]
        }

        if let locked = lockedHit, locked.locked, !kept {
            if !store.selection.isEmpty { store.setSelection([]) }
            return [.item("Unlock", icon: .unlock) { actions.unlockElement(locked.id) }]
                + (pageUnder?.assetId.map { [exportEntry($0)] } ?? []) + [.separator, paste, selectAll]
        }

        if let hit {
            if !store.selection.contains(hit.id) {
                if store.tool != .select { actions.setTool(.select) }
                store.setSelection([hit.id])
            }
        } else if !kept, !store.selection.isEmpty {
            store.setSelection([])
        }

        let selected = store.selectedElements()
        let hasSelection = !store.selection.isEmpty
        var entries: [MenuEntry] = []
        if hasSelection { entries += [.item("Cut", icon: .cut, keys: "Mod+X") { actions.cut() }, copy] }
        entries.append(paste)
        if hasSelection {
            entries.append(.item("Duplicate", icon: .duplicate, keys: "Mod+D") { actions.duplicateSelection() })
            if selected.filter({ !$0.locked }).count > 1 { entries.append(.item("Group", icon: .group, keys: "Mod+G") { actions.groupSelection() }) }
            if selected.contains(where: { $0.group != nil }) {
                entries.append(.item("Ungroup", icon: .ungroup, keys: "Mod+Shift+G") { actions.ungroupSelection() })
            }
            entries += [
                .item("Lock", icon: .lock, keys: "Mod+Shift+L") { actions.lockSelection() },
                .item("Solve selection", icon: .solve) { actions.solveSelection() },
            ]
            // Offered for pen strokes; when it cannot run, the reason is shown under it.
            if selected.contains(where: Handwriting.isPenStroke) {
                let reason = actions.handwritingUnavailable()
                entries.append(.item(Handwriting.handwritingLabel, icon: .handwriting, command: .handwritingToLatex, disabled: reason != nil) {
                    actions.handwritingToLatex()
                })
                if let reason { entries.append(.note(reason)) }
            }
            entries += [
                .separator,
                .item("Bring to front", icon: .front, keys: "Shift+]") { actions.reorder(.front) },
                .item("Bring forward", icon: .forward, keys: "]") { actions.reorder(.forward) },
                .item("Send backward", icon: .backward, keys: "[") { actions.reorder(.backward) },
                .item("Send to back", icon: .back, keys: "Shift+[") { actions.reorder(.back) },
            ]
        }
        entries.append(.separator)
        if let pdf = pageUnder?.assetId ?? actions.selectedPdfAsset?() { entries.append(exportEntry(pdf)) }
        entries.append(selectAll)
        // Also in a menu opened from the keyboard, which never lands on a locked element.
        if app.state.anyLocked { entries.append(.item("Unlock all", icon: .unlock) { actions.unlockAll() }) }
        if hasSelection { entries.append(.item("Delete", icon: .trash, keys: "Delete", danger: true) { actions.deleteSelection() }) }
        return entries
    }
}
