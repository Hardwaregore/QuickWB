import Foundation
import XCTest
@testable import QuickWB

/// tests/solveclient.test.ts and tests/solvewiring.test.ts: the client, its errors, whose key pays. Nothing here can reach the
/// Claude API: every client gets a transport of its own, or the address of SolveUpstream.
@MainActor final class SolveSessionClientTests: XCTestCase {
    typealias T = SolveSessionSupport

    override func setUp() async throws {
        ShellTestSupport.prepare()
        SolveSettingsStore.forgetAccount()
        SolveSettingsStore.forgetBrowserSolveSettings()
    }

    private func failure<R>(line: UInt = #line, _ work: () async throws -> R) async -> SolveError {
        do {
            _ = try await work()
        } catch let e as SolveError {
            return e
        } catch {
            XCTFail("\(error)", line: line)
            return SolveError(.api, "?")
        }
        XCTFail("it went through", line: line)
        return SolveError(.api, "?")
    }

    /// A client that reports `events` and then gives `message`.
    private func scripted(_ events: [ClaudeEvent] = [], _ result: Result<SolveMessage, any Error>? = nil, seen: @escaping (AiRoute, SolveParams) -> Void = { _, _ in }) -> SolveClientFactory {
        { route in
            { params, signal, onEvent in
                seen(route, params)
                for e in events {
                    if signal?.aborted ?? false { throw ClaudeError.userAbort }
                    onEvent(e)
                }
                return try (result ?? .success(SolveMessage(content: [.init("text", T.answer.jsonString())]))).get()
            }
        }
    }

    // MARK: Messages

    func testParse() throws {
        let json = T.answer.jsonString()
        let half = json.index(json.startIndex, offsetBy: 30)
        for content in [
            [SolveMessage.Block("text", json)], [.init("thinking"), .init("text", String(json[..<half])), .init("text", String(json[half...]))],
            // It continues across a server-side fallback, or starts over after it.
            [.init("text", String(json[..<half])), .init("fallback"), .init("text", String(json[half...]))],
            [.init("text", String(json[..<half])), .init("fallback"), .init("text", json)], [.init("text", "```json\n\(json)\n```")],
        ] { XCTAssertEqual(try SolveClient.parseSolveMessage(SolveMessage(content: content)), T.result) }
        for (reason, kind) in [("refusal", SolveErrorKind.refusal), ("max_tokens", .truncated)] {
            XCTAssertThrowsError(try SolveClient.parseSolveMessage(SolveMessage(stopReason: reason, content: [.init("text", json)]))) { XCTAssertEqual(($0 as? SolveError)?.kind, kind) }
        }
        for text in ["", "{\"problem\": \"x\", \"steps\": [", "{}", "  "] {
            XCTAssertThrowsError(try SolveClient.parseSolveMessage(SolveMessage(content: [.init("text", text)])), text) { XCTAssertEqual(($0 as? SolveError)?.kind, .invalid) }
        }
        XCTAssertThrowsError(try SolveClient.parseSolveMessage(SolveMessage(content: [])))
        XCTAssertEqual(try SolveClient.parseSolveMessage(SolveMessage(content: [.init("text", "Only words.")])).steps, [SolveStep(title: "", text: "Only words.", math: "")])
    }

    // MARK: Errors

    private func http(_ status: Int?, _ type: String, _ message: String) -> ClaudeError {
        let body: JSONValue = ["type": "error", "error": ["type": .string(type), "message": .string(message)]]
        return .api(ClaudeAPIError(status: status, text: body.jsonString(), requestId: "r", path: "/v1/messages"))
    }

    func testErrorsAreGoneByTheirClass() {
        let misleading = http(400, "invalid_request_error", "rate limit exceeded: 401 unauthorized, overloaded, aborted")
        XCTAssertEqual(SolveClient.toSolveError(misleading).kind, .api)
        XCTAssertEqual(SolveClient.toSolveError(CancellationError()).kind, .aborted)
        XCTAssertEqual(SolveClient.toSolveError(ClaudeError.timeout).message, "The request timed out. Try again.")
        XCTAssertEqual(SolveClient.toSolveError(URLError(.badURL)).message, "Something went wrong while solving.")
        let long = SolveClient.toSolveError(http(400, "x", String(repeating: "x", count: 1000)))
        XCTAssertEqual(long.message, "The Claude API returned an error (400): \(String(repeating: "x", count: 199))…")
        let known = SolveError(.invalid, "Could not read that part of the board.")
        XCTAssertEqual(SolveClient.toSolveError(known, SolveAbort()).message, known.message)
        // Once cancelled, anything is a cancel.
        let signal = SolveAbort()
        XCTAssertEqual(SolveClient.toSolveError(http(401, "authentication_error", "x"), signal).kind, .auth)
        signal.abort()
        for e in [http(401, "authentication_error", "x"), URLError(.badURL), known] as [any Error] {
            XCTAssertEqual(SolveClient.toSolveError(e, signal).kind, .aborted)
        }
    }

    // MARK: requestSolve

    func testStages() async throws {
        func run(_ events: [ClaudeEvent]) async throws -> [SolveStage] {
            var stages: [SolveStage] = []
            var req = SolveRequest(capture: T.capture, settings: T.own)
            req.onStage = { stages.append($0) }
            _ = try await SolveClient.requestSolve(req, scripted(events) { _, _ in XCTAssertEqual(stages, [.sending]) })
            return stages
        }
        var stages = try await run([.blockStart("thinking"), .thinkingDelta("x"), .blockStart("thinking"), .blockStart("text"), .blockStart("text")])
        XCTAssertEqual(stages, [.sending, .thinking, .writing])
        // A fallback model starts to think again after the first one already wrote.
        stages = try await run([.blockStart("thinking"), .blockStart("text"), .blockStart("fallback"), .blockStart("thinking"), .blockStart("text")])
        XCTAssertEqual(stages, [.sending, .thinking, .writing])
        stages = try await run([.blockStart("text")])
        XCTAssertEqual(stages, [.sending, .writing])
        stages = try await run([.blockStart("redacted_thinking")])
        XCTAssertEqual(stages, [.sending, .thinking])
        stages = try await run([.blockStart("fallback"), .blockStart("server_tool_use")])
        XCTAssertEqual(stages, [.sending])
    }

    func testAborting() async {
        let signal = SolveAbort()
        var asked = 0
        var stages: [SolveStage] = []
        var req = SolveRequest(capture: T.capture, settings: T.own, signal: signal)
        req.onStage = {
            stages.append($0)
            if $0 == .thinking { signal.abort() }
        }
        let e = await failure { try await SolveClient.requestSolve(req, scripted([.blockStart("thinking"), .blockStart("text")]) { _, _ in asked += 1 }) }
        XCTAssertEqual(e.kind, .aborted)
        XCTAssertEqual(e.message, "Solve cancelled.")
        XCTAssertEqual(stages, [.sending, .thinking])
        // Already aborted: nothing starts.
        stages = []
        let again = await failure { try await SolveClient.requestSolve(req, scripted { _, _ in asked += 1 }) }
        XCTAssertEqual(again.kind, .aborted)
        XCTAssertEqual(asked, 1)
        XCTAssertEqual(stages, [])
        // The answer that arrives in the same moment does not count.
        let late = SolveAbort()
        req.signal = late
        let same = await failure { try await SolveClient.requestSolve(req, scripted { _, _ in late.abort() }) }
        XCTAssertEqual(same.kind, .aborted)
    }

    func testNothingIsReportedAfterTheEnd() async throws {
        var late: (@MainActor (ClaudeEvent) -> Void)?
        var stages: [SolveStage] = [], thinking: [String] = []
        var req = SolveRequest(capture: T.capture, settings: T.own)
        req.onStage = { stages.append($0) }
        req.onThinking = { thinking.append($0) }
        _ = try await SolveClient.requestSolve(req) { _ in
            { _, _, onEvent in
                late = onEvent
                return SolveMessage(content: [.init("text", T.answer.jsonString())])
            }
        }
        late?(.blockStart("thinking"))
        late?(.thinkingDelta("x"))
        XCTAssertEqual(stages, [.sending])
        XCTAssertEqual(thinking, [])
    }

    func testWithoutAKeyNothingIsMade() async {
        var made = 0
        let factory: SolveClientFactory = { _ in made += 1; return { _, _, _ in throw ClaudeError.timeout } }
        let none = SolveSettings()
        let a = await failure { try await SolveClient.requestSolve(SolveRequest(capture: T.capture, settings: none), factory) }
        XCTAssertEqual(a.kind, .auth)
        XCTAssertEqual(a.message, "Add your Claude API key in Solve settings.")
        let b = await failure { try await SolveClient.requestFigureRepair(FigureRepairRequest(source: "a", error: "b", settings: none), factory) }
        XCTAssertEqual(b.kind, .auth)
        let c = await failure { try await Handwriting.requestHandwriting(HandwritingRequest(capture: .init(imageBase64: "", width: 1, height: 1), settings: none), factory) }
        XCTAssertEqual(c.kind, .auth)
        XCTAssertEqual(made, 0)
    }

    func testWhatWasTurnedOffIsLeftOut() async throws {
        var full = T.answer.objectValue!
        full["graphs"] = [["title": "g", "xmin": -5, "xmax": 5, "ymin": -5, "ymax": 5, "items": [["kind": "function", "expression": "x^2"]]]]
        full["annotations"] = [["kind": "note", "text": "n", "color": "red", "left": 1, "top": 1, "right": 5, "bottom": 5, "side": "right"]]
        let message = SolveMessage(content: [.init("text", JSONValue.object(full).jsonString())])
        var settings = T.own
        let all = try await SolveClient.requestSolve(SolveRequest(capture: T.capture, settings: settings), scripted([], .success(message)))
        XCTAssertEqual(all.steps.count, 2)
        XCTAssertEqual(all.annotations.count, 1)
        settings.showWork = false
        settings.visuals = false
        settings.annotate = false
        let less = try await SolveClient.requestSolve(SolveRequest(capture: T.capture, settings: settings), scripted([], .success(message)))
        XCTAssertEqual(less.steps.count + less.annotations.count + less.graphs.count, 0)
        XCTAssertEqual(less.answer, "x = 4")
        // Never the only thing there is.
        let words = SolveMessage(content: [.init("text", "Only words.")])
        let only = try await SolveClient.requestSolve(SolveRequest(capture: T.capture, settings: settings), scripted([], .success(words)))
        XCTAssertEqual(only.steps.count, 1)
    }

    // MARK: Whose key

    private static let orgOnly = SolveSettings(apiKey: "", keySource: .org("o1"))
    private static let orgAndOwn = SolveSettings(apiKey: "sk-ant-test-own", keySource: .org("o1"))

    func testOwnKeyGoesStraightToTheAPIAndTheOrganizationToTheServer() async throws {
        let own = KeySources.clientOptionsFor(AiRoute(source: .own(apiKey: "k"), tool: .solve, boardId: "b"), T.page)
        XCTAssertEqual(own.baseURL.absoluteString, "https://api.anthropic.com")
        XCTAssertEqual(own.headers, ["authorization": "Bearer k"])
        let org = KeySources.clientOptionsFor(AiRoute(source: .org(orgId: "o1"), tool: .figures, boardId: nil), T.page)
        XCTAssertEqual(org.baseURL.absoluteString, "http://127.0.0.1:8080/sub/api/ai")
        XCTAssertEqual(org.headers, ["x-quickwb": "1", "x-quickwb-org": "o1", "x-quickwb-tool": "figures"])
        XCTAssertEqual(KeySources.proxyBaseURL(URL(string: "https://host.example")!).absoluteString, "https://host.example/api/ai")
        var routes: [AiRoute] = []
        let factory = scripted { route, _ in routes.append(route) }
        _ = try await SolveClient.requestSolve(SolveRequest(capture: T.capture, settings: Self.orgAndOwn, boardId: "b"), factory)
        KeySources.noteOrgSource("o1", .init(status: .gone, pool: nil))
        _ = try await SolveClient.requestSolve(SolveRequest(capture: T.capture, settings: Self.orgAndOwn, boardId: "b"), factory)
        XCTAssertEqual(routes, [AiRoute(source: .org(orgId: "o1"), tool: .solve, boardId: "b"), AiRoute(source: .own(apiKey: "sk-ant-test-own"), tool: .solve, boardId: "b")])
    }

    func testTheKeyIsNeverPrinted() {
        let key = "sk-ant-test-secret"
        let settings = SolveSettings(apiKey: key)
        let route = AiRoute(source: .own(apiKey: key), tool: .solve)
        let options = KeySources.clientOptionsFor(route, T.page)
        let request = SolveRequest(capture: T.capture, settings: settings)
        let repair = FigureRepairRequest(source: "", error: "", settings: settings)
        let handwriting = HandwritingRequest(capture: .init(imageBase64: "", width: 0, height: 0), settings: settings)
        for value in [settings, KeySource.own(apiKey: key), route, options, request, repair, handwriting, SolveError(.auth, "x", cause: nil), ClaudeClient(options: options, transport: SolveScript([]))] as [Any] {
            var dumped = ""
            dump(value, to: &dumped)
            for text in ["\(value)", String(reflecting: value), dumped] { XCTAssertFalse(text.contains(key), text) }
        }
    }

    func testAnOrganizationThatWentAway() async {
        XCTAssertEqual(KeySources.keySourceOf(Self.orgOnly), .org(orgId: "o1"))
        XCTAssertNil(KeySources.keySourceOf(SolveSettings(apiKey: "  ")))
        KeySources.noteOrgSource("o1", .init(status: .gone, pool: nil))
        XCTAssertEqual(KeySources.keySourceOf(Self.orgAndOwn), .own(apiKey: "sk-ant-test-own"))
        XCTAssertEqual(KeySources.fallbackNotice(Self.orgAndOwn), KeySources.Msg.fallbackGone)
        XCTAssertNil(KeySources.keySourceOf(Self.orgOnly))
        XCTAssertEqual(KeySources.keySourceProblem(Self.orgOnly), KeySources.Msg.gone)
        XCTAssertEqual(Handwriting.unavailableReason(true, [], Self.orgOnly), KeySources.Msg.gone)
        let e = await failure { try await SolveClient.requestSolve(SolveRequest(capture: T.capture, settings: Self.orgOnly), scripted()) }
        XCTAssertEqual(e.message, KeySources.Msg.gone)
        KeySources.noteOrgSource("o1", .init(status: .nokeys, pool: nil))
        XCTAssertEqual(KeySources.keySourceProblem(Self.orgOnly), KeySources.Msg.nokeys)
        XCTAssertEqual(KeySources.fallbackNotice(Self.orgAndOwn), KeySources.Msg.fallbackNokeys)
    }

    func testCheckingTheOrganization() async {
        let org: JSONValue = ["id": "o1", "name": "Club", "role": "member", "status": "active", "members": 2, "policy": [:], "createdAt": 1]
        func pool(_ keys: Int) -> JSONValue {
            [
                "orgId": "o1", "keys": JSONValue(keys), "limits": ["dailyCents": 500, "weeklyCents": nil, "monthlyCents": nil], "spent": ["day": 1_200_000, "week": 0, "month": 0],
                "available": true, "tools": ["solve", "annotate", "figures"],
            ]
        }
        func check(_ settings: SolveSettings, orgs: FakeTransport.Answer, pool: FakeTransport.Answer = .empty()) async -> String? {
            let transport = FakeTransport { r in r.url!.path().hasSuffix("/orgs") ? orgs : pool }
            return await KeySources.checkKeySource(Api(base: T.page, transport: transport), settings)
        }
        let member = FakeTransport.Answer.json(["orgs": [org]])
        var note = await check(Self.orgOnly, orgs: member, pool: .json(pool(0)))
        XCTAssertEqual(note, KeySources.Msg.nokeys)
        note = await check(Self.orgOnly, orgs: member, pool: .json(pool(1)))
        XCTAssertNil(note)
        XCTAssertEqual(KeySources.keySourceOf(Self.orgOnly), .org(orgId: "o1"))
        XCTAssertEqual(KeySources.poolDisabledTools(Self.orgOnly), [.handwriting])
        XCTAssertEqual(KeySources.poolDisabledTools(T.own), [])
        XCTAssertEqual(SolveSettingsStore.state.orgs["o1"]?.pool.map(KeySources.poolLeftToday), "$3.80 left today.")
        note = await check(Self.orgAndOwn, orgs: .json(["orgs": []]))
        XCTAssertEqual(note, KeySources.Msg.fallbackGone)
        XCTAssertEqual(KeySources.poolDisabledTools(Self.orgAndOwn), [])
        // Nothing to check for the own key; a server that cannot be asked changes nothing.
        note = await check(T.own, orgs: .json(["orgs": []]))
        XCTAssertNil(note)
        KeySources.forgetOrgSources()
        note = await check(Self.orgOnly, orgs: .empty(503))
        XCTAssertNil(note)
        XCTAssertEqual(KeySources.keySourceOf(Self.orgOnly), .org(orgId: "o1"))
    }

    func testWhatIsLeftToday() {
        var p = PoolStatus(orgId: "o", keys: 1, limits: SpendLimits(dailyCents: 500, weeklyCents: nil, monthlyCents: nil), spent: Spend(day: 9_000_000, week: 0, month: 0), available: true, tools: [])
        XCTAssertEqual(KeySources.poolLeftToday(p), "$0.00 left today.")
        p.limits.dailyCents = nil
        XCTAssertEqual(KeySources.poolLeftToday(p), "No daily limit.")
        p.available = false
        XCTAssertEqual(KeySources.poolLeftToday(p), "Nothing left to spend for now.")
    }

    func testToolsSwitchedOff() {
        let limits = SpendLimits(dailyCents: nil, weeklyCents: nil, monthlyCents: nil), spent = Spend(day: 0, week: 0, month: 0)
        KeySources.noteOrgSource("o1", .init(status: .ok, pool: PoolStatus(orgId: "o1", keys: 1, limits: limits, spent: spent, available: true, tools: [.annotate, .handwriting])))
        var settings = Self.orgOnly
        let ai = KeySources.boardAi(aiOff: [.figures, .annotate], settings: { settings })
        XCTAssertEqual(Set(ai.disabledTools()), [.solve, .annotate, .figures])
        // Only what the board itself does not turn off gets the organization's reason.
        XCTAssertEqual(ai.offReason(.solve), KeySources.poolOff(.solve))
        XCTAssertNil(ai.offReason(.figures))
        XCTAssertNil(ai.offReason(.handwriting))
        XCTAssertEqual(SolveAvailability.offReason(ai), KeySources.poolOff(.solve))
        settings = T.own
        XCTAssertEqual(Set(ai.disabledTools()), [.annotate, .figures])
        XCTAssertNil(SolveAvailability.offReason(ai))
        XCTAssertEqual(SolveAvailability.offReason(KeySources.boardAi(aiOff: [.solve], settings: { settings })), "Solve is turned off for this board.")
        XCTAssertEqual(SolveAvailability.solveBlockedTip("Solve", "Solve is turned off for this board."), "Solve is turned off for this board.")
        XCTAssertEqual(SolveAvailability.solveBlockedTip("Solve", "You can only view this board."), "Solve: You can only view this board.")
        XCTAssertEqual(SolveAvailability.solveBlockedTip("Solve", "Unsolved."), "Solve: Unsolved.")
    }

    // MARK: Settings

    func testSettingsLiveInTheAccountOrOnThisMac() {
        XCTAssertFalse(SolveSettingsStore.solveAvailable())
        SolveSettingsStore.saveSolveSettings(SolveSettings(apiKey: " sk-ant-guest\n"))
        XCTAssertEqual(SolveSettingsStore.loadSolveSettings().apiKey, "sk-ant-guest")
        XCTAssertEqual(SolveSettingsStore.solveSettingsLocation(), .mac)

        var written: [AccountSettings] = []
        let first = SolveSettingsStore.useAccountSettings(AccountSettings(apiKey: "sk-ant-account", model: "claude-opus-5-5", keySource: "org:o1")) { written.append($0) }
        XCTAssertTrue(SolveSettingsStore.solveAvailable())
        XCTAssertEqual(SolveSettingsStore.solveSettingsLocation(), .account)
        XCTAssertEqual(SolveSettingsStore.loadSolveSettings().keySource, .org("o1"))
        var next = SolveSettingsStore.loadSolveSettings()
        next.keySource = nil
        next.showWork = false
        SolveSettingsStore.saveSolveSettings(next)
        XCTAssertEqual(written.last?.json, ["apiKey": "sk-ant-account", "model": "claude-opus-5-5", "showWork": false])
        // A second window: the newest writes; the settings stay until the last one goes.
        var second: [AccountSettings] = []
        let other = SolveSettingsStore.useAccountSettings(nil) { second.append($0) }
        SolveSettingsStore.saveSolveSettings(next)
        XCTAssertEqual([written.count, second.count], [1, 1])
        other.detach()
        XCTAssertTrue(SolveSettingsStore.solveAvailable())
        first.detach()
        XCTAssertFalse(SolveSettingsStore.solveAvailable())
        XCTAssertEqual(SolveSettingsStore.loadSolveSettings().apiKey, "sk-ant-guest")
        SolveSettingsStore.forgetBrowserSolveSettings()
        XCTAssertEqual(SolveSettingsStore.loadSolveSettings(), SolveSettingsStore.defaultSolveSettings)
        XCTAssertNil(LocalStorage.string(SolveSettingsStore.settingsKey))
    }

    // MARK: Waiting between attempts

    func testRetryDelays() {
        func delay(_ headers: [String: String], _ done: Int = 0) -> Double {
            var client = ClaudeClient(options: ClaudeOptions(baseURL: T.page, headers: [:]), transport: SolveScript([]))
            client.timing.random = { 0 }
            client.timing.now = { 1_445_412_480_000 }
            let answer = HTTPURLResponse(url: T.page, statusCode: 529, httpVersion: nil, headerFields: headers)
            return client.retryDelay(answer, done)
        }
        XCTAssertEqual(delay([:]), 500)
        XCTAssertEqual(delay([:], 1), 1000)
        XCTAssertEqual(delay([:], 9), 8000)
        XCTAssertEqual(delay(["retry-after-ms": "1500"]), 1500)
        XCTAssertEqual(delay(["retry-after": "7"]), 7000)
        XCTAssertEqual(delay(["retry-after": "90"]), 90_000)
        XCTAssertEqual(delay(["retry-after": "Wed, 21 Oct 2015 07:28:20 GMT"]), 20_000)
        XCTAssertEqual(delay(["retry-after": "Wed, 21 Oct 2015 07:00:00 GMT"]), 500, "in the past")
        XCTAssertEqual(delay(["retry-after": "soon"]), 500)
        XCTAssertEqual(delay(["retry-after-ms": "-1", "retry-after": "3"]), 500)
    }

    // MARK: Over a real connection

    private var transports: [URLSessionTransport] = []
    private var upstreams: [SolveUpstream] = []

    override func tearDown() async throws {
        transports.forEach { $0.invalidate() }
        upstreams.forEach { $0.stop() }
        (transports, upstreams) = ([], [])
        SolveSettingsStore.forgetAccount()
    }

    /// Requests of both routes go to `upstream`, over URLSession, with the headers they have anyway.
    private func over(_ upstream: SolveUpstream, _ timing: ClaudeTiming? = nil) -> SolveClientFactory {
        let transport = URLSessionTransport.inMemory()
        transports.append(transport)
        return { route in
            var options = KeySources.clientOptionsFor(route, T.page)
            options.baseURL = upstream.url
            var client = ClaudeClient(options: options, transport: transport)
            client.timing = timing ?? T.quick
            return { try await client.stream($0, signal: $1, onEvent: $2) }
        }
    }

    private func upstream(_ answer: @escaping @Sendable (Int, SolveUpstream.Request, SolveUpstream.Reply) async -> Void) async throws -> SolveUpstream {
        do {
            let made = try await SolveUpstream(answer)
            upstreams.append(made)
            return made
        } catch { throw TestSupport.listening(error) }
    }

    func testStreamedAnswerAsItArrives() async throws {
        let text = T.reply(T.answer.jsonString())
        let gate = SolveAbort()
        let server = try await upstream { _, _, reply in
            await reply.head()
            let split = text.range(of: "event: content_block_start\ndata: {\"content_block\":{\"text\"")?.lowerBound ?? text.range(of: "\"signature")?.lowerBound ?? text.index(text.startIndex, offsetBy: 500)
            await reply.send(String(text[..<split]))
            // The rest only once the client has shown the first part.
            while !gate.aborted { await reply.wait(2) }
            for piece in stride(from: 0, to: text.distance(from: split, to: text.endIndex), by: 37) {
                await reply.send(String(text[split...].dropFirst(piece).prefix(37)))
            }
            await reply.end()
        }
        var stages: [SolveStage] = [], thinking = ""
        var req = SolveRequest(capture: T.capture, settings: T.own, boardId: "b")
        req.onStage = { stages.append($0) }
        req.onThinking = { thinking += $0; gate.abort() }
        let result = try await SolveClient.requestSolve(req, over(server))
        XCTAssertEqual(result, T.result)
        XCTAssertEqual(stages, [.sending, .thinking, .writing])
        XCTAssertEqual(thinking, "Hm.")
        let sent = try XCTUnwrap(server.requests.first)
        XCTAssertEqual(server.requests.count, 1)
        XCTAssertEqual(sent.line, "POST /v1/messages HTTP/1.1")
        XCTAssertEqual(sent.headers["authorization"], "Bearer sk-ant-test-key")
        XCTAssertEqual(sent.headers["content-type"], "application/json")
        XCTAssertEqual(sent.headers["anthropic-version"], "2026-10-21")
        XCTAssertEqual(sent.headers["anthropic-beta"], "server-side-fallback-2026-07-01")
        XCTAssertNil(sent.headers["cookie"])
        XCTAssertTrue(sent.headers.keys.allSatisfy { !$0.hasPrefix("x-quickwb") })
        XCTAssertEqual(sent.body, SolveClient.buildSolveParams(T.capture, T.own).body)
    }

    func testBusyThenFineAndRefusals() async throws {
        let text = T.reply(T.answer.jsonString())
        let server = try await upstream { n, _, reply in
            if n < 2 {
                await reply.head(n == 0 ? 529 : 429, "application/json", ["retry-after-ms: 1"])
                await reply.send(#"{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}"#)
                return await reply.end()
            }
            if n == 3 {
                await reply.head(400, "application/json")
                await reply.send(#"{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low."}}"#)
                return await reply.end()
            }
            await reply.head()
            await reply.send(n == 2 ? text : T.reply("", stop: "refusal"))
            await reply.end()
        }
        let factory = over(server)
        let req = SolveRequest(capture: T.capture, settings: T.own)
        let result = try await SolveClient.requestSolve(req, factory)
        XCTAssertEqual(result, T.result)
        XCTAssertEqual(server.requests.map { $0.headers["x-stainless-retry-count"] }, ["0", "1", "2"])
        let low = await failure { try await SolveClient.requestSolve(req, factory) }
        XCTAssertEqual(low.message, "The Claude API returned an error (400): Your credit balance is too low.")
        let refused = await failure { try await SolveClient.requestSolve(req, factory) }
        XCTAssertEqual(refused.kind, .refusal)
    }

    func testCutStream() async throws {
        let text = T.reply(T.answer.jsonString())
        let server = try await upstream { _, _, reply in
            await reply.head()
            await reply.send(String(text.prefix(700)))
            await reply.wait(20)
            reply.cut()
        }
        let e = await failure { try await SolveClient.requestSolve(SolveRequest(capture: T.capture, settings: T.own), over(server)) }
        XCTAssertEqual(e.kind, .network)
        XCTAssertEqual(e.message, "Could not reach the Claude API. Check your connection.")
        XCTAssertEqual(server.requests.count, 1, "an answer that began is not asked for again")
    }

    func testNobodyIsListening() async throws {
        let server = try await upstream { _, _, _ in }
        server.stop()
        try await Task.sleep(for: .milliseconds(20))
        let own = await failure { try await SolveClient.requestSolve(SolveRequest(capture: T.capture, settings: T.own), over(server)) }
        XCTAssertEqual(own.message, "Could not reach the Claude API. Check your connection.")
        let org = await failure { try await SolveClient.requestSolve(SolveRequest(capture: T.capture, settings: Self.orgOnly), over(server)) }
        XCTAssertEqual(org.message, "Could not reach the QuickWB server. Check your connection.")
    }

    func testCancelClosesTheConnection() async throws {
        let box = SolveBox<SolveUpstream.Reply>()
        let server = try await upstream { n, _, reply in
            box.value = reply
            // The first is cancelled before any answer, the second in the middle of it.
            if n == 0 { return }
            await reply.head()
            await reply.send(String(T.reply("x").prefix(700)))
        }
        for early in [true, false] {
            box.value = nil
            let signal = SolveAbort()
            var thinking = 0
            var req = SolveRequest(capture: T.capture, settings: T.own, signal: signal)
            req.onThinking = { _ in thinking += 1 }
            let factory = over(server)
            let run = Task { await self.failure { try await SolveClient.requestSolve(req, factory) } }
            await T.wait("request") { box.value != nil && (early || thinking > 0) }
            let began = ContinuousClock.now
            signal.abort()
            let e = await run.value
            XCTAssertEqual(e.kind, .aborted)
            XCTAssertEqual(e.message, "Solve cancelled.")
            XCTAssertLessThan(began.duration(to: .now), .seconds(1))
            await T.wait("close") { box.value?.gone ?? false }
        }
        XCTAssertEqual(server.requests.count, 2)
    }

    func testTimeLimits() async throws {
        let server = try await upstream { _, r, reply in
            if r.headers["x-quickwb-tool"] == nil { return }
            await reply.head()
            await reply.send(String(T.reply("x").prefix(300)))
        }
        var timing = T.quick
        timing.attempt = 80
        let silent = await failure { try await SolveClient.requestSolve(SolveRequest(capture: T.capture, settings: T.own), over(server, timing)) }
        XCTAssertEqual(silent.message, "The request timed out. Try again.")
        XCTAssertEqual(server.requests.count, 3, "tried again twice")
        timing.attempt = 5000
        timing.idle = 80
        let stuck = await failure { try await SolveClient.requestSolve(SolveRequest(capture: T.capture, settings: Self.orgOnly), over(server, timing)) }
        XCTAssertEqual(stuck.message, "The request timed out. Try again.")
        XCTAssertEqual(server.requests.count, 4)
    }

    // MARK: Through the real server

    /// Needs a throwaway server whose upstream is this test:
    ///   node Tools/server/start.mjs --env QUICKWB_AI_UPSTREAM=http://127.0.0.1:PORT
    /// with QUICKWB_TEST_SERVER (its url) and QUICKWB_SOLVE_UPSTREAM (PORT) set here.
    func testTheOrganizationsKeysThroughTheServer() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let base = env["QUICKWB_TEST_SERVER"].flatMap(URL.init(string:)), let port = env["QUICKWB_SOLVE_UPSTREAM"].flatMap(UInt16.init) else {
            throw XCTSkip("QUICKWB_TEST_SERVER and QUICKWB_SOLVE_UPSTREAM are not set")
        }
        let pooledKey = "sk-ant-test-quickwb-mac-pooled-0123456789"
        let parts = T.reply(T.answer.jsonString(), thinking: "Let me see.").components(separatedBy: "\n\n").dropLast().map { $0 + "\n\n" }
        let upstream = try await SolveUpstream(port: port) { _, _, reply in
            await reply.head()
            for part in parts { await reply.send(part) }
            await reply.end()
        }
        upstreams.append(upstream)
        let transport = URLSessionTransport.inMemory()
        transports.append(transport)
        let api = Api(base: base, transport: transport)
        let name = "solve_\(UInt32.random(in: 0 ... .max))"
        _ = try await api.register(Credentials(username: name, password: "correct horse battery"))
        let org = try await api.orgs.create("Maths club")
        _ = try await api.keys.add(org.id, label: "Club", apiKey: pooledKey, limits: SpendLimits(dailyCents: 2000, weeklyCents: 5000, monthlyCents: 10000))

        let settings = SolveSettings(keySource: .org(org.id))
        let note = await KeySources.checkKeySource(api, settings)
        XCTAssertNil(note)
        XCTAssertEqual(KeySources.poolDisabledTools(settings), [])
        // The app's own way: the default factory with this server.
        let before = SolveClient.server
        SolveClient.server = { api.wire }
        defer { SolveClient.server = before }
        XCTAssertEqual(KeySources.keySourceOf(settings), .org(orgId: org.id))
        var thinking = ""
        // The server reads the size of the picture.
        var capture = T.capture
        capture.imageBase64 = try SolveCapturing.png(640, 480) { _ in }.base64EncodedString()
        var req = SolveRequest(capture: capture, settings: settings)
        req.onThinking = { thinking += $0 }
        let result = try await SolveClient.requestSolve(req)
        XCTAssertEqual(result, T.result)
        XCTAssertEqual(thinking, "Let me see.")
        let sent = try XCTUnwrap(upstream.requests.first)
        XCTAssertEqual(sent.headers["x-api-key"], pooledKey)
        XCTAssertNil(sent.headers["authorization"])
        XCTAssertNil(sent.headers["cookie"])
        XCTAssertEqual(try JSONValue(parsing: sent.body)["model"], "claude-opus-5-5")

        // The organization turns the tool off: refused by the server in its own words.
        var policy = try await api.orgs.get(org.id).policy
        policy.ai[.solve] = false
        _ = try await api.orgs.update(org.id, policy: policy)
        // The app does not use what it does not know yet.
        let refused = await failure { try await SolveClient.requestSolve(req) }
        XCTAssertEqual(refused.kind, .auth, refused.message)
        XCTAssertEqual(refused.message, SolveClient.Pooled.refused)
        _ = await KeySources.checkKeySource(api, settings)
        XCTAssertEqual(KeySources.poolDisabledTools(settings), [.solve])
        try await api.logout()
        let out = await failure { try await SolveClient.requestSolve(req) }
        XCTAssertEqual(out.message, SolveClient.Pooled.signedOut)
        XCTAssertEqual(upstream.requests.count, 1)
    }
}

/// A value set on one thread and read on another.
final class SolveBox<V>: @unchecked Sendable {
    private let lock = NSLock()
    private var held: V?
    var value: V? {
        get { lock.withLock { held } }
        set { lock.withLock { held = newValue } }
    }
}
