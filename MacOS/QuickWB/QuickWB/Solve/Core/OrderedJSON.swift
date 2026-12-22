import Foundation

/// JSON whose members keep the order they were written in. A schema the model follows needs that: it answers in
/// the order of the properties, and the prompt holds the schema's text.
indirect enum OrderedJSON: Equatable, Sendable {
    struct Member: Equatable, Sendable {
        let key: String
        let value: OrderedJSON
    }

    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([OrderedJSON])
    case object([Member])

    /// The value of member `key`, nil when this is not an object or has none.
    subscript(key: String) -> OrderedJSON? {
        if case .object(let members) = self { return members.first { $0.key == key }?.value }
        return nil
    }

    /// The names of the members, in order.
    var keys: [String] { if case .object(let members) = self { return members.map(\.key) } else { return [] } }

    /// The same value without the order.
    var value: JSONValue {
        switch self {
        case .null: return .null
        case .bool(let v): return .bool(v)
        case .number(let v): return .number(v)
        case .string(let v): return .string(v)
        case .array(let items): return .array(items.map(\.value))
        case .object(let members): return .object(Dictionary(members.map { ($0.key, $0.value.value) }, uniquingKeysWith: { _, last in last }))
        }
    }

    /// JSON.stringify.
    var text: String {
        switch self {
        case .null, .bool, .number: return value.jsonString()
        case .string(let v): return SolveText.quoted(v)
        case .array(let items): return "[" + items.map(\.text).joined(separator: ",") + "]"
        case .object(let members): return "{" + members.map { "\(SolveText.quoted($0.key)):\($0.value.text)" }.joined(separator: ",") + "}"
        }
    }
}

extension OrderedJSON: ExpressibleByStringLiteral, ExpressibleByBooleanLiteral, ExpressibleByIntegerLiteral, ExpressibleByArrayLiteral,
    ExpressibleByDictionaryLiteral
{
    init(stringLiteral value: String) { self = .string(value) }
    init(booleanLiteral value: Bool) { self = .bool(value) }
    init(integerLiteral value: Int) { self = .number(Double(value)) }
    init(arrayLiteral elements: OrderedJSON...) { self = .array(elements) }
    init(dictionaryLiteral elements: (String, OrderedJSON)...) { self = .object(elements.map { Member(key: $0.0, value: $0.1) }) }
}
