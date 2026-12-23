import Foundation
import Observation

/// How this Mac's pen draws with the pencil tool, and what its buttons do (Settings > Pen). Kept with the other settings of this Mac; not part of a board.
@MainActor @Observable final class PenSettings {
    static let shared = PenSettings()
    static let key = "quickwb.pen"

    /// How hard to press for the chosen width.
    enum Response: String, CaseIterable, Sendable {
        case soft, normal, firm
        var mid: Double {
            switch self {
            case .soft: 0.28
            case .normal: 0.42
            case .firm: 0.58
            }
        }
    }

    /// What a side button of the pen does.
    enum ButtonAction: String, CaseIterable, Sendable {
        /// What the tablet's own settings say: a right click opens the menu.
        case system
        case erase, pan
        var override: PenOverride? {
            switch self {
            case .system: nil
            case .erase: .erase
            case .pan: .pan
            }
        }
    }

    struct Values: Equatable, Sendable {
        var pressure = true
        var response = Response.normal
        /// Shifts the response: -1 (lighter) ... 1 (firmer).
        var fine = 0.0
        var minFactor = 0.3
        var maxFactor = 1.9
        var tilt = true
        var tiltStrength = 0.6
        var lowerButton = ButtonAction.system
        var upperButton = ButtonAction.system
        /// The other end of the pen erases. Without it, an eraser that comes near is a held button (PenInput.override).
        var hasEraser = false

        init() {}

        /// Stored values are untrusted: anything unusable is the default.
        init(_ json: JSONValue?) {
            guard let json else { return }
            func number(_ key: String, _ range: ClosedRange<Double>, _ fallback: Double) -> Double {
                guard let n = json[key]?.doubleValue, n.isFinite else { return fallback }
                return min(range.upperBound, max(range.lowerBound, n))
            }
            // Before there was a pencil these two were about the pen tool, and off for whoever wanted its lines even. The pen's
            // are now, so that says nothing about the pencil.
            let forPencil = json["pencil"]?.boolValue == true
            if forPencil { pressure = json["pressure"]?.boolValue ?? pressure }
            response = json["response"]?.stringValue.flatMap(Response.init) ?? response
            fine = number("fine", -1...1, fine)
            minFactor = number("min", PenModel.minRange, minFactor)
            maxFactor = number("max", PenModel.maxRange, maxFactor)
            if forPencil { tilt = json["tilt"]?.boolValue ?? tilt }
            tiltStrength = number("tiltStrength", 0...1, tiltStrength)
            lowerButton = json["lowerButton"]?.stringValue.flatMap(ButtonAction.init) ?? lowerButton
            upperButton = json["upperButton"]?.stringValue.flatMap(ButtonAction.init) ?? upperButton
            hasEraser = json["hasEraser"]?.boolValue ?? hasEraser
        }

        var json: JSONValue {
            [
                "pencil": true, "pressure": .bool(pressure), "response": .string(response.rawValue), "fine": .number(fine), "min": .number(minFactor),
                "max": .number(maxFactor), "tilt": .bool(tilt), "tiltStrength": .number(tiltStrength),
                "lowerButton": .string(lowerButton.rawValue), "upperButton": .string(upperButton.rawValue),
                "hasEraser": .bool(hasEraser),
            ]
        }

        var model: PenModel {
            PenModel(
                pressure: pressure, mid: response.mid + fine * 0.1, minFactor: minFactor, maxFactor: maxFactor, tilt: tilt,
                tiltStrength: tiltStrength)
        }
    }

    var values: Values {
        didSet { if values != oldValue { LocalStorage.setJSON(values.json, Self.key) } }
    }

    init() { values = Values(LocalStorage.json(Self.key)) }

    var model: PenModel { values.model }

    func reset() { values = Values() }
}
