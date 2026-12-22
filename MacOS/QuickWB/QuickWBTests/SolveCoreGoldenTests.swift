import Foundation
import XCTest
@testable import QuickWB

/// The solve core against the web app's: Tools/golden/solve.gen.mjs.
final class SolveCoreGoldenTests: XCTestCase {
    private typealias G = SolveCoreGolden

    override func setUp() {
        TextMetrics.setMeasurer(TestSupport.fixedMeasurer)
        XCTAssertTrue(MathEngine.loadMathNow())
    }
    override func tearDown() { TextMetrics.setMeasurer(nil) }

    func testTexts() throws {
        try G("solve-text").replay(atLeast: 2000) { name, a in
            let s = G.text(a.first)
            switch name {
            case "parseModelJson": return (SolveJSON.parseModelJson(s) ?? "no JSON", 0)
            case "repairJsonStrings": return (.string(SolveJSON.repairJsonStrings(s)), 0)
            case "restoreLatexEscapes": return (.string(SolveLatex.restoreLatexEscapes(s)), 0)
            case "inlineMath": return (.string(SolveLatex.inlineMath(s)), 0)
            case "spaceBeforeMath": return (.string(SolveLatex.spaceBeforeMath(s)), 0)
            case "restoreMathEscapes": return (.string(SolveLatex.restoreMathEscapes(s)), 0)
            case "displayMath": return (.string(SolveLatex.displayMath(s)), 0)
            case "mathSafeCut": return (JSONValue(SolveLatex.mathSafeCut(s, a[1].intValue!)), 0)
            case "plainThinking": return (.string(ThinkingBoard.plainThinking(s)), 0)
            case "stripMarkdown": return (.string(ThinkingBoard.stripMarkdown(s)), 0)
            case "buildSolveSchema":
                return (.string(SolveSchema.buildSolveSchema(G.offer(a[0]), a.count < 2 || a[1] == true).text), 0)
            case "replyFormatPrompt":
                return (.string(SolvePrompt.replyFormatPrompt(SolveSchema.buildSolveSchema(G.offer(a[0]), a[1] == true))), 0)
            case "buildSystemPrompt":
                let options = a.isEmpty || a[0] == .null ? SolveTypes.defaultSolveOptions : G.options(a[0])
                return (.string(a.count < 2 ? SolvePrompt.buildSystemPrompt(options) : SolvePrompt.buildSystemPrompt(options, G.offer(a[1]))), 0)
            case "buildUserContent":
                let note = a.count < 2 ? PictureNote() : PictureNote(annotate: G.bool(a[1]["annotate"]), model: G.text(a[1]["model"]))
                return (.array(SolvePrompt.buildUserContent(G.capture(a[0]), note).map(\.json)), 0)
            case "visionLimits":
                let l = SolveVision.visionLimits(s)
                return (["maxEdge": .number(l.maxEdge), "maxTokens": .number(l.maxTokens)], 0)
            case "resizedImageSize":
                return (G.json(SolveVision.resizedImageSize(G.num(a[0]), G.num(a[1]), .init(maxEdge: G.num(a[2]["maxEdge"]), maxTokens: G.num(a[2]["maxTokens"])))), 0)
            case "modelImageSize": return (G.json(SolveVision.modelImageSize(G.num(a[0]), G.num(a[1]), G.text(a[2]))), 0)
            case "toSentPixels": return (G.json(SolveVision.toSentPixels(G.point(a[0]), G.size(a[1]), G.size(a[2]))), 0)
            case "solvePicture":
                return (G.json(SolveVision.solvePicture(G.num(a[0]), G.num(a[1]), a[2].objectValue == nil ? nil : G.rect(a[2]))), 0)
            case "pictureToWorld": return (G.json(SolveVision.pictureToWorld(G.picture(a[0])!, G.num(a[1]), G.num(a[2]))), 0)
            case "constant": return Self.constant(s).map { ($0, 0) }
            default: return nil
            }
        }
    }

    private static func constant(_ name: String) -> JSONValue? {
        switch name {
        case "SOLVE_SYSTEM_PROMPT": return .string(SolvePrompt.solveSystemPrompt)
        case "ANNOTATE_PROMPT": return .string(SolvePrompt.annotatePrompt)
        case "EDIT_PROMPT": return .string(SolvePrompt.editPrompt)
        case "SKETCH_PROMPT": return .string(SolvePrompt.sketchPrompt)
        case "DRAWING_POINTS_PROMPT": return .string(SolvePrompt.drawingPointsPrompt)
        case "FIGURES_PROMPT": return .string(SolvePrompt.figuresPrompt)
        case "REPLY_SCHEMA_HEADING": return .string(SolvePrompt.replySchemaHeading)
        case "TYPED_TEXT_MAX_ENTRIES": return JSONValue(SolvePrompt.typedTextMaxEntries)
        case "TYPED_TEXT_MAX_CHARS": return JSONValue(SolvePrompt.typedTextMaxChars)
        case "FIGURE_BOX": return ["width": .number(SolveTypes.figureBox.width), "height": .number(SolveTypes.figureBox.height)]
        case "SOLVE_MODELS": return .array(SolveTypes.solveModels.map { ["id": .string($0.id), "label": .string($0.label), "hint": .string($0.hint)] })
        case "DEFAULT_SOLVE_MODEL": return .string(SolveTypes.defaultSolveModel)
        case "INSTRUCTIONS_MAX_CHARS": return JSONValue(SolveTypes.instructionsMaxChars)
        case "QUESTION_MAX_CHARS": return JSONValue(SolveTypes.questionMaxChars)
        case "SOLVE_EFFORTS": return .array(SolveTypes.solveEfforts.map { ["id": .string($0.rawValue), "label": .string($0.label)] })
        case "DEFAULT_SOLVE_OPTIONS":
            let o = SolveTypes.defaultSolveOptions
            return [
                "effort": .string(o.effort.rawValue), "showWork": .bool(o.showWork), "visuals": .bool(o.visuals), "instructions": .string(o.instructions),
                "showThinking": .bool(o.showThinking), "annotate": .bool(o.annotate),
            ]
        case "SOLVE_LIMITS":
            let l = SolveLimits.self
            return [
                "graphs": JSONValue(l.graphs), "curvesPerGraph": JSONValue(l.curvesPerGraph), "pointsPerGraph": JSONValue(l.pointsPerGraph),
                "paramsPerGraph": JSONValue(l.paramsPerGraph), "diagrams": JSONValue(l.diagrams), "itemsPerDiagram": JSONValue(l.itemsPerDiagram),
                "problemChars": JSONValue(l.problemChars), "answerChars": JSONValue(l.answerChars), "steps": JSONValue(l.steps),
                "stepTitleChars": JSONValue(l.stepTitleChars), "stepTextChars": JSONValue(l.stepTextChars), "stepMathChars": JSONValue(l.stepMathChars),
                "annotations": JSONValue(l.annotations), "annotationChars": JSONValue(l.annotationChars), "edits": JSONValue(l.edits),
                "editTextChars": JSONValue(l.editTextChars), "editables": JSONValue(l.editables), "editableTextChars": JSONValue(l.editableTextChars),
                "drawings": JSONValue(l.drawings), "pointsPerDrawing": JSONValue(l.pointsPerDrawing), "drawingTextChars": JSONValue(l.drawingTextChars),
                "figures": JSONValue(l.figures), "figureTitleChars": JSONValue(l.figureTitleChars), "figureSourceChars": JSONValue(l.figureSourceChars),
                "labelChars": JSONValue(l.labelChars), "exprChars": JSONValue(l.exprChars),
            ]
        default: return nil
        }
    }

    func testSanitizing() throws {
        try G("solve-sanitize").replay(atLeast: 300) { name, a in
            guard name == "sanitizeSolveResult" else { return nil }
            let result = SolveSchema.sanitizeSolveResult(a[0])
            return ([G.json(result), .bool(SolveSchema.isEmptyResult(result))], 0)
        }
    }

    private func replayLayouts(_ fixture: String, atLeast: Int) throws {
        try G(fixture).replay(atLeast: atLeast) { name, a in
            switch name {
            case "solveStrokeColor": return (.string(SolveLayout.solveStrokeColor(G.raw(a[0], .ink))), 0)
            case "solveFillColor": return (.string(SolveLayout.solveFillColor(G.raw(a[0], .ink))), 0)
            case "buildSolveBlock":
                return (G.json(SolveLayout.buildSolveBlock(G.result(a[0]), G.point(a[1]), G.num(a[2]), a.count > 3 ? G.figures(a[3]) : [])), Self.scale(a[2]))
            case "layoutSolveResult":
                let context = a.count > 4 ? G.context(a[4]) : SolveLayoutContext()
                return (G.json(SolveLayout.layoutSolveResult(G.result(a[0]), G.rect(a[1]), G.elements(a[2]), G.num(a[3]), context)), Self.scale(a[3]))
            case "layoutSolveResultInView":
                let context = a.count > 4 ? G.context(a[4]) : SolveLayoutContext()
                return (
                    G.json(SolveLayout.layoutSolveResultInView(G.result(a[0]), G.rect(a[1]), G.num(a[2]), a.count > 3 ? G.elements(a[3]) : [], context)),
                    Self.scale(a[2]))
            case "layoutNote":
                return (G.json(SolveLayout.layoutNote(G.text(a[0]), G.text(a[1]), G.rect(a[2]), G.elements(a[3]), G.num(a[4]))), Self.scale(a[4]))
            case "markUpPicture":
                let marks = SolveLayout.markUpPicture(G.result(a[0]), G.picture(a[1])!, G.num(a[2]), a.count > 3 ? G.elements(a[3]) : [])
                return (["elements": G.made(marks.elements), "unplaced": .array(marks.unplaced.map(G.json))], Self.scale(a[2]))
            case "chooseOrigin":
                return (G.json(SolveLayout.chooseOrigin(G.rect(a[0]), (G.num(a[1]["w"]), G.num(a[1]["h"])), G.elements(a[2]), G.num(a[3]))), Self.scale(a[3]))
            case "questionBounds": return (G.json(SolveLayout.questionBounds(G.rect(a[0]), G.elements(a[1]), a.count > 2 ? G.elements(a[2]) : [])), 0)
            case "annotationSource": return (G.json(SolveLayout.annotationSource(G.picture(a[0])!, G.annotation(a[1]))), 0)
            case "annotationFontPx": return (.number(SolveLayout.annotationFontPx(G.picture(a[0])!, G.num(a[1]))), 0)
            case "editablesOf": return (G.json(SolveEdits.editablesOf(G.elements(a[0]), G.picture(a[1]))), 1)
            case "applyEdits":
                let out = SolveEdits.applyEdits(G.list(a[0]).map(G.edit), G.elements(a[1]), G.picture(a[2]), G.targets(a[3]))
                return (["updated": .array(out.updated.map(\.json)), "removed": JSONValue(out.removed)], 0)
            case "afterEdits":
                let outcome = EditOutcome(updated: G.elements(a[1]["updated"]), removed: G.list(a[1]["removed"]).map { G.text($0) })
                return (JSONValue(SolveEdits.afterEdits(G.elements(a[0]), outcome).map(\.id)), 0)
            case "graphContentOf":
                let (content, rejected) = SolveGraphSpec.graphContentOf(G.graph(a[0]), SolveLayout.solveStrokeColor)
                return (["content": G.json(content), "rejected": .array(rejected.map(G.json))], 0)
            default: return nil
            }
        }
    }

    /// World units per screen point.
    private static func scale(_ zoom: JSONValue) -> Double {
        let z = G.num(zoom)
        return z.isFinite && z > 0 ? 1 / z : 1
    }

    func testLayoutsOfTheWebTests() throws { try replayLayouts("solve-layout", atLeast: 200) }
    func testLayoutsOnRandomBoards() throws { try replayLayouts("solve-random", atLeast: 150) }
    func testEditsAndPlacesOnRandomBoards() throws { try replayLayouts("solve-edits", atLeast: 300) }
}
