import Foundation

extension Error {
    /// For the log, which others on this Mac can read: what kind of error it is. Its text may name the user's files.
    var logged: String {
        if let failure = self as? ApiFailure { return "\(failure.status) \(failure.code)" }
        let e = self as NSError
        let cause = (e.userInfo[NSUnderlyingErrorKey] as? NSError).map { " (\($0.domain) \($0.code))" } ?? ""
        return "\(e.domain) \(e.code)" + cause
    }
}
