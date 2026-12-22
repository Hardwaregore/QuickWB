import AppKit
import Network

/// Tells an open board when it is worth reaching for the server at once instead of at the next retry (the browser's
/// 'online' event): the Mac woke up, or the network came back or became another one. A connection made before that may
/// be dead without having ended. Also when the app goes out of sight, which is a good moment to save.
@MainActor final class ConnectionWatch {
    enum Event: Sendable {
        /// Reach the server now.
        case back
        /// The Mac goes to sleep, or the app is no longer the one in front.
        case away
    }

    static let shared = ConnectionWatch()

    /// The Mac has a way out to a network at all. (True until the system says otherwise.)
    private(set) var online = true

    private var listeners: [Int: @MainActor (Event) -> Void] = [:]
    private var next = 0
    private var monitor: NWPathMonitor?
    private var observers: [(center: NotificationCenter, token: any NSObjectProtocol)] = []
    private var known: Network?
    private var timer: Int?
    private let timers: any LiveTimers

    /// What a connection depends on.
    struct Network: Equatable, Sendable {
        var online: Bool
        var interfaces: [String] = []
        var gateways: [String] = []
    }

    /// Several changes come together when a network is joined: one reconnection for them.
    static let settleMs = 250.0

    private let system: Bool

    /// `system`: false listens to nothing by itself (tests).
    init(timers: any LiveTimers = SystemTimers.shared, system: Bool = true) {
        self.timers = timers
        self.system = system
    }

    /// Calls `listener` until the returned function is called.
    func listen(_ listener: @escaping @MainActor (Event) -> Void) -> @MainActor () -> Void {
        if listeners.isEmpty { start() }
        next += 1
        let id = next
        listeners[id] = listener
        return { [weak self] in
            guard let self, listeners.removeValue(forKey: id) != nil, listeners.isEmpty else { return }
            stop()
        }
    }

    private func start() {
        if !system { return }
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { path in
            let now = Network(
                online: path.status == .satisfied, interfaces: path.availableInterfaces.map(\.name), gateways: path.gateways.map { "\($0)" })
            Task { @MainActor [weak self] in self?.changed(now) }
        }
        monitor.start(queue: .global(qos: .utility))
        self.monitor = monitor
        observe(NSWorkspace.shared.notificationCenter, NSWorkspace.didWakeNotification) { $0.back() }
        observe(NSWorkspace.shared.notificationCenter, NSWorkspace.willSleepNotification) { $0.tell(.away) }
        observe(.default, NSApplication.didResignActiveNotification) { $0.tell(.away) }
    }

    private func stop() {
        monitor?.cancel()
        monitor = nil
        known = nil
        for observer in observers { observer.center.removeObserver(observer.token) }
        observers = []
        if let timer { timers.clearTimeout(timer) }
        timer = nil
    }

    private func observe(_ center: NotificationCenter, _ name: Notification.Name, _ body: @escaping @MainActor (ConnectionWatch) -> Void) {
        let token = center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { if let self { body(self) } }
        }
        observers.append((center, token))
    }

    /// The network is now this one.
    func changed(_ now: Network) {
        let before = known
        known = now
        online = now.online
        // The first report only says how things are.
        guard let before, before != now, now.online else { return }
        back()
    }

    func back() {
        if let timer { timers.clearTimeout(timer) }
        timer = timers.setTimeout({ [weak self] in
            self?.timer = nil
            self?.tell(.back)
        }, Self.settleMs)
    }

    func tell(_ event: Event) { for listener in listeners.values { listener(event) } }
}
