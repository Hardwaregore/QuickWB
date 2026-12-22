import Foundation

/// A map that iterates in insertion order, as JavaScript's does (the order of operations in a batch depends on it).
/// Setting a key again keeps its place; removing and adding it again puts it last.
struct OrderedMap<Value>: Sequence {
    private var keys: [String?] = []
    private var values: [Value?] = []
    private var at: [String: Int] = [:]

    init() {}

    var count: Int { at.count }
    var isEmpty: Bool { at.isEmpty }
    func has(_ key: String) -> Bool { at[key] != nil }

    subscript(key: String) -> Value? {
        get { at[key].flatMap { values[$0] } }
        set {
            if let i = at[key] {
                values[i] = newValue
                if newValue == nil {
                    keys[i] = nil
                    at[key] = nil
                }
            } else if let newValue {
                at[key] = keys.count
                keys.append(key)
                values.append(newValue)
            }
        }
    }

    func makeIterator() -> AnyIterator<(key: String, value: Value)> {
        var i = 0
        return AnyIterator {
            while i < keys.count {
                defer { i += 1 }
                if let key = keys[i], let value = values[i] { return (key, value) }
            }
            return nil
        }
    }
}

/// A set that iterates in insertion order.
struct OrderedIds: Sequence, Equatable, ExpressibleByArrayLiteral {
    private(set) var list: [String] = []
    private var known = Set<String>()

    init() {}
    init(_ ids: some Sequence<String>) { for id in ids { insert(id) } }
    init(arrayLiteral elements: String...) { self.init(elements) }

    var count: Int { list.count }
    var isEmpty: Bool { list.isEmpty }
    func has(_ id: String) -> Bool { !known.isEmpty && known.contains(id) }
    mutating func insert(_ id: String) { if known.insert(id).inserted { list.append(id) } }
    func makeIterator() -> IndexingIterator<[String]> { list.makeIterator() }
}
