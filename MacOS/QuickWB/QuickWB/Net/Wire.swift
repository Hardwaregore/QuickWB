import Foundation

/// The plumbing every part of the server client shares (src/account/api-wire.ts): building addresses, sending,
/// and the small validators that turn an answer into a contract shape.
///
/// Validation style, the same everywhere: the fields that identify a thing (ids, roles, the board's version)
/// must be right or the whole value is refused; cosmetic fields (names, sizes, times) fall back to a harmless
/// default; unknown fields are dropped.
struct Wire: Sendable {
    /// The app's address on the server ("https://host/" or "https://host/sub/"): paths are relative to it.
    let base: URL
    let transport: any HTTPTransport
    /// The share-link token sent in place of a session, or nil.
    let linkToken: String?

    init(base: URL, transport: any HTTPTransport, linkToken: String? = nil) {
        self.base = base
        self.transport = transport
        self.linkToken = linkToken.flatMap { $0.isEmpty ? nil : $0 }
    }

    static let timeoutMs = 20_000.0
    static let saveTimeoutMs = 90_000.0
    static let assetTimeoutMs = 10 * 60_000.0

    struct Answer: Sendable {
        let status: Int
        /// `.null` for a 204.
        let body: JSONValue
    }

    // MARK: Requests

    /// Absolute URL of `api/<path>`; the segments of `path` are already encoded (seg).
    func url(_ path: String) -> URL {
        URL(string: "api/" + path, relativeTo: base)?.absoluteURL ?? base
    }

    /// Headers: CSRF on everything but GET, the link token when there is one (`headers` may override it).
    func request(_ method: String, _ path: String, _ headers: [String: String] = [:], _ body: Data? = nil) throws -> URLRequest {
        var r = URLRequest(url: url(path), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 24 * 60 * 60)
        r.httpMethod = method
        var all: [String: String] = [:]
        if let linkToken { all[Contract.linkHeader] = linkToken }
        all.merge(headers) { _, new in new }
        if method != "GET" { all[Contract.csrfHeader] = "1" }
        for (name, value) in all {
            // What fetch refuses to send; a pasted token could hold anything.
            guard value.unicodeScalars.allSatisfy({ $0.value <= 0xFF && $0 != "\r" && $0 != "\n" && $0 != "\0" }) else {
                throw ApiFailure.network
            }
            r.setValue(value, forHTTPHeaderField: name)
        }
        r.httpBody = body
        return r
    }

    /// Starts a request and checks its status: a non-2xx answer becomes an ApiFailure from its ApiError body.
    /// The caller reads the body, and sets any time limit. Ends when the calling task is cancelled.
    func open(_ method: String, _ path: String, headers: [String: String] = [:], body: Data? = nil) async throws -> HTTPStream {
        let r = try request(method, path, headers, body)
        return try await Wire.failures {
            let s = try await transport.stream(for: r)
            let status = s.response.statusCode
            if (200...299).contains(status) { return s }
            defer { s.cancel() }
            throw Wire.failure(status, (try? await s.collect(limit: 1 << 20)) ?? Data())
        }
    }

    /// One request with its whole answer inside the time limit. Every failure is an ApiFailure.
    func send(
        _ method: String, _ path: String, headers: [String: String] = [:], body: Data? = nil, timeoutMs: Double = Wire.timeoutMs
    ) async throws -> (status: Int, data: Data) {
        let r = try request(method, path, headers, body)
        let transport = transport
        return try await Wire.failures {
            let (data, response) = try await Wire.limited(timeoutMs) { try await transport.data(for: r) }
            guard (200...299).contains(response.statusCode) else { throw Wire.failure(response.statusCode, data) }
            return (response.statusCode, data)
        }
    }

    /// A JSON request with a JSON or 204 answer.
    func json(
        _ method: String, _ path: String, _ body: JSONValue? = nil, timeoutMs: Double = Wire.timeoutMs, headers: [String: String] = [:]
    ) async throws -> Answer {
        let data: Data?
        if let body { data = await Wire.encode(body) } else { data = nil }
        return try await jsonData(method, path, data, timeoutMs: timeoutMs, headers: headers)
    }

    /// The same with a body that is JSON text already.
    func jsonData(
        _ method: String, _ path: String, _ body: Data?, timeoutMs: Double = Wire.timeoutMs, headers: [String: String] = [:]
    ) async throws -> Answer {
        var all = headers
        if body != nil, all["content-type"] == nil { all["content-type"] = "application/json" }
        let a = try await send(method, path, headers: all, body: body, timeoutMs: timeoutMs)
        if a.status == 204 { return Answer(status: a.status, body: .null) }
        guard let value = await Wire.decode(a.data) else { throw ApiFailure.badResponse(a.status) }
        return Answer(status: a.status, body: value)
    }

    /// Off the caller's actor: a board is megabytes of JSON.
    @concurrent static func decode(_ data: Data) async -> JSONValue? { try? JSONValue(parsing: data) }
    @concurrent private static func encode(_ value: JSONValue) async -> Data { value.data() }

    /// An ApiFailure stays, a cancelled caller gets CancellationError, anything else means no answer.
    private static func failures<T>(_ work: () async throws -> T) async throws -> T {
        do {
            return try await work()
        } catch {
            if Task.isCancelled { throw CancellationError() }
            throw error as? ApiFailure ?? .network
        }
    }

    private static func limited<T: Sendable>(_ ms: Double, _ work: @escaping @Sendable () async throws -> T) async throws -> T {
        try await withThrowingTaskGroup(of: T.self) { group in
            defer { group.cancelAll() }
            group.addTask { try await work() }
            group.addTask {
                try await Task.sleep(for: .milliseconds(ms))
                throw ApiFailure.network
            }
            guard let first = try await group.next() else { throw ApiFailure.network }
            return first
        }
    }

    static func failure(_ status: Int, _ body: Data) -> ApiFailure {
        var code = status == 401 ? "unauthenticated" : status == 404 ? "not_found" : "error"
        var message = ""
        var version: Int?
        // Not JSON (a proxy's error page): the status says enough.
        if let e = (try? JSONValue(parsing: body))?["error"]?.objectValue {
            if let v = e["code"]?.stringValue { code = v }
            if let v = e["message"]?.stringValue { message = cut(v, 300) }
            if e["version"]?.doubleValue != nil { version = int(e["version"]) }
        }
        return ApiFailure(status, code, message.isEmpty ? "The server answered \(status)." : message, version)
    }

    // MARK: Addresses

    /// `path` segment: always encoded (encodeURIComponent), so an id can never change the route.
    static func seg(_ s: String) -> String {
        if s == "." || s == ".." { return s.replacingOccurrences(of: ".", with: "%2E") }
        let hex = Array("0123456789ABCDEF".utf8)
        var out: [UInt8] = []
        out.reserveCapacity(s.utf8.count)
        for b in s.utf8 {
            switch b {
            case 0x30...0x39, 0x41...0x5A, 0x61...0x7A, 0x2D, 0x5F, 0x2E, 0x21, 0x7E, 0x2A, 0x27, 0x28, 0x29: out.append(b)
            default: out.append(contentsOf: [0x25, hex[Int(b >> 4)], hex[Int(b & 15)]])
            }
        }
        return String(decoding: out, as: UTF8.self)
    }

    // MARK: Validators

    /// The first `n` UTF-16 units.
    static func cut(_ s: String, _ n: Int) -> String {
        // Every character takes at least one byte: most strings are short enough without counting units.
        s.utf8.count <= n || s.utf16.count <= n ? s : String(decoding: s.utf16.prefix(n), as: UTF16.self)
    }

    /// A finite number, else `fallback`.
    static func num(_ v: JSONValue?, _ fallback: Double = 0) -> Double {
        guard case .number(let n)? = v, n.isFinite else { return fallback }
        return n
    }

    /// `num` as a count.
    static func int(_ v: JSONValue?, _ fallback: Int = 0) -> Int {
        guard case .number(let n)? = v, n.isFinite else { return fallback }
        return Int(min(max(n, -9_007_199_254_740_991), 9_007_199_254_740_991))
    }

    /// A safe integer >= 0 (sequence numbers), else nil.
    static func seq(_ v: JSONValue?) -> Int? {
        guard let n = v?.intValue, n >= 0, n <= 9_007_199_254_740_991 else { return nil }
        return n
    }

    static func str(_ v: JSONValue?, _ fallback: String = "") -> String { v?.stringValue ?? fallback }

    /// A non-empty string (ids, tokens), else nil.
    static func id(_ v: JSONValue?) -> String? {
        guard let s = v?.stringValue, !s.isEmpty, s.utf16.count <= 200 else { return nil }
        return s
    }

    static func oneOf<T: RawRepresentable>(_ v: JSONValue?, _ type: T.Type = T.self) -> T? where T.RawValue == String {
        v?.stringValue.flatMap(T.init(rawValue:))
    }

    /// The valid items of an array (invalid ones dropped), or nil when it is not an array.
    static func list<T>(_ v: JSONValue?, _ item: (JSONValue) -> T?) -> [T]? { v?.arrayValue?.compactMap(item) }

    /// The strings of an array that pass `ok` (an absent or broken list counts as empty).
    static func strings(_ v: JSONValue?, _ ok: (String) -> Bool = { _ in true }) -> [String] {
        (v?.arrayValue ?? []).compactMap { $0.stringValue }.filter(ok)
    }

    /// `value`, or a bad_response failure when it is nil.
    static func expect<T>(_ answer: Answer, _ value: T?) throws -> T {
        guard let value else { throw ApiFailure.badResponse(answer.status) }
        return value
    }

    /// The body as a record, or a bad_response failure.
    static func record(_ answer: Answer) throws -> JSONObject {
        try expect(answer, answer.body.objectValue)
    }

    static func toPublicUser(_ v: JSONValue?) -> PublicUser? {
        guard case .object(let o)? = v, let userId = id(o["id"]), let username = o["username"]?.stringValue, !username.isEmpty else {
            return nil
        }
        return PublicUser(id: userId, username: username, displayName: cut(str(o["displayName"]), 200), avatar: avatar(o["avatar"]))
    }

    static func avatar(_ v: JSONValue?) -> Int { max(0, v?.intValue ?? 0) }

    static func toUser(_ v: JSONValue?) -> User? {
        guard let u = toPublicUser(v) else { return nil }
        // Anything but a clear 'admin' is a plain user: the safe reading.
        return User(id: u.id, username: u.username, displayName: u.displayName, avatar: u.avatar, role: toRole(v?["role"]))
    }

    static func toRole(_ v: JSONValue?) -> UserRole { v?.stringValue == "admin" ? .admin : .user }

    private static func toAccessInfo(_ v: JSONValue?) -> BoardAccessInfo? {
        guard case .object(let o)? = v, let role = oneOf(o["role"], BoardRole.self), let via = oneOf(o["via"], BoardAccessInfo.Via.self) else {
            return nil
        }
        // Only an explicit true grants managing: the safe reading of a broken answer.
        return BoardAccessInfo(role: role, manage: o["manage"] == .bool(true), via: via)
    }

    static func toOrgRef(_ v: JSONValue?) -> OrgRef? {
        guard case .object(let o)? = v, let orgId = id(o["id"]) else { return nil }
        return OrgRef(id: orgId, name: str(o["name"], "Organization"))
    }

    /// A name as it may be shown: text-direction controls go; controls and line breaks become spaces.
    static func plainName(_ name: String) -> String {
        guard Contract.hasNameControl(name) else { return name }
        var out = String.UnicodeScalarView()
        for c in name.unicodeScalars where !Contract.isBidiControl(c) { out.append(Contract.isLineControl(c) ? " " : c) }
        return String(out)
    }

    static func toMeta(_ v: JSONValue?) -> BoardMeta? {
        guard case .object(let o)? = v, let boardId = id(o["id"]), let version = o["version"]?.doubleValue, version.isFinite,
            let access = toAccessInfo(o["access"]), let owner = toPublicUser(o["owner"]), let shared = o["shared"]?.boolValue
        else { return nil }
        var org: OrgRef?
        if let raw = o["org"], !raw.isNull {
            org = toOrgRef(raw)
            if org == nil { return nil }
        }
        return BoardMeta(
            id: boardId, name: o["name"]?.stringValue.map(plainName) ?? "Board", updatedAt: num(o["updatedAt"]), version: int(o["version"]),
            access: access, owner: owner, org: org, shared: shared,
            // An older server has no word for it: there, live meant other people.
            withOthers: o["withOthers"]?.boolValue ?? shared)
    }

    /// The known AI tools in a list, in the contract's order, without repeats.
    static func toAiTools(_ v: JSONValue?) -> [AiTool] {
        let named = Set(strings(v))
        return AiTool.allCases.filter { named.contains($0.rawValue) }
    }

    /// A mime type that is safe to use as a header value.
    static func safeMime(_ value: String?) -> String {
        guard let value else { return "application/octet-stream" }
        let parts = value.utf8.split(separator: 0x2F, omittingEmptySubsequences: false)
        let ok = parts.count == 2 && parts.allSatisfy { part in
            (1...100).contains(part.count) && part.allSatisfy { Contract.isWordByte($0) || $0 == 0x2E || $0 == 0x2B }
        }
        return ok ? value : "application/octet-stream"
    }
}
