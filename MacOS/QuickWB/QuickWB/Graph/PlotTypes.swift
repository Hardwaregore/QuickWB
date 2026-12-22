import Foundation

// The graph part of src/solve/types.ts: what a solution's graph consists of. Flat and fully required (it is
// also the schema the model follows): "not applicable" is '' / [] / 0, never nil.

/// Colours the model may pick; layout maps them to board colours ('ink' follows the theme).
enum SolveColor: String, Sendable, CaseIterable { case ink, gray, red, orange, green, blue, purple }

/// How `expr` (and `expr2`) of a curve are read, see types.ts CurveKind. The same names as a graph element's.
typealias CurveKind = GraphCurveKind

struct SolveCurve: Equatable, Sendable {
    var kind: CurveKind
    var expr: String
    /// Only used by 'parametric' (y(t)); '' otherwise.
    var expr2: String = ""
    /// Parameter range for 'parametric' / 'polar'; ignored otherwise (0, 0).
    var tMin: Double = 0
    var tMax: Double = 0
    /// Legend text; '' = no legend entry.
    var label: String = ""
    var color: SolveColor = .ink
    var dashed: Bool = false
}

/// A marked point on a graph (root, vertex, intersection ...).
struct SolvePoint: Equatable, Sendable {
    var x: Double
    var y: Double
    /// '' = unlabelled dot.
    var label: String = ""
    var color: SolveColor = .ink
}

/// A named constant of a graph's expressions, set with a slider. step 0 = continuous.
struct SolveParam: Equatable, Sendable {
    var name: String
    var value: Double
    var min: Double
    var max: Double
    var step: Double
}

struct SolveGraph: Equatable, Sendable {
    var title: String = ""
    /// xMin < xMax required; yMin >= yMax means "fit y to the curves".
    var xMin: Double
    var xMax: Double
    var yMin: Double
    var yMax: Double
    var xLabel: String = ""
    var yLabel: String = ""
    var curves: [SolveCurve] = []
    var points: [SolvePoint] = []
    /// z range of a 3D graph; zMin >= zMax (or nil) means "fit z to the surfaces".
    var zMin: Double?
    var zMax: Double?
    /// Slider constants; nil = none.
    var params: [SolveParam]?
}

/// What Plot reads of a curve: a graph element's or a solution's.
protocol PlotCurve {
    var kind: GraphCurveKind { get }
    var expr: String { get }
    var expr2: String { get }
    var tMin: Double { get }
    var tMax: Double { get }
}

extension GraphCurve: PlotCurve {}
extension SolveCurve: PlotCurve {}

/// A marked point: Plot fits the window to these too.
protocol PlotPoint {
    var x: Double { get }
    var y: Double { get }
}

extension GraphPoint: PlotPoint {}
extension SolvePoint: PlotPoint {}

/// A view window in graph units with xMin < xMax and yMin < yMax, all finite.
struct PlotWindow: Equatable, Hashable, Sendable {
    var xMin: Double
    var xMax: Double
    var yMin: Double
    var yMax: Double
}
