import AppKit

/// Reads pen data out of NSEvents, and knows which pens are near their tablet. One for the app: proximity events do not
/// belong to a window.
///
/// Only an event with tablet data is a pen's. A trackpad reports pressure too (Force Touch), but never tablet data.
@MainActor final class PenInput {
    static let shared = PenInput()

    /// Tilt 1 is the most a pen reports: 60 degrees for Wacom's.
    static let fullTilt = 60.0 * Double.pi / 180

    /// Which end of each pen is over its tablet, by device.
    private var near: [Int: NSEvent.PointingDeviceType] = [:]
    private var positions = PenPositions()
    private var monitors: [Any] = []
    private var listeners: [(id: Int, call: (Int) -> Void)] = []
    private var nextListener = 0

    var inProximity: Bool { !near.isEmpty }

    /// Follow proximity events, also while another app is in front. The canvas calls this.
    func start() {
        guard monitors.isEmpty else { return }
        // (Inside a mouse event it is one of ours: the global monitor can do without.)
        if let m = NSEvent.addLocalMonitorForEvents(matching: [.tabletProximity, .mouseMoved, .leftMouseDown, .leftMouseUp, .leftMouseDragged], handler: { [weak self] e in
            self?.proximity(e)
            return e
        }) { monitors.append(m) }
        if let m = NSEvent.addGlobalMonitorForEvents(matching: .tabletProximity, handler: { [weak self] e in self?.proximity(e) }) {
            monitors.append(m)
        }
    }

    /// Usually an event of its own; a driver may also send it inside a mouse event. Any other event does nothing here.
    func proximity(_ e: NSEvent) {
        guard e.type == .tabletProximity || (Self.mouseTypes.contains(e.type) && e.subtype == .tabletProximity) else { return }
        let device = e.deviceID
        positions.entered()
        if e.isEnteringProximity {
            near[device] = e.pointingDeviceType
        } else {
            near[device] = nil
            for l in listeners { l.call(device) }
        }
    }

    /// Called with the device whose pen left its tablet. Returns stop.
    func onLeave(_ call: @escaping (Int) -> Void) -> () -> Void {
        nextListener += 1
        let id = nextListener
        listeners.append((id, call))
        return { [weak self] in self?.listeners.removeAll { $0.id == id } }
    }

    // MARK: events

    private static let mouseTypes: Set<NSEvent.EventType> = [
        .leftMouseDown, .leftMouseUp, .leftMouseDragged, .rightMouseDown, .rightMouseUp, .rightMouseDragged, .otherMouseDown, .otherMouseUp,
        .otherMouseDragged, .mouseMoved,
    ]

    /// Does the event carry a pen's data? (A tablet's mouse is a mouse.)
    func isPen(_ e: NSEvent) -> Bool {
        guard e.type == .tabletPoint || (Self.mouseTypes.contains(e.type) && e.subtype == .tabletPoint) else { return false }
        return near[e.deviceID] != .cursor
    }

    /// Only for an event that isPen.
    func reading(_ e: NSEvent) -> PenReading {
        Self.reading(pressure: Self.pressure(e), tiltX: Double(e.tilt.x), tiltY: Double(e.tilt.y))
    }

    /// NSEvent.pressure of a mouse event knows only 256 steps; the tablet data behind it has all that the pen reports.
    private static func pressure(_ e: NSEvent) -> Double {
        let coarse = Double(e.pressure)
        guard e.type != .tabletPoint, let fine = e.cgEvent?.getDoubleValueField(.tabletEventPointPressure), abs(fine - coarse) < 0.02 else { return coarse }
        return fine
    }

    /// tiltX: 1 = leaning all the way to the right; tiltY: 1 = away from the user.
    static func reading(pressure: Double, tiltX: Double, tiltY: Double) -> PenReading {
        let x = tan(min(1, max(-1, tiltX.isFinite ? tiltX : 0)) * fullTilt)
        let y = -tan(min(1, max(-1, tiltY.isFinite ? tiltY : 0)) * fullTilt)
        return PenReading(pressure: min(1, max(0, pressure.isFinite ? pressure : 0)), lean: atan(hypot(x, y)), azimuth: x == 0 && y == 0 ? 0 : atan2(y, x))
    }

    /// The tablet says that the other end of the pen is over it.
    func isEraser(_ e: NSEvent) -> Bool { near[e.deviceID] == .eraser }

    /// The other end of the pen is an eraser; a side button does what the settings say.
    func override(_ e: NSEvent, _ settings: PenSettings.Values) -> PenOverride? {
        if isEraser(e) { return eraser(settings) }
        let mask = e.buttonMask
        if mask.contains(.penLowerSide), let o = settings.lowerButton.override { return o }
        if mask.contains(.penUpperSide), let o = settings.upperButton.override { return o }
        return nil
    }

    /// Pens like the Wacom One's have no eraser. When their upper button is already down as they come near, the tablet
    /// takes them for one, until they leave again: then it stands for what that button does. Letting go of the button does
    /// not show, so it pans only with the tip down.
    private func eraser(_ settings: PenSettings.Values) -> PenOverride {
        if settings.hasEraser { return .erase }
        switch settings.upperButton {
        case .erase: return .erase
        case .pan: return .hand
        case .system: return PenKeys.shared.pan ? .hand : .erase
        }
    }

    /// The tip is on the tablet. For the events of a click that is the click; else the pen says so itself.
    static func isDown(_ e: NSEvent) -> Bool {
        switch e.type {
        case .leftMouseDown, .leftMouseDragged: true
        case .leftMouseUp: false
        default: e.buttonMask.contains(.penTip) || e.pressure > 0
        }
    }

    /// Where the pen is on screen (AppKit's global coordinates), finer than whole points if the event is not.
    func location(_ e: NSEvent) -> NSPoint {
        let at = e.window.map { $0.convertPoint(toScreen: e.locationInWindow) } ?? e.locationInWindow
        return positions.refine(at, absoluteX: e.absoluteX, absoluteY: e.absoluteY)
    }
}

/// Pen positions between whole points. Tablets resolve far more than a screen, and events usually carry the fraction.
/// When a driver rounds them, the tablet's own coordinates give it back: how they map to the screen is learned from the
/// events themselves, and never moves a position by more than a point.
struct PenPositions: Sendable {
    /// One axis: the line through all reports so far (least squares).
    private struct Axis: Sendable {
        private var n = 0.0
        private var tablet = 0.0
        private var screen = 0.0
        private var spread = 0.0
        private var shared = 0.0
        private var from = Double.infinity
        private var to = -Double.infinity

        mutating func add(_ t: Double, _ s: Double) {
            n += 1
            let dt = t - tablet
            tablet += dt / n
            screen += (s - screen) / n
            spread += dt * (t - tablet)
            shared += dt * (s - screen)
            from = min(from, s)
            to = max(to, s)
        }

        /// Nil until the pen has been far enough apart to tell.
        func position(_ t: Double) -> Double? {
            guard n > 24, to - from >= 60, spread > 0 else { return nil }
            return screen + (t - tablet) * shared / spread
        }
    }

    private var x = Axis()
    private var y = Axis()
    /// Whole positions in a row, and those that do not fit what was learned.
    private var whole = 0
    private var odd = 0

    /// The pen came near again: maybe with another mapping.
    mutating func entered() { self = PenPositions() }

    mutating func refine(_ at: NSPoint, absoluteX: Int, absoluteY: Int) -> NSPoint {
        guard at.x == at.x.rounded(), at.y == at.y.rounded() else {
            whole = 0
            return at
        }
        whole += 1
        if absoluteX == 0, absoluteY == 0 { return at }
        x.add(Double(absoluteX), at.x)
        y.add(Double(absoluteY), at.y)
        guard whole > 12, let fx = x.position(Double(absoluteX)), let fy = y.position(Double(absoluteY)) else { return at }
        if abs(fx - at.x) <= 1, abs(fy - at.y) <= 1 {
            odd = 0
            return NSPoint(x: fx, y: fy)
        }
        odd += 1
        if odd > 12 { self = PenPositions() }
        return at
    }
}
