import Foundation

/// src/solve/schema.ts: the JSON schema the model's answer follows and the sanitizer that turns whatever came
/// back into a trusted SolveResult.
///
/// The schema is written into the system prompt (SolvePrompt.replyFormatPrompt), NOT passed as
/// `output_config.format`: it is over the size the API compiles. Nothing therefore guarantees the shape of the
/// reply: SolveJSON reads it leniently and sanitizeSolveResult ENFORCES every limit and type. The schema still
/// keeps to what structured outputs accept, see the header of schema.ts.
enum SolveSchema {
    static func str(_ description: String) -> OrderedJSON { ["type": "string", "description": .string(description)] }
    static func num(_ description: String) -> OrderedJSON { ["type": "number", "description": .string(description)] }
    static func bool(_ description: String) -> OrderedJSON { ["type": "boolean", "description": .string(description)] }

    /// An object whose properties are all required, in this order, and no others allowed.
    static func object(_ description: String, _ properties: KeyValuePairs<String, OrderedJSON>) -> OrderedJSON {
        object(description, properties.map { ($0.key, $0.value) })
    }

    static func object(_ description: String, _ properties: [(String, OrderedJSON)]) -> OrderedJSON {
        [
            "type": "object", "description": .string(description),
            "properties": .object(properties.map { OrderedJSON.Member(key: $0.0, value: $0.1) }),
            "required": .array(properties.map { .string($0.0) }), "additionalProperties": false,
        ]
    }

    static func array(_ description: String, _ items: OrderedJSON) -> OrderedJSON {
        ["type": "array", "description": .string(description), "items": items]
    }

    static func choice(_ values: [String], _ description: String) -> OrderedJSON {
        ["type": "string", "enum": .array(values.map(OrderedJSON.string)), "description": .string(description)]
    }

    private static func names<T: CaseIterable & RawRepresentable>(_: T.Type) -> [String] where T.RawValue == String { T.allCases.map(\.rawValue) }

    private static let color = choice(names(SolveColor.self), "Colour; 'ink' is the board's default pen colour.")

    private static let curve = object("One curve of a graph.", [
        "kind": choice(names(CurveKind.self),
            "How expr is read: 'function' y = expr(x); 'function_of_y' x = expr(y) (vertical lines, sideways parabolas); "
                + "'parametric' x = expr(t), y = expr2(t); 'polar' r = expr(t) with t the angle in radians; "
                + "'implicit' an equation in x and y such as \"x^2 + y^2 = 25\"; 'surface' z = expr(x, y), a 3D surface."),
        "expr": str(#"The expression, in the expression syntax given in the instructions, e.g. "x^2 - 4x + 3"."#),
        "expr2": str(#"y(t) for a 'parametric' curve; "" for every other kind."#),
        "tMin": num("Start of the parameter range for 'parametric' / 'polar'; 0 otherwise."),
        "tMax": num("End of the parameter range for 'parametric' / 'polar'; 0 otherwise."),
        "label": str(#"Legend text in plain Unicode, no LaTeX, such as "y = x² − 4x + 3"; "" for none."#),
        "color": color,
        "dashed": bool("Draw dashed (asymptotes, reference lines)."),
    ])

    private static let point = object("A marked point on a graph (root, vertex, intercept, intersection).", [
        "x": num("x coordinate in graph units."),
        "y": num("y coordinate in graph units."),
        "label": str(#"Short plain-text label such as "(1, 0)" or "vertex (2, −1)"; "" for an unlabelled dot."#),
        "color": color,
    ])

    private static let param = object("A named constant of the expressions, which the user changes with a slider.", [
        "name": str(#"Letters only, usually one, e.g. "a"; not x, y, z, t, r, e, pi, theta or phi."#),
        "value": num("Starting value, between min and max."),
        "min": num("Lowest value of the slider."),
        "max": num("Highest value of the slider; greater than min."),
        "step": num("Slider step, e.g. 0.1; 0 for continuous."),
    ])

    private static let graph = object("An interactive graph: 2D on x / y axes, or 3D when its curves are surfaces.", [
        "title": str(#"Short title in plain text; "" for none."#),
        "xMin": num("Left edge of the view window."),
        "xMax": num("Right edge of the view window; must be greater than xMin."),
        "yMin": num("Bottom edge of the view window. Set yMin = yMax = 0 to fit the y range to the curves automatically."),
        "yMax": num("Top edge of the view window."),
        "zMin": num("Bottom of the z range of a 3D graph; zMin = zMax = 0 fits it to the surfaces (and for every 2D graph)."),
        "zMax": num("Top of the z range of a 3D graph."),
        "xLabel": str(#"Name of the horizontal axis, usually "x" (or e.g. "t (s)")."#),
        "yLabel": str(#"Name of the vertical axis, usually "y" (or e.g. "v (m/s)")."#),
        "curves": array("The curves to plot (at most 8).", curve),
        "points": array("Points worth marking (at most 24); [] for none.", point),
        "params": array("Slider constants used by the expressions (at most 8); [] for none.", param),
    ])

    private static let diagramItem = object("One primitive of a diagram.", [
        "kind": choice(names(DiagramItemKind.self),
            "rect / ellipse / diamond: a box with opposite corners (x1, y1) and (x2, y2), text = label inside. "
                + "line / arrow / double_arrow: from (x1, y1) to (x2, y2) (arrow head at the end, or at both ends), text = label beside the middle. "
                + "text: a label centred on (x1, y1). dot: a small filled dot at (x1, y1), text = label next to it."),
        "x1": num("In diagram units; x grows to the right."),
        "y1": num("In diagram units; y grows DOWNWARD (0 is the top)."),
        "x2": num("Second corner / end point; repeat x1 for text and dot."),
        "y2": num("Second corner / end point; repeat y1 for text and dot."),
        "text": str(#"Label in plain Unicode, no LaTeX; "" for none."#),
        "color": color,
        "dashed": bool("Draw the outline / line dashed."),
        "filled": bool("rect / ellipse / diamond only: fill with a light tint of the colour; false otherwise."),
    ])

    private static let diagram = object(
        "A simple labelled diagram built from shapes, lines, arrows and text (free-body diagram, circuit sketch, geometry figure, number line ...).", [
            "title": str(#"Short title in plain text; "" for none."#),
            "width": num("Width of the diagram coordinate space, e.g. 100."),
            "height": num("Height of the diagram coordinate space, e.g. 70."),
            "items": array("The primitives, drawn in order (at most 80).", diagramItem),
        ])

    private static let step = object("One numbered step of the worked solution (numbers are added by the board).", [
        "title": str(#"Short heading of the step in a few words, e.g. "Isolate x" or "Problem 2"; no "Step 1:". "" for none."#),
        "text": str(#"What is done and why, in one or two short sentences; inline maths between $…$. "" for none."#),
        "math": str(
            #"The display maths of the step in LaTeX WITHOUT dollar signs, e.g. "2x = 11 - 3 = 8". Several lines are separated by \\ "#
                + #"and aligned with & before the relation sign, e.g. "2x + 3 &= 11 \\ 2x &= 8". "" for none."#),
    ])

    private static let edit = object("One change to something that is already on the board. Only when the user asks for it.", [
        "action": choice(names(SolveEditAction.self),
            #""delete": remove the target from the board. "update": give it the new text and / or colour below, and / or move it."#),
        "element": str(
            #"The handle of one listed element, e.g. "e3". "" to target by the box instead: everything whose middle lies in it (the way to reach handwriting, which is not listed)."#),
        "left": num(#"With element "": left edge of the box, in pixels of the picture. Otherwise 0."#),
        "top": num(#"With element "": top edge of the box. Otherwise 0."#),
        "right": num(#"With element "": right edge of the box. Otherwise 0."#),
        "bottom": num(#"With element "": bottom edge of the box. Otherwise 0."#),
        "text": str(
            #"For "update": the complete new text of the element, in the form its current text has (inline maths between $…$); "" to keep its text. Always "" for "delete"."#),
        "color": choice(names(SolveColor.self) + ["keep"], #"For "update": the new colour; "keep" to leave it as it is."#),
        "dx": num(#"For "update": move the target right by this many pixels of the picture (negative: left); 0 to leave it in place."#),
        "dy": num(#"For "update": move it down by this many pixels (negative: up); 0 to leave it in place."#),
    ])

    private static let annotation = object("A short text written on the board beside the part of the picture it belongs to.", [
        "kind": choice(names(AnnotationKind.self),
            #""note": a text on a small card beside the box. "result": the value of an expression that was left open, written straight after its equal sign; "#
                + "the box is then that expression as written, from its first symbol to its final equal sign. "
                + #""correct" / "incorrect": the verdict on one item of work being graded, drawn as a green check mark or a red cross beside it; the box is then that item as written."#),
        "text": str(
            #"A result or a few words, e.g. "$x = 4$" or "units missing"; inline maths between $…$. For kind "result" the value alone, e.g. "$7$" or "$\frac{x^3}{3} + C$": no words and no equal sign. "#
                + #"For kind "correct" always "". For kind "incorrect" the correction in a few words, e.g. "should be $0$", or ""."#),
        "color": color,
        "left": num("Left edge, in pixels of the picture, of the box around the content this text belongs to."),
        "top": num("Top edge of that box, in pixels from the top of the picture."),
        "right": num("Right edge of that box, in pixels."),
        "bottom": num("Bottom edge of that box, in pixels."),
        "side": choice(names(AnnotationSide.self), "The side of the box with empty space for the text."),
    ])

    private static func drawingSchema(_ frames: [DrawingFrame]) -> OrderedJSON {
        let box = "\(Int(SolveTypes.figureBox.width)) wide and \(Int(SolveTypes.figureBox.height)) high (x right, y down)"
        let picture = "'picture': the points are pixels of the picture"
        let figure = "'figure': the points are in a sketch box \(box) shown with the answer."
        return object("One mark made with the board's own tools.", [
            "kind": choice(names(DrawingKind.self),
                "pen: a freehand stroke; highlighter: a wide see-through stroke over content; rect / ellipse: an outline (circle a mistake); "
                    + "line / arrow: a straight line (arrow: head at the end); text: a short text; note: a sticky note with text."),
            "frame": choice(frames.map(\.rawValue),
                frames.count > 1 ? "\(picture), to mark it up; \(figure)" : frames.first == .picture ? "\(picture)." : figure),
            "points": array(
                "Flat list x0, y0, x1, y1, ...: pen / highlighter the points along the stroke (at most \(SolveLimits.pointsPerDrawing)); "
                    + "rect / ellipse two opposite corners; line / arrow the start, then the end; text / note the top-left corner.",
                num("A coordinate.")),
            "text": str(#"The text of a text or note mark, inline maths between $…$; "" for every other kind."#),
            "color": color,
            "size": choice(names(DrawingSize.self), "Line width or text size."),
        ])
    }

    private static let figure = object("A figure drawn with LaTeX (TikZ, pgfplots, circuitikz) and compiled with pdflatex.", [
        "title": str(#"Short title in plain text; "" for none."#),
        "tikz": str(
            "The LaTeX: the body of a standalone document (for example one tikzpicture environment), or a complete document "
                + #"starting with \documentclass{standalone} when other packages or TikZ libraries are needed."#),
    ])

    /// The schema of one request. Fields the request does not offer are left out altogether, so the model is never
    /// asked for them: `annotations`, `edits` and the 'picture' frame need `offer.annotate`, `figures` needs
    /// `offer.figures`, and `drawings` is there when it has a frame to offer ('figure' needs `visuals`).
    static func buildSolveSchema(_ offer: SolveOffer, _ visuals: Bool = true) -> OrderedJSON {
        var frames: [DrawingFrame] = []
        if offer.annotate { frames.append(.picture) }
        if visuals { frames.append(.figure) }
        var fields: [(String, OrderedJSON)] = [
            ("problem", str(#"One line stating the question as you read it, e.g. "Solve $2x + 3 = 11$ for $x$"."#)),
            ("steps", array("The worked solution, one step per entry, in order (at most \(SolveLimits.steps)); [] when nothing needs explaining.", step)),
            ("answer", str(
                #"The final answer, short, e.g. "$x = 4$" or "$v \approx 14.0$ m/s"; "" when there is no single answer (for example a pure "graph this")."#)),
        ]
        if offer.annotate {
            fields.append(("annotations", array("Texts written beside parts of the picture (at most \(SolveLimits.annotations)); [] for none.", annotation)))
            fields.append(("edits", array(
                "Changes to what is already on the board (at most \(SolveLimits.edits)); [] unless the user asks for something on the board to be changed, moved or removed.",
                edit)))
        }
        if !frames.isEmpty {
            fields.append(("drawings", array("Marks drawn with the board's tools (at most \(SolveLimits.drawings)); [] for none.", drawingSchema(frames))))
        }
        fields.append(("graphs", array("Graphs to draw (at most 4); [] when a graph would not help.", graph)))
        fields.append(("diagrams", array("Diagrams to draw (at most 3); [] when a diagram would not help.", diagram)))
        if offer.figures {
            fields.append(("figures", array("LaTeX figures (at most \(SolveLimits.figures)); [] when graphs or diagrams do the job.", figure)))
        }
        return object("The solution to the question highlighted on the whiteboard.", fields)
    }

    /// Everything offered: the largest schema a request can send.
    static let solveResultSchema = buildSolveSchema(SolveOffer(annotate: true, figures: true))
}
