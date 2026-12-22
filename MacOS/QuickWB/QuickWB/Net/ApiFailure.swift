import Foundation

/// Every failure of a request (src/account/api-wire.ts). `status` 0 with code 'network' when no answer arrived
/// (offline, refused, timed out); 'bad_response' when a success answer is not what the contract says.
/// The one other error a request throws is CancellationError, when the calling task was cancelled.
struct ApiFailure: Error, Equatable, Sendable {
    let status: Int
    let code: String
    let message: String
    /// 409 'conflict': the version stored on the server.
    let version: Int?

    init(_ status: Int, _ code: String, _ message: String, _ version: Int? = nil) {
        self.status = status
        self.code = code
        self.message = message
        self.version = version
    }

    static func badResponse(_ status: Int) -> ApiFailure {
        ApiFailure(status, "bad_response", "The server sent an answer this app does not understand.")
    }

    static let network = ApiFailure(0, "network", "Cannot reach the server.")
}

extension ApiFailure: LocalizedError {
    var errorDescription: String? { Api.errorText(self) }
}
