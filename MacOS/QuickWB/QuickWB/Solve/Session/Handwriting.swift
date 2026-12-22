import CoreGraphics
import Foundation

/// The strokes as a picture.
struct HandwritingCapture: Equatable, Sendable {
    var imageBase64: String
    var width: Double
    var height: Double
}

struct HandwritingResult: Equatable, Sendable {
    /// Math-mode LaTeX, no delimiters, one line of source; '' = nothing readable.
    var latex: String
    var confident: Bool
}

struct HandwritingRequest {
    var capture: HandwritingCapture
    var settings: SolveSettings
    var signal: SolveAbort?
    /// The board it is for (sent to the pooled-key proxy), or nil.
    var boardId: String?
}

/// src/solve/handwriting.ts, "Turn handwriting into LaTeX": the selected pen strokes are drawn on their own (nothing else
/// from the board) to a picture, Claude transcribes them, and the strokes are replaced by one math text element of the same
/// height, at the same place, in their colour: one undo step, which brings the strokes back. HandwritingSession runs it.
enum Handwriting {
    static let handwritingLabel = "Turn handwriting into LaTeX"

    enum Msg {
        static let signIn = "Turning handwriting into LaTeX needs an account: sign in to use it."
        static let off = "Turning handwriting into LaTeX is turned off for this board."
        static let noKey = "Add your Claude API key in the Solve settings of your account to turn handwriting into LaTeX."
        static let noStrokes = "Select some handwriting first."
        static let busy = "Still reading the previous handwriting."
        static let cancelled = "Cancelled. The handwriting was left as it is."
        static let unreadable = "Could not read that handwriting, so it was left as it is."
        static let boardChanged = "The board changed, so the handwriting was left as it is."
        static let strokesChanged = "The handwriting was changed meanwhile, so it was left as it is."
        static let selectionChanged = "The selection changed meanwhile, so the handwriting was left as it is."
        static let done = "Turned into LaTeX."
        static let unsure = "Turned into LaTeX, but some of it was hard to read. Check the result."
        static let failed = "Something went wrong while reading the handwriting."
        static let reading = "Reading the handwriting…"
        static let waiting = "Ready. Finish what you are doing…"
    }

    // MARK: Selection and availability

    /// A pen stroke: a freehand path that is not a highlighter mark (and not locked).
    static func isPenStroke(_ el: WBElement) -> Bool { el.type == .path && !el.isHighlighter && !el.locked }

    /// The pen strokes among the selected elements, in z-order.
    @MainActor static func selectedStrokes(_ store: Store) -> [WBElement] { store.selectedElements().filter(isPenStroke) }

    /// Why the action cannot run, or nil when it can. `offReason` replaces the board wording when the tool is off for another
    /// reason (an organization's shared keys: BoardAi).
    @MainActor static func unavailableReason(_ signedIn: Bool, _ disabledTools: [AiTool], _ settings: SolveSettings, _ offReason: String? = nil) -> String? {
        if !signedIn { return Msg.signIn }
        if disabledTools.contains(.handwriting) { return offReason ?? Msg.off }
        return KeySources.keySourceOf(settings) != nil ? nil : KeySources.keySourceProblem(settings) ?? Msg.noKey
    }

    // MARK: Capture

    /// The picture's longer side never exceeds this (what Claude's vision reads comfortably), px.
    static let handwritingMaxSidePx = 1568.0
    /// Small writing is magnified until the picture's longer side is at least this...
    static let handwritingMinLongPx = 800.0
    /// ...or its shorter side at least this (a single line of small writing), px.
    static let handwritingMinShortPx = 240.0
    /// Thin strokes are drawn at least this wide in the picture, px.
    static let handwritingMinStrokePx = 2.5

    /// The world rect the picture covers (the ink plus a margin: 6% of its longer side, at least a quarter of its shorter one,
    /// so a single line has room above and below), its pixel size and the scale (px per world unit).
    static func strokeCaptureGeometry(_ ink: Rect) -> SolveCapturing.Raster {
        let inkLong = max(ink.w, ink.h)
        let inkShort = min(ink.w, ink.h)
        let pad = max(inkLong * 0.06, inkShort * 0.25, inkLong * 0.02)
        let rect = Rect(x: ink.x - pad, y: ink.y - pad, w: ink.w + 2 * pad, h: ink.h + 2 * pad)
        let long = max(rect.w, rect.h)
        let short = min(rect.w, rect.h)
        guard long > 0, long.isFinite, short.isFinite else { return SolveCapturing.Raster(rect: rect, width: 1, height: 1, scale: 1) }
        let wanted = max(handwritingMinLongPx / long, short > 0 ? handwritingMinShortPx / short : 0)
        let scale = min(handwritingMaxSidePx / long, wanted)
        func px(_ world: Double) -> Double { min(handwritingMaxSidePx, max(1, Geometry.jsRound(world * scale))) }
        return SolveCapturing.Raster(rect: rect, width: px(rect.w), height: px(rect.h), scale: scale)
    }

    /// The strokes as they are drawn for the picture: ink colour, opaque, never thinner than handwritingMinStrokePx (nowhere
    /// along a stroke of varying width).
    static func captureCopies(_ strokes: [WBElement], _ scale: Double) -> [WBElement] {
        let minWidth = handwritingMinStrokePx / scale
        return strokes.map { el in
            let own = el.style.strokeWidth
            let strokeWidth = max(own, minWidth)
            // (Dashed strokes do not show theirs on the board either.)
            let widths = StrokeWidths.drawn(el)?.map { max($0 * own, minWidth) / strokeWidth }
            return el.with { d in
                d.style.stroke = "ink"
                d.style.opacity = 1
                d.style.dash = .solid
                d.style.strokeWidth = strokeWidth
                if case .path(let points, let highlighter, _) = d.content { d.content = .path(points: points, highlighter: highlighter, widths: widths) }
            }
        }
    }

    /// Render only `strokes`, dark ink on white (best contrast whatever colour they are on the board), to a PNG. Throws
    /// SolveError(.invalid).
    @MainActor static func captureStrokes(_ app: BoardApp, _ strokes: [WBElement]) async throws -> HandwritingCapture {
        do {
            guard let ink = Elements.contentBounds(strokes), SolveText.isFinite(ink) else { throw SolveCapturing.Failure(message: "no strokes") }
            return try await Task.detached(priority: .userInitiated) {
                let g = strokeCaptureGeometry(ink)
                let png = try SolveCapturing.png(g.width, g.height) { ctx in
                    Renderer.renderScene(
                        ctx, captureCopies(strokes, g.scale), Camera(x: g.rect.x, y: g.rect.y, z: g.scale), Viewport(w: g.width, h: g.height),
                        RenderOptions(theme: .light))
                }
                return HandwritingCapture(imageBase64: png.base64EncodedString(), width: g.width, height: g.height)
            }.value
        } catch {
            throw SolveCapturing.failure("Could not draw the handwriting for reading.", error)
        }
    }

    // MARK: Request

    /// max_tokens covers the (adaptive) thinking and the answer; a transcription is short.
    static let handwritingMaxTokens = 16000
    /// Longest LaTeX taken from the model (UTF-16 units).
    static let handwritingMaxLatex = 4000

    static let handwritingSystemPrompt = [
        "You transcribe handwriting from QuickWB, a whiteboard app, into LaTeX. The picture shows only the pen strokes the user selected, in dark ink on white. Your LaTeX replaces those strokes on the board.",
        "Write down exactly what is written: do not solve, simplify, correct, complete or explain it.",
        #"Use math-mode LaTeX that MathJax renders, without $ or $$ around it and without a preamble, packages or macros. One line of writing is a single expression. Several lines (worked steps, a system of equations) become \begin{aligned} ... \end{aligned} with one line per written line, \\ between lines, and & before the sign the lines share (usually =). Words stay words: write them inside \text{...}."#,
        "Set confident to false when the writing is too unclear to read with reasonable certainty. Leave latex empty when nothing in the picture can be read as writing (a drawing, a scribble). No commentary anywhere.",
    ].joined(separator: "\n\n")

    static let handwritingUserText = "Transcribe this handwriting into LaTeX."

    /// Flat, every field required (what structured outputs accept).
    static let handwritingSchema: OrderedJSON = [
        "type": "object",
        "description": "The handwriting in the picture, transcribed.",
        "additionalProperties": false,
        "properties": [
            "latex": [
                "type": "string",
                "description": "Math-mode LaTeX of the handwriting, without $ delimiters; aligned lines for several lines; '' when nothing is readable.",
            ],
            "confident": ["type": "boolean", "description": "True when the whole transcription is a reliable reading of the handwriting."],
        ],
        "required": ["latex", "confident"],
    ]

    /// The same call as Solve: streamed, structured output, no tools. Reading is quick work: the lowest effort every offered model takes.
    static func buildHandwritingParams(_ capture: HandwritingCapture, _ settings: SolveSettings) -> SolveParams {
        let fallback = SolveClient.hasFallback(settings.model)
        return SolveParams(
            model: settings.model, maxTokens: handwritingMaxTokens, betas: fallback ? Contract.aiBetas : [], fallbacks: fallback,
            system: handwritingSystemPrompt, thinking: .omitted, effort: .low, format: handwritingSchema,
            content: [.image(data: capture.imageBase64), .text(handwritingUserText)])
    }

    // MARK: Reply

    private static let reTab = SolveText.regex(#"\t(?=[A-Za-z])"#)
    private static let reReturn = SolveText.regex(#"\r(?!\n)(?=[A-Za-z])"#)
    private static let reSeparator = SolveText.regex(#"[\u2028\u2029]"#)
    private static let reControl = SolveText.regex(#"[\u0000-\u0009\u000B-\u001F\u007F-\u009F]"#)
    private static let reFenceStart = SolveText.regex("^```[A-Za-z]*[\(SolveText.space)]*")
    private static let reFenceEnd = SolveText.regex("[\(SolveText.space)]*```\\z")
    private static let reDelimited = SolveText.regex(#"^(?:\$\$([\s\S]*)\$\$|\$([\s\S]*)\$|\\\[([\s\S]*)\\\]|\\\(([\s\S]*)\\\))\z"#)
    private static let reAmpersand = SolveText.regex(#"(?<!\\)&"#)
    private static let reRowEnd = SolveText.regex("[\(SolveText.space)]*\\\\\\\\\\z")
    private static let reDollar = SolveText.regex(#"(?<!\\)\$"#)
    private static let reSpaces = SolveText.regex(" {2,}")
    private static let reWords = SolveText.regex(#"^\\text\{([^{}\\$]*)\}\z"#)
    /// Environments that arrange several lines themselves.
    private static let multilineEnv = SolveText.regex(#"\\begin\{(?:aligned|alignedat|gathered|split|array|[pbvBV]?matrix|cases)\}"#)

    /// The first group that took part in a match of the whole of `s`.
    private static func group(_ re: NSRegularExpression, _ s: String) -> String? {
        let ns = s as NSString
        guard let m = re.firstMatch(in: s, range: NSRange(location: 0, length: ns.length)) else { return nil }
        return (1..<m.numberOfRanges).lazy.map(m.range(at:)).first { $0.location != NSNotFound }.map(ns.substring(with:))
    }

    /// The model's LaTeX as it is stored: JSON-eaten escapes repaired, control characters gone, line breaks folded (LaTeX does
    /// not need them, and the text element would read them as new lines), delimiters and code fences the model added anyway
    /// taken off, a lone $ escaped (it would end the formula).
    static func cleanLatex(_ value: String) -> String {
        // The field is all maths: a tab or lone carriage return before letters is a command the JSON ate (\text, \times, \rho),
        // as restoreLatexEscapes does inside formulas.
        var s = SolveText.replace(reTab, value, #"\\t"#)
        s = SolveLatex.restoreLatexEscapes(SolveText.replace(reReturn, s, #"\\r"#))
        s = SolveText.replace(reSeparator, SolveText.unifyBreaks(s), "\n")
        s = SolveText.trim(SolveText.replace(reControl, s, " "))
        s = SolveText.trim(SolveText.replace(reFenceEnd, SolveText.replace(reFenceStart, s, ""), ""))
        while let inner = group(reDelimited, s) { s = SolveText.trim(inner) }
        let rows = s.utf8.split(separator: 0x0A).map { SolveText.trim(String(decoding: $0, as: UTF8.self)) }.filter { !$0.isEmpty }
        // Lines written as plain line breaks instead of an environment: set them as one.
        if rows.count > 1, !SolveText.matches(multilineEnv, s) {
            let env = rows.contains { SolveText.matches(reAmpersand, $0) } ? "aligned" : "gathered"
            s = "\\begin{\(env)}\(rows.map { SolveText.replace(reRowEnd, $0, "") }.joined(separator: #" \\ "#))\\end{\(env)}"
        } else {
            s = rows.joined(separator: " ")
        }
        return SolveText.replace(reSpaces, SolveText.replace(reDollar, s, #"\\\$"#), " ")
    }

    private static func resultFromText(_ text: String) -> HandwritingResult? {
        guard let record = (try? JSONValue(parsing: text))?.objectValue, let latex = record["latex"]?.stringValue else { return nil }
        return HandwritingResult(latex: cleanLatex(latex), confident: record["confident"] == .bool(true))
    }

    /// A finished API message -> the transcription. Throws SolveError (refusal / truncated / invalid).
    static func parseHandwritingMessage(_ message: SolveMessage) throws -> HandwritingResult {
        if message.stopReason == "refusal" { throw SolveError(.refusal, "The model declined to read this handwriting.") }
        if message.stopReason == "max_tokens" { throw SolveError(.truncated, "The transcription got cut off. Try selecting less handwriting.") }
        guard let result = SolveClient.answerTexts(message).lazy.compactMap(resultFromText).first else {
            throw SolveError(.invalid, "The model did not return a usable transcription. Try again.")
        }
        if result.latex.utf16.count > handwritingMaxLatex { throw SolveError(.truncated, "That was too much handwriting at once. Select less of it.") }
        return result
    }

    /// Run one transcription request. Throws only SolveError.
    @MainActor static func requestHandwriting(_ req: HandwritingRequest, _ createClient: SolveClientFactory? = nil) async throws -> HandwritingResult {
        if req.signal?.aborted ?? false { throw SolveError(.aborted, Msg.cancelled) }
        guard let source = KeySources.keySourceOf(req.settings) else {
            throw SolveError(.auth, KeySources.keySourceProblem(req.settings) ?? Msg.noKey)
        }
        do {
            let send = (createClient ?? SolveClient.defaultFactory)(AiRoute(source: source, tool: .handwriting, boardId: req.boardId))
            let message = try await send(buildHandwritingParams(req.capture, req.settings), req.signal) { _ in }
            if req.signal?.aborted ?? false { throw SolveError(.aborted, Msg.cancelled) }
            return try parseHandwritingMessage(message)
        } catch {
            let failure = SolveClient.toSolveError(error, req.signal, pooled: source.isOrg)
            // toSolveError's catch-all speaks of solving.
            throw failure.kind == .api && failure.message == SolveClient.Msg.failed ? SolveError(.api, Msg.failed, cause: error) : failure
        }
    }

    // MARK: The element

    /// The text's font size stays within these screen points (at the zoom it is made at).
    static let latexMinFontPx = 10.0
    static let latexMaxFontPx = 240.0

    /// What the element holds: a formula, or plain words when the model wrote nothing but one \text{...}.
    static func latexToText(_ latex: String) -> String {
        if let words = group(reWords, SolveText.trim(latex)).map(SolveText.trim), !words.isEmpty { return words }
        return EquationText.texToText(latex)
    }

    /// The colour with the most ink (stroke length) among the strokes, and its opacity.
    static func dominantInk(_ strokes: [WBElement]) -> (stroke: Color, opacity: Double) {
        var inks: [(stroke: Color, opacity: Double, weight: Double)] = []
        for el in strokes {
            let p = el.points ?? []
            var length = 0.0
            for i in stride(from: 2, to: p.count - 1, by: 2) { length += hypot(p[i] - p[i - 2], p[i + 1] - p[i - 1]) }
            var weight = (length.isFinite ? length : 0) + max(0, el.style.strokeWidth)
            if weight.isNaN || weight == 0 { weight = 1 }
            if let i = inks.firstIndex(where: { $0.stroke == el.style.stroke }) { inks[i].weight += weight } else {
                inks.append((el.style.stroke, el.style.opacity, weight))
            }
        }
        var best: (stroke: Color, opacity: Double) = ("ink", 1)
        var most = -1.0
        for ink in inks where ink.weight > most {
            most = ink.weight
            best = (ink.stroke, ink.opacity)
        }
        return best
    }

    /// The world font size at which `text` lays out as tall as `inkHeight`, kept within latexMinFontPx...latexMaxFontPx screen
    /// points at `zoom`. Layout height is proportional to the font size, so one measurement settles it.
    static func fontSizeForHeight(_ text: String, _ style: Style, _ inkHeight: Double, _ zoom: Double, _ fallback: Double) -> Double {
        let z = zoom.isFinite && zoom > 0 ? zoom : 1
        let lowest = latexMinFontPx / z
        let highest = latexMaxFontPx / z
        let probe = inkHeight.isFinite && inkHeight > 0 ? inkHeight : fallback
        var style = style
        style.fontSize = probe
        let measured = TextMetrics.layoutText(text, style, nil).height
        let size = measured > 0 && measured.isFinite && inkHeight > 0 ? probe * inkHeight / measured : fallback
        if !size.isFinite || size <= 0 { return min(highest, max(lowest, fallback)) }
        return min(highest, max(lowest, size))
    }

    /// The text element that replaces `strokes`: their colour, the user's font, as tall as the ink (within bounds), left edge on
    /// the ink's left edge and centred on it vertically.
    static func buildLatexElement(_ text: String, _ strokes: [WBElement], _ prefs: Style, _ zoom: Double) -> WBElement {
        let ink = Elements.contentBounds(strokes) ?? Rect(x: 0, y: 0, w: 0, h: 0)
        var style = Elements.styleForTool(prefs, zoom, .text)
        (style.stroke, style.opacity) = dominantInk(strokes)
        style.fontSize = fontSizeForHeight(text, style, ink.h, zoom, style.fontSize)
        style.textAlign = .left
        let el = Elements.createText(Point(ink.x, ink.y), text, style)
        return el.with { $0.y = ink.y + (ink.h - $0.h) / 2 }
    }

    enum ReplaceOutcome: Sendable { case replaced, strokesChanged, selectionChanged }

    /// Replace `strokes` with `element` as ONE undo step, unless a stroke was edited or removed (`strokes` are the objects as
    /// they were read: an edit makes a new object) or the selection is no longer `selection`. The element takes the topmost
    /// stroke's place in the z-order and is selected when the select tool is active (before the commit, so the step records it).
    @MainActor static func replaceStrokes(_ store: Store, _ strokes: [WBElement], _ selection: Set<String>, _ element: WBElement) -> ReplaceOutcome {
        if strokes.isEmpty || strokes.contains(where: { store.getElement($0.id) !== $0 }) { return .strokesChanged }
        if store.selection != selection { return .selectionChanged }
        let drop = Set(strokes.map(\.id))
        var next: [WBElement] = []
        var at = 0
        for el in store.elements { if drop.contains(el.id) { at = next.count } else { next.append(el) } }
        next.insert(element, at: at)
        store.setElements(next)
        if store.mode == .board, store.tool == .select { store.setSelection(selection.subtracting(drop).union([element.id])) }
        store.commit()
        return .replaced
    }
}
