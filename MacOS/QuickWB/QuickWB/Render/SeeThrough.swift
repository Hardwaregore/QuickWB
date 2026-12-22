import CoreGraphics
import Foundation
import Synchronization

/// Core Graphics (macOS 26.6 on an M4) mixes up the colours when several threads paint see-through at the same time, each
/// into a bitmap of its own: a stroke goes on in the colour of another thread's. It takes an opacity below 1 or a blend,
/// and an edge that is smoothed; opaque paint and pictures are always right. So all paint of that kind goes between
/// `begin` and `end`, which let only threads with the very same paint in together, as those are that draw one element in
/// bands. RenderBoardTests.testSeeThroughColoursStayApart finds what was forgotten.
enum SeeThrough {
    struct Paint: Hashable {
        let color: [CGFloat]
        let alpha: Double
        let blend: Int32

        init(_ color: CGColor, _ alpha: Double = 1, _ blend: CGBlendMode = .normal) {
            self.color = color.components ?? []
            self.alpha = alpha
            self.blend = blend.rawValue
        }
    }

    /// Who is in: a key for the paint, or for the one thread that is in alone, and in the low 16 bits how many.
    private static let word = Atomic<UInt64>(0)
    private static let count: UInt64 = 0xffff
    private static let single: UInt64 = 1 << 63

    /// Waits until this may be painted; `end` has to follow on the same thread. Without a paint: several colours, alone. Only
    /// then may other pairs lie in between.
    static func begin(_ paint: Paint? = nil) {
        let me = key(pthread_self()) | single
        let mine = paint.map { key($0) & ~single } ?? me
        var tries = 0
        while true {
            let now = word.load(ordering: .relaxed)
            let holder = now & ~count
            if now & count == 0 {
                if word.weakCompareExchange(expected: now, desired: mine | 1, successOrdering: .acquiring, failureOrdering: .relaxed).exchanged { return }
            } else if holder == mine || holder == me {
                if word.weakCompareExchange(expected: now, desired: now + 1, successOrdering: .acquiring, failureOrdering: .relaxed).exchanged { return }
            } else {
                // Most paint takes a few microseconds, less than falling asleep and waking up.
                tries += 1
                if tries > 2000 { usleep(20) }
            }
        }
    }

    static func end() { word.wrappingSubtract(1, ordering: .releasing) }

    /// Alone, around paint that comes from a file and may take for ever: after a second the others go on all the same. A colour
    /// may then be wrong, but nobody waits for good.
    static func briefly(_ body: () -> Void) {
        final class Inside: Sendable {
            let still = Atomic<Bool>(true)
            func leave() { if still.exchange(false, ordering: .acquiringAndReleasing) { SeeThrough.end() } }
        }
        begin()
        let inside = Inside()
        DispatchQueue.global(qos: .userInteractive).asyncAfter(deadline: .now() + 1) { inside.leave() }
        body()
        inside.leave()
    }

    private static func key(_ value: some Hashable) -> UInt64 { UInt64(bitPattern: Int64(value.hashValue)) & ~count }

    /// The same around `body`, when it paints in `color` at `alpha` and that lets something through.
    static func with(_ color: CGColor, _ alpha: Double = 1, _ blend: CGBlendMode = .normal, _ body: () -> Void) {
        if alpha >= 1 && blend == .normal && color.alpha >= 1 { return body() }
        begin(Paint(color, alpha, blend))
        body()
        end()
    }

    /// Around `body`, which paints one line in the colour it gets; `alpha` and `blend` are what the context has.
    ///
    /// Core Graphics paints a line of more than 256 points in parts (macOS 26.6), and where they cover each other, see-through
    /// paint would be there twice: a dot at every joint, and all of the line that crosses itself. Such a line goes into a
    /// layer, opaque, and the layer has the opacity and the blend. A PDF keeps the line whole. `points` is nil when `body`
    /// itself paints in parts; `box` holds all of the line, for a small layer. `alone` is for lines inside `briefly`, which keeps the
    /// others out for a second and no longer.
    static func line(
        _ cg: CGContext, _ color: CGColor, _ alpha: Double = 1, _ blend: CGBlendMode = .normal, points: @autoclosure () -> Int?,
        box: @autoclosure () -> CGRect? = nil, alone: Bool = false, _ body: (CGColor) -> Void
    ) {
        func paint(_ body: () -> Void) { if alone { body() } else { with(color, alpha, blend, body) } }
        paint {
            guard alpha < 1 || blend != .normal || color.alpha < 1, points().map({ $0 > 256 && cg.width > 0 }) ?? true, let opaque = color.copy(alpha: 1)
            else { return body(color) }
            let box = box()
            if box?.isNull == true { return }
            cg.saveGState()
            cg.setAlpha(alpha * color.alpha)
            if let box { cg.beginTransparencyLayer(in: box, auxiliaryInfo: nil) } else { cg.beginTransparencyLayer(auxiliaryInfo: nil) }
            body(opaque)
            cg.endTransparencyLayer()
            cg.restoreGState()
        }
    }
}
