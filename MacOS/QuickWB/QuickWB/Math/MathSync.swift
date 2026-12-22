import Foundation

/// Which elements have formulas, and keeping the board in step with the math engine (src/math/sync.ts, index.ts).
enum MathSync {
    /// Does the element's text contain at least one formula?
    static func elementHasMath(_ el: WBElement) -> Bool {
        guard let text = el.text, MathSegments.hasMathMarkup(text) else { return false }
        return MathSegments.parseMath(text).contains(where: \.isMath)
    }

    /// Await before measuring or rasterising `elements`: loads the engine when any of them has math.
    /// Without the engine the source is shown.
    static func ensureMathReady(_ elements: some Sequence<WBElement>) async {
        if !MathEngine.mathReady(), elements.contains(where: elementHasMath) { await MathEngine.loadMath() }
    }

    static func remeasure(_ el: WBElement) -> WBElement { elementHasMath(el) ? Elements.relayout(el) : el }

    /// Loads the engine, and re-measures elements whose stored size was taken from the source (or on another
    /// machine). That is derived geometry, so it is applied to the history too (Store.refit): no undo step, and the
    /// board is not marked as edited. `redraw` is called once the engine is ready. Returns a dispose function.
    @MainActor
    static func watchMath(_ store: Store, _ redraw: @escaping @MainActor () -> Void) -> @MainActor () -> Void {
        var epoch = store.documentEpoch
        let refit: @MainActor () -> Void = { [weak store] in
            store?.refit(remeasure)
            redraw()
        }
        let offReady = MathEngine.onMathReady(refit)
        let offStore = store.subscribe { [weak store] _ in
            guard let store, store.documentEpoch != epoch else { return }
            epoch = store.documentEpoch
            if MathEngine.mathReady() {
                refit()
            } else if store.elements.contains(where: elementHasMath) {
                MathEngine.preload()
            }
        }
        if MathEngine.mathReady() { refit() } else { MathEngine.preload() }
        return {
            offReady()
            offStore()
        }
    }
}
