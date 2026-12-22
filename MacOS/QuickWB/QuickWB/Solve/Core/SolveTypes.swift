import Foundation

// src/solve/types.ts: data shapes of the Solve tool, the single source of truth for what crosses the boundaries
// between the solve modules. (SolveColor, CurveKind, SolveCurve, SolvePoint, SolveParam and SolveGraph are in
// Graph/PlotTypes.swift.)
//
// The result is deliberately FLAT and fully required: it is also the schema the model must follow (SolveSchema).
// "Not applicable" is '' / [] / 0, never nil.

/// One primitive of a diagram. Coordinates are in the diagram's own units: x grows right, y grows DOWN, inside
/// [0, width] x [0, height].
///  - rect / ellipse / diamond: box with opposite corners (x1, y1) and (x2, y2); `text` is a label inside.
///  - line / arrow / double_arrow: from (x1, y1) to (x2, y2); `text` is a label placed beside the middle.
///  - text: a label centred on (x1, y1); (x2, y2) ignored.
///  - dot: a small filled dot at (x1, y1) with `text` as a label next to it; (x2, y2) ignored.
enum DiagramItemKind: String, Sendable, CaseIterable {
    case rect, ellipse, diamond, line, arrow
    case doubleArrow = "double_arrow"
    case text, dot
}

struct DiagramItem: Equatable, Sendable {
    var kind: DiagramItemKind
    var x1: Double
    var y1: Double
    var x2: Double
    var y2: Double
    var text: String = ""
    var color: SolveColor = .ink
    var dashed: Bool = false
    /// rect / ellipse / diamond only: fill with a light tint of `color`.
    var filled: Bool = false
}

struct SolveDiagram: Equatable, Sendable {
    /// '' = no title.
    var title: String = ""
    /// Size of the diagram's coordinate space (> 0); only the aspect ratio matters.
    var width: Double
    var height: Double
    var items: [DiagramItem]
}

/// One numbered step of the worked solution. Layout numbers the steps itself, so the title carries no "Step 1:".
struct SolveStep: Equatable, Sendable {
    /// Short heading, e.g. "Isolate x"; '' = none.
    var title: String = ""
    /// Explanation for the reader, inline maths as $…$; may hold line breaks. '' = none.
    var text: String = ""
    /// Display maths of the step as LaTeX WITHOUT dollar signs. '' = none.
    var math: String = ""
}

/// Which side of the content an annotation should go, where the picture has empty space.
enum AnnotationSide: String, Sendable, CaseIterable { case right, below, left, above }

/// 'note': a short text on a card beside its content. 'result': the value the question was left open for
/// ("3 + 4 ="), written straight after its equal sign. 'correct' / 'incorrect': the verdict on one graded item,
/// drawn as a green check mark or a red cross beside it.
enum AnnotationKind: String, Sendable, CaseIterable { case note, result, correct, incorrect }

/// A short text written onto the board next to the content it belongs to. The box is in PIXELS OF THE CAPTURED
/// IMAGE as sent (origin top-left, y down): the client converts what the model gave (SolveVision) before
/// anything else sees it.
struct SolveAnnotation: Equatable, Sendable {
    /// `side` and `color` are only used by a 'note'.
    var kind: AnnotationKind = .note
    /// Inline maths as $…$. A 'result' is the value alone; a 'correct' has none; an 'incorrect' has the correction, or ''.
    var text: String
    var color: SolveColor = .ink
    /// Box around the content the text belongs to; left <= right, top <= bottom.
    var left: Double
    var top: Double
    var right: Double
    var bottom: Double
    /// Preferred side for the text.
    var side: AnnotationSide = .right
}

/// Board tools a drawing primitive can become (each makes the element that tool makes).
enum DrawingKind: String, Sendable, CaseIterable { case pen, highlighter, rect, ellipse, line, arrow, text, note }

/// Where the coordinates of a drawing are: 'picture' = pixels of the captured image as sent, to mark up the
/// question; 'figure' = a sketch box SolveTypes.figureBox (x right, y down), shown in the answer column.
enum DrawingFrame: String, Sendable, CaseIterable { case picture, figure }

enum DrawingSize: String, Sendable, CaseIterable { case small, medium, large }

/// One drawing primitive. `points` is flat [x0, y0, x1, y1, ...] in the frame's coordinates: the stroke's points
/// (pen / highlighter, at least 2), two opposite corners (rect / ellipse), start and end (line / arrow), the
/// top-left corner (text / note). After sanitizing every point is finite and inside its frame.
struct SolveDrawing: Equatable, Sendable {
    var kind: DrawingKind
    var frame: DrawingFrame = .picture
    var points: [Double]
    /// text / note only; '' otherwise.
    var text: String = ""
    var color: SolveColor = .ink
    /// Stroke width or font size.
    var size: DrawingSize = .medium
}

/// A TikZ / pgfplots figure, compiled by the server (POST /api/latex) into a PDF that is shown as an image.
struct SolveFigure: Equatable, Sendable {
    /// '' = no title.
    var title: String = ""
    /// A standalone body (wrapped by the server) or a whole document starting with \documentclass.
    var tikz: String
}

/// What the model returns for one highlighted region (after sanitizing).
struct SolveResult: Equatable, Sendable {
    /// One line: the question as the model read it.
    var problem: String = ""
    /// Worked solution in order. [] = none ("show work" off).
    var steps: [SolveStep] = []
    /// The final answer, short; '' when there is no single answer.
    var answer: String = ""
    /// Texts written on the board beside the content they belong to (only when annotating is on).
    var annotations: [SolveAnnotation] = []
    /// Marks on the picture and sketches in the answer column.
    var drawings: [SolveDrawing] = []
    var graphs: [SolveGraph] = []
    var diagrams: [SolveDiagram] = []
    /// LaTeX figures (only when the figures feature is on).
    var figures: [SolveFigure] = []
    /// Changes to what is already on the board (only when writing on the board is on, and only when asked for).
    var edits: [SolveEdit] = []
}

/// What an edit does to elements that are already on the board.
enum SolveEditAction: String, Sendable, CaseIterable { case delete, update }

/// One change to what is on the board. Its target is one listed element (by its handle, "e3": SolveEditable.ref)
/// or, with `element` '', everything whose middle lies in the box (how handwriting is reached). Positions are
/// pixels of the picture, as for annotations.
struct SolveEdit: Equatable, Sendable {
    var action: SolveEditAction
    var element: String = ""
    var left: Double = 0
    var top: Double = 0
    var right: Double = 0
    var bottom: Double = 0
    /// update: the new text ('' keeps it).
    var text: String = ""
    /// update: the new colour; nil = "keep", which leaves it as it is.
    var color: SolveColor?
    /// update: moved right / down by this many pixels of the picture (negative: left / up).
    var dx: Double = 0
    var dy: Double = 0
}

/// An element of the question the model may name in an edit: what it is, where it is on the picture (pixels of
/// the image as sent), and its text.
struct SolveEditable: Equatable, Sendable {
    /// "e1", "e2", … in reading order.
    var ref: String
    /// In words: "text", "sticky note", "rectangle", "arrow", "image", …
    var kind: String
    var left: Double
    var top: Double
    var right: Double
    var bottom: Double
    /// Its text or label as entered; '' for none.
    var text: String
}

/// Hard caps applied by SolveSchema (the model is told about them in the prompt). Lengths are UTF-16 units.
enum SolveLimits {
    static let graphs = 4
    static let curvesPerGraph = 8
    static let pointsPerGraph = 24
    static let paramsPerGraph = 8
    static let diagrams = 3
    static let itemsPerDiagram = 80
    static let problemChars = 600
    static let answerChars = 1000
    static let steps = 24
    static let stepTitleChars = 120
    static let stepTextChars = 2000
    static let stepMathChars = 1500
    static let annotations = 24
    static let annotationChars = 400
    static let edits = 40
    static let editTextChars = 2000
    /// Elements listed for editing in one request (SolveSession).
    static let editables = 60
    static let editableTextChars = 300
    static let drawings = 60
    static let pointsPerDrawing = 256
    static let drawingTextChars = 300
    static let figures = 3
    static let figureTitleChars = 120
    /// The server allows 64 KiB of UTF-8 (LATEX_MAX_SOURCE_BYTES).
    static let figureSourceChars = 20000
    static let labelChars = 120
    static let exprChars = 300
}

// MARK: - Request

/// The highlighted region as sent to the model.
struct SolveCapture: Equatable, Sendable {
    /// PNG of the region, base64 without the data: prefix; '' = no area, the question stands alone. Always
    /// rendered on a light background.
    var imageBase64: String
    var mediaType: String = "image/png"
    var width: Double
    var height: Double
    /// Exact text of the typed elements that touch the region, in reading order, one entry per element.
    var typedText: [String] = []
    /// What the user asked about the area.
    var question: String?
    /// The world rectangle the image covers exactly: pixel (u, v) is world (worldRect.x + u * worldRect.w / width,
    /// worldRect.y + v * worldRect.h / height). nil without a picture.
    var worldRect: Rect?
    /// The elements in the area that the model may change or delete by name (SolveEdits.editablesOf).
    var editable: [SolveEditable]?
}

struct SolveModel: Equatable, Sendable, Identifiable {
    let id: String
    let label: String
    let hint: String
}

/// How hard the model works on an answer (the API's output_config.effort).
enum SolveEffort: String, Sendable, CaseIterable {
    case low, medium, high, xhigh, max

    var label: String {
        switch self {
        case .low: return "Low — quickest"
        case .medium: return "Medium"
        case .high: return "High — default"
        case .xhigh: return "Extra high — slower"
        case .max: return "Maximum — slowest, most thorough"
        }
    }
}

/// The choices that shape an answer.
struct SolveOptions: Equatable, Sendable {
    var effort: SolveEffort = SolveTypes.defaultSolveEffort
    /// Off: the answer and visuals only.
    var showWork = true
    /// Include graphs and diagrams.
    var visuals = true
    /// Sent with every solve; '' = none.
    var instructions = ""
    /// Stream a summary of the model's thinking into the side panel.
    var showThinking = true
    /// Let Solve write and draw on the highlighted area itself (AccountSettings.annotate).
    var annotate = true
}

/// AccountSettings.keySource as Solve reads it: 'own' or 'org:<orgId>'.
enum KeySourceSetting: Hashable, Sendable, RawRepresentable {
    case own
    case org(String)

    init?(rawValue: String) {
        if rawValue == "own" {
            self = .own
        } else if rawValue.hasPrefix("org:") {
            self = .org(String(rawValue.dropFirst(4)))
        } else {
            return nil
        }
    }

    var rawValue: String {
        switch self {
        case .own: return "own"
        case .org(let id): return "org:\(id)"
        }
    }
}

/// Stored in the account, never in the board file. The options are optional: nil means the default, so what was
/// stored before they existed still reads.
struct SolveSettings: Equatable, Sendable {
    /// Anthropic API key; '' = not set.
    var apiKey: String = ""
    /// One of SolveTypes.solveModels.
    var model: String = SolveTypes.defaultSolveModel
    var effort: SolveEffort?
    var showWork: Bool?
    var visuals: Bool?
    var instructions: String?
    var showThinking: Bool?
    var annotate: Bool?
    /// Whose key AI requests use: nil or .own = `apiKey`; .org = that organization's shared keys, through the server.
    var keySource: KeySourceSetting?
}

/// What one request offers the model beyond steps, answer, graphs and diagrams (SolveSession decides it).
struct SolveOffer: Equatable, Sendable {
    /// Annotations, drawings and edits on the picture.
    var annotate: Bool
    /// LaTeX figures.
    var figures: Bool
    static let none = SolveOffer(annotate: false, figures: false)
}

/// Coarse progress reported by the client while a request streams.
enum SolveStage: String, Sendable { case sending, thinking, writing }

enum SolveErrorKind: String, Sendable, CaseIterable {
    /// Missing / rejected API key (401, 403).
    case auth
    /// 429.
    case rateLimit = "rate_limit"
    /// 5xx / 529.
    case overloaded
    /// No connection, timeout.
    case network
    /// The model declined (stop_reason 'refusal').
    case refusal
    /// Cut off at max_tokens.
    case truncated
    /// The response was not usable JSON for the schema, or contained nothing to show.
    case invalid
    /// Cancelled by the user.
    case aborted
    /// An organization's shared keys have no budget left for now (402 from the server's AI proxy).
    case budget
    /// Any other API error (400, 404, 413 ...).
    case api
}

/// The only error type the solve client and capture throw. `message` is user-presentable.
struct SolveError: Error, LocalizedError {
    let kind: SolveErrorKind
    let message: String
    let cause: (any Error)?

    init(_ kind: SolveErrorKind, _ message: String, cause: (any Error)? = nil) {
        self.kind = kind
        self.message = message
        self.cause = cause
    }

    var errorDescription: String? { message }
}

/// The constants and functions of types.ts.
enum SolveTypes {
    /// The coordinate space of the 'figure' frame.
    static let figureBox = (width: 400.0, height: 300.0)

    /// Models offered in the solve settings (first = default). Ids are exact Claude API model ids.
    static let solveModels: [SolveModel] = [
        SolveModel(id: "claude-opus-5-5", label: "Claude Opus 5.5", hint: "Recommended"),
        SolveModel(id: "claude-fable-5-2", label: "Claude Fable 5.2", hint: "Most capable, slower"),
        SolveModel(id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", hint: "Faster"),
        SolveModel(id: "claude-haiku-5-5", label: "Claude Haiku 5.5", hint: "Fastest"),
    ]
    static let defaultSolveModel = "claude-opus-5-5"
    /// SOLVE_EFFORTS: in this order, with `label`.
    static let solveEfforts = SolveEffort.allCases
    static let defaultSolveEffort = SolveEffort.high
    static let defaultSolveOptions = SolveOptions()

    /// Longest custom instructions that are stored and sent.
    static let instructionsMaxChars = 4000
    /// Longest question typed in the solve bar.
    static let questionMaxChars = 2000

    /// The options of `settings` with the defaults filled in.
    static func solveOptions(_ settings: SolveSettings) -> SolveOptions {
        let d = defaultSolveOptions
        return SolveOptions(
            effort: settings.effort ?? d.effort, showWork: settings.showWork ?? d.showWork, visuals: settings.visuals ?? d.visuals,
            instructions: settings.instructions ?? d.instructions, showThinking: settings.showThinking ?? d.showThinking,
            annotate: settings.annotate ?? d.annotate)
    }
}
