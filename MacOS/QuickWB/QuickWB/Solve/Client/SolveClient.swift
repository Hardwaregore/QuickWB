import Foundation

/// The body of a streaming request and its beta flags.
struct SolveParams: Equatable, Sendable {
    enum ThinkingDisplay: String, Sendable { case summarized, omitted }

    var model: String
    var maxTokens: Int
    var betas: [String] = []
    /// `fallbacks: "default"`: another model answers when this one declines.
    var fallbacks = false
    var system: String
    /// Thinking is always adaptive.
    var thinking: ThinkingDisplay
    var effort: SolveEffort
    /// The schema of a structured answer, nil for none.
    var format: OrderedJSON?
    var content: [SolveContentBlock]

    /// As it goes over the wire, the members in the order the web client sends them.
    var body: Data {
        var config: [OrderedJSON.Member] = [.init(key: "effort", value: .string(effort.rawValue))]
        if let format { config.append(.init(key: "format", value: ["type": "json_schema", "schema": format])) }
        var members: [OrderedJSON.Member] = [.init(key: "model", value: .string(model)), .init(key: "max_tokens", value: .number(Double(maxTokens)))]
        if fallbacks { members.append(.init(key: "fallbacks", value: "default")) }
        members += [
            .init(key: "system", value: .string(system)),
            .init(key: "thinking", value: ["type": "adaptive", "display": .string(thinking.rawValue)]),
            .init(key: "output_config", value: .object(config)),
            .init(key: "messages", value: [["role": "user", "content": .array(content.map(Self.block))]]),
            .init(key: "stream", value: true),
        ]
        return Data(OrderedJSON.object(members).text.utf8)
    }

    private static func block(_ b: SolveContentBlock) -> OrderedJSON {
        switch b {
        case .image(let data): return ["type": "image", "source": ["type": "base64", "media_type": "image/png", "data": .string(data)]]
        case .text(let text): return ["type": "text", "text": .string(text)]
        }
    }
}

/// Runs one request: ClaudeClient, or a fake in tests.
typealias SolveStream = @MainActor (_ params: SolveParams, _ signal: SolveAbort?, _ onEvent: @escaping @MainActor (ClaudeEvent) -> Void) async throws -> SolveMessage
/// Makes the client for one request.
typealias SolveClientFactory = @MainActor (_ route: AiRoute) -> SolveStream

struct SolveRequest {
    var capture: SolveCapture
    var settings: SolveSettings
    /// Aborting throws SolveError(.aborted).
    var signal: SolveAbort?
    /// Called with .sending before the request and with later stages as the reply streams (each at most once, in order).
    var onStage: (@MainActor (SolveStage) -> Void)?
    /// Called with each piece of the thinking summary as it streams (only when settings.showThinking is not off).
    var onThinking: (@MainActor (String) -> Void)?
    /// What the model is offered beyond the basics. nil: defaultOffer (no figures).
    var offer: SolveOffer?
    /// The board the solve is for (told to the proxy with an organization's keys), or nil.
    var boardId: String?
}

struct FigureRepairRequest {
    /// The LaTeX that failed (SolveFigure.tikz).
    var source: String
    /// What pdflatex said (the first lines of the error).
    var error: String
    var settings: SolveSettings
    var signal: SolveAbort?
    var boardId: String?
}

/// src/solve/client.ts: talks to the Claude API, with the user's own API key straight to Anthropic or with an
/// organization's shared keys through the QuickWB server's proxy (KeySources decides which).
///
/// There is NO `output_config.format` in a solve: the answer's schema is too large for the API's structured outputs.
/// The schema is in the system prompt instead, and the reply is read leniently (SolveJSON, then sanitizeSolveResult).
@MainActor enum SolveClient {
    nonisolated static let solveMaxTokens = 32000

    /// max_tokens covers thinking and the answer, so the two highest efforts get more room.
    nonisolated static func maxTokensFor(_ effort: SolveEffort) -> Int {
        effort == .max ? 128_000 : effort == .xhigh ? 64000 : solveMaxTokens
    }

    // MARK: The way out

    /// The QuickWB server whose proxy is used, and what carries the requests to it (its session cookie signs them).
    static var server: () -> Wire = { AppModel.shared.api.wire }
    /// Requests with the user's own key never see the app's cookies.
    private static let direct = URLSessionTransport.inMemory()

    /// The real thing.
    static let defaultFactory: SolveClientFactory = { route in
        let wire = server()
        let client = ClaudeClient(options: KeySources.clientOptionsFor(route, wire.base), transport: route.source.isOrg ? wire.transport : direct)
        return { try await client.stream($0, signal: $1, onEvent: $2) }
    }

    // MARK: The request

    /// The offer of a request that does not say: annotating as the settings say when there is a picture to write on,
    /// no figures (that needs a LaTeX renderer, which only the session knows about).
    nonisolated static func defaultOffer(_ capture: SolveCapture, _ settings: SolveSettings) -> SolveOffer {
        SolveOffer(annotate: SolveTypes.solveOptions(settings).annotate && !capture.imageBase64.isEmpty, figures: false)
    }

    /// An offer as far as this request can use it: nothing to write on without a picture, no figures without visuals.
    nonisolated private static func usableOffer(_ offer: SolveOffer, _ capture: SolveCapture, _ options: SolveOptions) -> SolveOffer {
        SolveOffer(
            annotate: offer.annotate && !capture.imageBase64.isEmpty && capture.width > 0 && capture.height > 0,
            figures: offer.figures && options.visuals)
    }

    /// The message when no key source is usable.
    static func noKeyMessage(_ settings: SolveSettings) -> String { KeySources.keySourceProblem(settings) ?? Msg.noKey }

    /// Offered models that have no server-side fallback: they are not sent the parameter or its beta.
    nonisolated private static let noFallbackModels: Set<String> = ["claude-haiku-5-5"]
    nonisolated static func hasFallback(_ model: String) -> Bool { !noFallbackModels.contains(model) }

    /// The schema and the prompt offer annotations, picture drawings and figures only as `offer` allows.
    nonisolated static func buildSolveParams(_ capture: SolveCapture, _ settings: SolveSettings, _ offer: SolveOffer? = nil) -> SolveParams {
        let options = SolveTypes.solveOptions(settings)
        let offered = usableOffer(offer ?? defaultOffer(capture, settings), capture, options)
        let schema = SolveSchema.buildSolveSchema(offered, options.visuals)
        return SolveParams(
            model: settings.model, maxTokens: maxTokensFor(options.effort), betas: hasFallback(settings.model) ? Contract.aiBetas : [],
            fallbacks: hasFallback(settings.model),
            system: SolvePrompt.buildSystemPrompt(options, offered) + "\n\n" + SolvePrompt.replyFormatPrompt(schema),
            // The raw reasoning is never sent; 'summarized' streams a readable summary of it for the side panel.
            thinking: options.showThinking ? .summarized : .omitted, effort: options.effort,
            content: SolvePrompt.buildUserContent(capture, PictureNote(annotate: offered.annotate, model: settings.model)))
    }

    // MARK: The reply

    nonisolated private static let invalidMessage = "The model did not return a usable answer. Try again."

    /// The sanitized result in `text`, or nil when it holds nothing to show. A reply that is plain prose (no object at
    /// all: the model answered in words) is shown as one step rather than thrown away.
    nonisolated private static func resultFromText(_ text: String) -> SolveResult? {
        var parsed = SolveJSON.parseModelJson(text)
        if parsed == nil, !text.utf8.contains(UInt8(ascii: "{")) { parsed = ["steps": [["title": "", "text": .string(text), "math": ""]]] }
        guard let parsed else { return nil }
        let result = SolveSchema.sanitizeSolveResult(parsed)
        return SolveSchema.isEmptyResult(result) ? nil : result
    }

    /// What of a message may hold the answer, best first: all its text and, when a server-side fallback switched models
    /// mid-answer (the stream keeps the declined model's partial text), the text after the last switch.
    nonisolated static func answerTexts(_ message: SolveMessage) -> [String] {
        func text(_ blocks: ArraySlice<SolveMessage.Block>) -> String { blocks.map { $0.type == "text" ? $0.text ?? "" : "" }.joined() }
        let all = message.content[...]
        guard let lastSwitch = all.lastIndex(where: { $0.type == "fallback" }) else { return [text(all)] }
        return [text(all), text(all[(lastSwitch + 1)...])]
    }

    /// Turn a finished API message into a SolveResult.
    nonisolated static func parseSolveMessage(_ message: SolveMessage) throws -> SolveResult {
        if message.stopReason == "refusal" { throw SolveError(.refusal, "The model declined to answer this one.") }
        if message.stopReason == "max_tokens" {
            throw SolveError(.truncated, "The answer was too long and got cut off. Try highlighting a smaller part.")
        }
        for text in answerTexts(message) { if let result = resultFromText(text) { return result } }
        throw SolveError(.invalid, invalidMessage)
    }

    // MARK: Errors

    enum Msg {
        static let aborted = "Solve cancelled."
        static let auth = "The API key was rejected. Check it in Solve settings."
        static let rateLimit = "Rate limit reached. Wait a moment and try again."
        static let timeout = "The request timed out. Try again."
        static let network = "Could not reach the Claude API. Check your connection."
        static let overloaded = "The Claude API is busy right now. Try again shortly."
        static let notFound = "That model is not available for this API key."
        static let noKey = "Add your Claude API key in Solve settings."
        static let failed = "Something went wrong while solving."
    }

    /// Through the server's proxy (an organization's shared keys).
    enum Pooled {
        static let signedOut = "Your session has ended. Sign in again to use the organization’s shared keys."
        static let refused = "Your organization does not let you use its shared keys for this: the tool is turned off, or you are no longer a member."
        static let budget = "The organization’s shared budget is used up for now. Try again later, or choose your own key in the AI settings of your account."
        static let network = "Could not reach the QuickWB server. Check your connection."
        static let notFound = "That model is not available with the organization’s shared keys."
    }

    /// An error without a status is an `error` event that arrived inside an already open (200) stream; its type says what happened.
    nonisolated private static func fromStreamedError(_ e: ClaudeAPIError) -> (SolveErrorKind, String)? {
        switch e.type {
        case "overloaded_error", "api_error": return (.overloaded, Msg.overloaded)
        case "rate_limit_error": return (.rateLimit, Msg.rateLimit)
        case "timeout_error": return (.network, Msg.timeout)
        case "authentication_error", "permission_error": return (.auth, Msg.auth)
        case "not_found_error": return (.api, Msg.notFound)
        default: return nil
        }
    }

    nonisolated private static let reStatus = SolveText.regex("^[0-9]{3} ")

    /// "The Claude API returned an error (<status>): <the API's message, first line, at most 200 characters>".
    nonisolated private static func describeApiError(_ e: ClaudeAPIError) -> String {
        let status = e.status.map { " (\($0))" } ?? ""
        let all = e.apiMessage ?? SolveText.replace(reStatus, e.message, "")
        var detail = SolveText.trim(String(decoding: all.utf8.prefix { $0 != 0x0A }, as: UTF8.self))
        if detail.utf16.count > 200 { detail = SolveText.trimEnd(SolveText.cut(detail, 199)) + "…" }
        return "The Claude API returned an error\(status)\(detail.isEmpty ? "." : ": \(detail)")"
    }

    /// The proxy's own refusals (protocol-ai.ts) and what reads differently on the way through the server; nil = as with the own key.
    nonisolated private static func classifyPooled(_ error: any Error) -> (SolveErrorKind, String)? {
        switch error as? ClaudeError {
        case .connection?: return (.network, Pooled.network)
        case .api(let e)?:
            switch e.status {
            case 401?: return (.auth, Pooled.signedOut)
            case 403?: return (.auth, Pooled.refused)
            case 404?: return (.api, Pooled.notFound)
            case 402?: return (.budget, Pooled.budget)
            case nil where e.type == "billing_error": return (.budget, Pooled.budget)
            case nil where e.type == "permission_error": return (.auth, Pooled.refused)
            default: return nil
            }
        default: return nil
        }
    }

    nonisolated private static func classify(_ error: any Error, _ pooled: Bool) -> (SolveErrorKind, String) {
        if pooled, let own = classifyPooled(error) { return own }
        switch error {
        case ClaudeError.userAbort, is CancellationError: return (.aborted, Msg.aborted)
        case ClaudeError.timeout: return (.network, Msg.timeout)
        case ClaudeError.connection: return (.network, Msg.network)
        case ClaudeError.api(let e):
            switch e.status {
            case nil: return fromStreamedError(e) ?? (.api, describeApiError(e))
            case 401?, 403?: return (.auth, Msg.auth)
            case 429?: return (.rateLimit, Msg.rateLimit)
            case 404?: return (.api, Msg.notFound)
            case let status? where status >= 500: return (.overloaded, Msg.overloaded)
            default: return (.api, describeApiError(e))
            }
        default: return (.api, Msg.failed)
        }
    }

    /// Map anything thrown on the way to a SolveError. Once the user cancelled, whatever else went wrong at that moment
    /// is no longer of interest. The original error is kept as `cause`.
    nonisolated static func toSolveError(_ error: any Error, _ signal: SolveAbort? = nil, pooled: Bool = false) -> SolveError {
        let aborted = signal?.aborted ?? false
        if let error = error as? SolveError, error.kind == .aborted || !aborted { return error }
        let (kind, message) = aborted ? (.aborted, Msg.aborted) : classify(error, pooled)
        return SolveError(kind, message, cause: error)
    }

    // MARK: What was asked for

    /// What the user turned off, or the request did not offer, is left out even when the model sends it anyway. With
    /// "show work" off the steps go, unless they are all there is (an explanation, "there is no question here").
    nonisolated static func applyOptions(_ result: SolveResult, _ options: SolveOptions, _ offer: SolveOffer) -> SolveResult {
        var shown = result
        if !offer.annotate {
            shown.annotations = []
            shown.edits = []
        }
        shown.drawings = result.drawings.filter { $0.frame == .picture ? offer.annotate : options.visuals }
        if !options.visuals {
            shown.graphs = []
            shown.diagrams = []
        }
        if !(options.visuals && offer.figures) { shown.figures = [] }
        if options.showWork { return shown }
        let replied = !shown.answer.isEmpty || !shown.annotations.isEmpty || !shown.edits.isEmpty || !shown.drawings.isEmpty || !shown.graphs.isEmpty
            || !shown.diagrams.isEmpty || !shown.figures.isEmpty
        if replied { shown.steps = [] }
        return shown
    }

    /// Picture positions of `result` (pixels of the image as `model` saw it) as pixels of the image as sent, clamped
    /// into it. Without a picture there is nothing to map: they are dropped.
    nonisolated static func toCapturePixels(_ result: SolveResult, _ capture: SolveCapture, _ model: String) -> SolveResult {
        let sent = SolveVision.Size(width: capture.width, height: capture.height)
        var out = result
        if !(sent.width > 0 && sent.height > 0) || capture.imageBase64.isEmpty {
            out.annotations = []
            out.edits = []
            out.drawings = result.drawings.filter { $0.frame != .picture }
            return out
        }
        let seen = SolveVision.modelImageSize(sent.width, sent.height, model)
        func map(_ x: Double, _ y: Double) -> Point { SolveVision.toSentPixels(Point(x, y), seen, sent) }
        out.edits = result.edits.map { e in
            let p = map(e.left, e.top), q = map(e.right, e.bottom)
            var e = e
            (e.left, e.top, e.right, e.bottom) = (p.x, p.y, q.x, q.y)
            // A move is a distance, not a position: scaled, never clamped into the picture.
            e.dx = e.dx * sent.width / seen.width
            e.dy = e.dy * sent.height / seen.height
            return e
        }
        out.annotations = result.annotations.map { a in
            let p = map(a.left, a.top), q = map(a.right, a.bottom)
            var a = a
            (a.left, a.top, a.right, a.bottom) = (p.x, p.y, q.x, q.y)
            return a
        }
        out.drawings = result.drawings.map { d in
            guard d.frame == .picture else { return d }
            var d = d
            d.points = stride(from: 0, to: d.points.count - 1, by: 2).flatMap { i in
                let p = map(d.points[i], d.points[i + 1])
                return [p.x, p.y]
            }
            return d
        }
        return out
    }

    // MARK: Solve

    /// Run one solve request. Throws only SolveError. No usable key source throws .auth without touching the network, as
    /// does an already aborted signal (with .aborted).
    static func requestSolve(_ req: SolveRequest, _ createClient: SolveClientFactory? = nil) async throws -> SolveResult {
        let options = SolveTypes.solveOptions(req.settings)
        guard let source = KeySources.keySourceOf(req.settings) else { throw SolveError(.auth, noKeyMessage(req.settings)) }
        let progress = Progress(req, options.showThinking)
        defer { progress.settled = true }
        do {
            if req.signal?.aborted ?? false { throw SolveError(.aborted, Msg.aborted) }
            progress.report(.sending)
            let send = (createClient ?? defaultFactory)(AiRoute(source: source, tool: .solve, boardId: req.boardId))
            let message = try await send(buildSolveParams(req.capture, req.settings, req.offer), req.signal, progress.take)
            if req.signal?.aborted ?? false { throw SolveError(.aborted, Msg.aborted) }
            let offered = usableOffer(req.offer ?? defaultOffer(req.capture, req.settings), req.capture, options)
            let result = toCapturePixels(applyOptions(try parseSolveMessage(message), options, offered), req.capture, req.settings.model)
            // Everything there was may have been something this request did not offer.
            if SolveSchema.isEmptyResult(result) { throw SolveError(.invalid, invalidMessage) }
            return result
        } catch {
            throw toSolveError(error, req.signal, pooled: source.isOrg)
        }
    }

    @MainActor private final class Progress {
        private let onStage: (@MainActor (SolveStage) -> Void)?
        private let onThinking: (@MainActor (String) -> Void)?
        var settled = false
        private var reached = -1
        private var thought = false
        private var newBlock = false

        init(_ req: SolveRequest, _ showThinking: Bool) {
            onStage = req.onStage
            onThinking = showThinking ? req.onThinking : nil
        }

        func report(_ stage: SolveStage) {
            let rank = stage == .sending ? 0 : stage == .thinking ? 1 : 2
            if settled || rank <= reached { return }
            reached = rank
            onStage?(stage)
        }

        func take(_ event: ClaudeEvent) {
            switch event {
            case .thinkingDelta(let delta):
                if settled || delta.isEmpty { return }
                // A later thinking block (after a fallback, say) starts its own paragraph.
                onThinking?(thought && newBlock ? "\n\n" + delta : delta)
                thought = true
                newBlock = false
            case .blockStart(let type):
                if type == "thinking" { newBlock = true }
                if type == "thinking" || type == "redacted_thinking" { report(.thinking) } else if type == "text" { report(.writing) }
            }
        }
    }

    // MARK: Figure repair

    /// Longest error text sent back to the model.
    nonisolated static let repairErrorMaxChars = 2000

    nonisolated static let repairSystemPrompt =
        #"You repair LaTeX figures for QuickWB, a whiteboard app. A figure is either the body of a document, which is placed in a standalone document with tikz, pgfplots, amsmath, amssymb and circuitikz loaded, or a complete document starting with \documentclass{standalone} (needed for other packages or TikZ libraries). It is compiled with pdflatex, without external files or shell commands. You get one figure that failed to compile and the error pdflatex gave. Return the corrected figure in "tikz": the same picture, changed only as far as needed to compile. If it cannot be repaired, return a simpler figure that shows the same thing."#

    /// The schema of the repair answer: the corrected source only.
    nonisolated static let repairSchema: OrderedJSON = [
        "type": "object",
        "description": "The repaired figure.",
        "properties": [
            "tikz": [
                "type": "string",
                "description": #"The corrected LaTeX: a document body, or a complete document starting with \documentclass{standalone}."#,
            ]
        ],
        "required": ["tikz"],
        "additionalProperties": false,
    ]

    /// One figure and its error, at low effort, with the same model and fallback as the solve.
    nonisolated static func buildRepairParams(_ req: FigureRepairRequest) -> SolveParams {
        let error = SolveText.cut(SolveText.trim(req.error), repairErrorMaxChars)
        return SolveParams(
            model: req.settings.model, maxTokens: solveMaxTokens, betas: hasFallback(req.settings.model) ? Contract.aiBetas : [],
            fallbacks: hasFallback(req.settings.model), system: repairSystemPrompt, thinking: .omitted, effort: .low, format: repairSchema,
            content: [
                .text("This figure failed to compile.\n\n<figure>\n\(req.source)\n</figure>\n\n<error>\n\(error.isEmpty ? "(no message)" : error)\n</error>")
            ])
    }

    /// Ask the model once to repair a figure that did not compile: the corrected LaTeX (sanitized like a figure of a
    /// solve). Throws only SolveError (.invalid when the answer holds no usable figure).
    static func requestFigureRepair(_ req: FigureRepairRequest, _ createClient: SolveClientFactory? = nil) async throws -> String {
        guard let source = KeySources.keySourceOf(req.settings) else { throw SolveError(.auth, noKeyMessage(req.settings)) }
        do {
            if req.signal?.aborted ?? false { throw SolveError(.aborted, Msg.aborted) }
            // The repair belongs to the figures: an organization that turned them off refuses it too.
            let send = (createClient ?? defaultFactory)(AiRoute(source: source, tool: .figures, boardId: req.boardId))
            let message = try await send(buildRepairParams(req), req.signal) { _ in }
            if req.signal?.aborted ?? false { throw SolveError(.aborted, Msg.aborted) }
            if message.stopReason == "refusal" || message.stopReason == "max_tokens" { throw SolveError(.invalid, invalidMessage) }
            for text in answerTexts(message) {
                guard let tikz = SolveJSON.parseModelJson(text)?["tikz"] else { continue }
                // The same rules as a figure of a solve.
                if let figure = SolveSchema.sanitizeSolveResult(["figures": [["title": "", "tikz": tikz]]]).figures.first { return figure.tikz }
            }
            throw SolveError(.invalid, invalidMessage)
        } catch {
            throw toSolveError(error, req.signal, pooled: source.isOrg)
        }
    }
}
