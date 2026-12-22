import Foundation

/// What carries the requests: URLSession in the app, a fake in tests. Both calls end early with an error when the
/// calling task is cancelled, and throw only when no (complete) answer came: a status such as 404 is an answer.
protocol HTTPTransport: Sendable {
    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse)
    /// Returns when the answer begins (URLSession: with the first byte of the body); `body` gives each piece the
    /// moment it arrives.
    func stream(for request: URLRequest) async throws -> HTTPStream
}

struct HTTPStream: Sendable {
    let response: HTTPURLResponse
    let body: AsyncThrowingStream<Data, Error>
    /// Lets go of the connection (a no-op once the body is done).
    let cancel: @Sendable () -> Void

    init(response: HTTPURLResponse, body: AsyncThrowingStream<Data, Error>, cancel: @escaping @Sendable () -> Void = {}) {
        self.response = response
        self.body = body
        self.cancel = cancel
    }

    /// The whole body, or its first pieces up to `limit` bytes.
    func collect(limit: Int = .max) async throws -> Data {
        var all = Data()
        let expected = response.expectedContentLength
        if expected > 0 { all.reserveCapacity(Int(min(expected, 128 * 1024 * 1024))) }
        for try await piece in body {
            all.append(piece)
            if all.count >= limit { break }
        }
        // A cancelled AsyncThrowingStream just ends: that is not the end of the body.
        try Task.checkCancellation()
        return all
    }
}

/// HTTPTransport over URLSession. Requests and long-lived streams have a session each, so an open stream never
/// takes one of the connections the requests share. Both use the same cookies; nothing is cached.
final class URLSessionTransport: HTTPTransport {
    /// The app's own: its session cookie is kept on disk and survives a restart.
    static let shared = URLSessionTransport(cookies: .shared)

    /// Where the session cookie lives.
    let cookies: HTTPCookieStorage
    private let requests: URLSession
    private let streams: URLSession
    private let delegate: SessionDelegate

    init(cookies: HTTPCookieStorage) {
        self.cookies = cookies
        delegate = SessionDelegate()
        requests = URLSessionTransport.session(cookies, delegate, connections: 6, idle: 15 * 60)
        streams = URLSessionTransport.session(cookies, delegate, connections: 64, idle: 24 * 60 * 60)
    }

    private static func session(_ cookies: HTTPCookieStorage, _ delegate: SessionDelegate, connections: Int, idle: TimeInterval) -> URLSession {
        let c = URLSessionConfiguration.default
        c.httpCookieStorage = cookies
        c.httpCookieAcceptPolicy = .always
        c.httpShouldSetCookies = true
        c.urlCache = nil
        c.requestCachePolicy = .reloadIgnoringLocalCacheData
        c.urlCredentialStorage = nil
        c.waitsForConnectivity = false
        c.httpMaximumConnectionsPerHost = connections
        // Wire has the time limits; these only have to be longer.
        c.timeoutIntervalForRequest = idle
        return URLSession(configuration: c, delegate: delegate, delegateQueue: nil)
    }

    /// A transport with cookies of its own, in memory only (a second account, tests).
    static func inMemory() -> URLSessionTransport {
        URLSessionTransport(cookies: URLSessionConfiguration.ephemeral.httpCookieStorage ?? HTTPCookieStorage())
    }

    /// Ends the transport: its sessions keep their delegate alive until then.
    func invalidate() {
        requests.invalidateAndCancel()
        streams.invalidateAndCancel()
    }

    /// A session cookie for the server at `base` is stored. It may have been ended on the server.
    func hasSession(for base: URL) -> Bool {
        (cookies.cookies(for: base) ?? []).contains { $0.name == Contract.sessionCookie && !$0.value.isEmpty }
    }

    /// Forgets the session cookie of the server at `base` without asking the server (Api.logout ends the session there).
    func clearSession(for base: URL) {
        for cookie in cookies.cookies(for: base) ?? [] where cookie.name == Contract.sessionCookie {
            cookies.deleteCookie(cookie)
        }
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let answer = try await exchange(request, on: requests)
        defer { answer.cancel() }
        return (try await answer.collect(), answer.response)
    }

    func stream(for request: URLRequest) async throws -> HTTPStream {
        try await exchange(request, on: streams)
    }

    private func exchange(_ request: URLRequest, on session: URLSession) async throws -> HTTPStream {
        do {
            return try await attempt(request, on: session)
        } catch is StaleConnection {
            // The kept-alive connection was closed by the server just as the request went out. Browsers send the
            // request again on a new connection, whatever its method; URLSession does so only for some.
            return try await attempt(request, on: session)
        }
    }

    private func attempt(_ request: URLRequest, on session: URLSession) async throws -> HTTPStream {
        try Task.checkCancellation()
        let task = session.dataTask(with: request)
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { head in
                delegate.start(task, head)
            }
        } onCancel: {
            task.cancel()
        }
    }
}

/// The request was lost on a connection that had been used before, before any answer.
private struct StaleConnection: Error {}

/// Delegate-based, because URLSession.AsyncBytes may hold small pieces back.
private final class SessionDelegate: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private final class Exchange {
        var head: CheckedContinuation<HTTPStream, Error>?
        var body: AsyncThrowingStream<Data, Error>.Continuation?
        var reused = false
        init(_ head: CheckedContinuation<HTTPStream, Error>) { self.head = head }
    }

    private let lock = NSLock()
    /// By task object (alive while it runs): the identifiers repeat between the two sessions.
    private var running: [ObjectIdentifier: Exchange] = [:]

    func start(_ task: URLSessionDataTask, _ head: CheckedContinuation<HTTPStream, Error>) {
        lock.withLock { running[ObjectIdentifier(task)] = Exchange(head) }
        task.resume()
    }

    private func exchange(_ task: URLSessionTask) -> Exchange? {
        lock.withLock { running[ObjectIdentifier(task)] }
    }

    func urlSession(
        _ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
        guard let e = exchange(dataTask), let head = e.head, let http = response as? HTTPURLResponse else {
            completionHandler(.cancel)
            return
        }
        e.head = nil
        let (body, feed) = AsyncThrowingStream<Data, Error>.makeStream()
        feed.onTermination = { _ in dataTask.cancel() }
        e.body = feed
        completionHandler(.allow)
        head.resume(returning: HTTPStream(response: http, body: body, cancel: { dataTask.cancel() }))
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        exchange(dataTask)?.body?.yield(data)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didFinishCollecting metrics: URLSessionTaskMetrics) {
        exchange(task)?.reused = metrics.transactionMetrics.last?.isReusedConnection ?? false
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let e = lock.withLock({ running.removeValue(forKey: ObjectIdentifier(task)) }) else { return }
        if let head = e.head {
            e.head = nil
            let lost = (error as? URLError)?.code == .networkConnectionLost && e.reused
            head.resume(throwing: lost ? StaleConnection() : error ?? URLError(.badServerResponse))
        } else if let error {
            e.body?.finish(throwing: error)
        } else {
            e.body?.finish()
        }
    }

    /// Redirects are followed within the server only: the headers of a request may carry a link token.
    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
    ) {
        let from = task.originalRequest?.url
        let to = request.url
        let same = from?.scheme == to?.scheme && from?.host() == to?.host() && from?.port == to?.port
        completionHandler(same ? request : nil)
    }
}
