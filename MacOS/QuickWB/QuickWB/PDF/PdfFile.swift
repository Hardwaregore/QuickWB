import Foundation

/// The objects of a PDF file, for adding to it: the original bytes stay as they are, new and changed objects go after them,
/// followed by one new cross-reference table for everything.
final class PdfFile {
    /// The file, from "%PDF-" on.
    private let data: Data
    private enum Place {
        case offset(Int, generation: Int)
        /// Object `index` of the object stream with this number.
        case packed(stream: Int, index: Int)
    }
    private var places: [Int: Place] = [:]
    private(set) var trailer = PdfDict()
    /// Packed objects can only be found through a cross-reference stream.
    private var usesStreams = false
    private var unpacked: [Int: [Int: PdfObject]] = [:]
    /// Large objects that were read: hundreds of pages may share one.
    private var kept: [Int: PdfObject] = [:]
    /// How many streams of objects are being read, one for a number in another.
    private var nesting = 0
    /// New and changed objects, written out. The number after the last one used.
    private var added: [(number: Int, body: Data)] = []
    private var changed: [Int: PdfObject] = [:]
    private var next = 1

    /// More objects than any reader takes (Acrobat's limit).
    private static let maxObjects = 8_388_607

    /// What reading took so far: bytes looked at or unpacked, and for each object and each place about what it takes in memory.
    /// An ordinary file takes less than five for each of its bytes. In a crafted one every object may reach to its end, or a
    /// small stream hold a hundred million numbers. All of it is about a second, or 800 MB.
    private var work = 0
    private var maxWork: Int { min(512 << 20, 256 << 20 + 16 * data.count) }
    private static let objectWork = 64, placeWork = 32
    /// Nothing more is read then: what is known of the file may lack something.
    var isExhausted: Bool { work >= maxWork }

    /// So many parts of objects are copied once more, for one of many pages that may share them.
    func charge(_ parts: Int) throws {
        work += parts * Self.objectWork
        if isExhausted { throw PdfEditFailure.damaged }
    }

    private func read<T>(_ bytes: Data, _ at: Int, _ body: (inout PdfLexer) throws -> T) throws -> T {
        if isExhausted { throw PdfEditFailure.damaged }
        var lexer = PdfLexer(bytes, at, most: (maxWork - work) / Self.objectWork)
        let start = lexer.at
        // (Also what fails in the end.)
        defer { work += max(0, lexer.at - start) + lexer.made * Self.objectWork }
        return try body(&lexer)
    }

    init(_ file: Data) throws {
        // Junk before the header: offsets count from the header.
        guard let header = file.prefix(1 << 16).range(of: Data("%PDF-".utf8)) else { throw PdfEditFailure.damaged }
        data = Data(file[header.lowerBound...])
        do {
            try readTables()
            try check()
            guard trailer["Encrypt"] != nil || dict(dict(trailer["Root"])?["Pages"]) != nil else { throw PdfEditFailure.damaged }
        } catch {
            rebuild()
        }
        if trailer["Encrypt"] != nil { throw PdfEditFailure.encrypted }
        guard dict(dict(trailer["Root"])?["Pages"]) != nil else { throw PdfEditFailure.damaged }
        next = (places.keys.max() ?? 0) + 1
        guard next < Self.maxObjects - 1_000_000 else { throw PdfEditFailure.unsupported }
    }

    // MARK: Cross-reference tables

    private func readTables() throws {
        guard let mark = data.range(of: Data("startxref".utf8), options: .backwards) else { throw PdfEditFailure.damaged }
        var lexer = PdfLexer(data, mark.upperBound)
        guard var at = lexer.integer() else { throw PdfEditFailure.damaged }
        var seen = Set<Int>()
        var first = true
        var queue: [Int] = []
        while true {
            guard seen.insert(at).inserted, at < data.count, seen.count < 10000 else { break }
            let section = try readSection(at)
            if first {
                trailer = section
                first = false
            }
            // The stream beside a table comes before the table's predecessor, and has the objects that the table calls free.
            if let beside = section["XRefStm"]?.int, seen.insert(beside).inserted {
                usesStreams = true
                let hidden = newlyFree
                free.subtract(hidden)
                _ = try? readSection(beside)
                free.formUnion(hidden.filter { places[$0] == nil })
            }
            if let previous = section["Prev"]?.int { queue.append(previous) }
            guard let following = queue.popLast() else { break }
            at = following
        }
        if first { throw PdfEditFailure.damaged }
    }

    private func add(_ number: Int, _ place: Place?) {
        // The newest section comes first.
        guard number > 0, number < Self.maxObjects, places[number] == nil, !free.contains(number) else { return }
        work += Self.placeWork
        if let place { places[number] = place } else {
            free.insert(number)
            newlyFree.insert(number)
        }
    }
    private var free: Set<Int> = []
    /// Of the section read last.
    private var newlyFree: Set<Int> = []

    /// Reads a table or a cross-reference stream; returns its trailer.
    private func readSection(_ at: Int) throws -> PdfDict {
        newlyFree = []
        if let trailer = try read(data, at, { try self.table(&$0) }) { return trailer }
        guard let (_, object) = try? self.object(at: at), case .stream(let d, _) = object, d["Type"]?.isName("XRef") == true else { throw PdfEditFailure.damaged }
        let bytes = try decoded(object)
        guard let widths = d["W"]?.array?.map({ $0.int ?? -1 }), widths.count >= 3, widths.allSatisfy({ (0...8).contains($0) }) else { throw PdfEditFailure.damaged }
        let row = widths[0] + widths[1] + widths[2]
        guard row > 0 else { throw PdfEditFailure.damaged }
        usesStreams = true
        let index = d["Index"]?.array?.compactMap(\.int) ?? [0, d["Size"]?.int ?? 0]
        var p = 0
        func field(_ width: Int) -> Int {
            var n = 0
            for _ in 0..<width { n = (n & 0xFF_FFFF_FFFF_FFFF) << 8 | Int(bytes[p]); p += 1 }
            return n & Int.max
        }
        for pair in stride(from: 0, to: index.count - 1, by: 2) {
            guard index[pair] >= 0, index[pair] < Self.maxObjects else { break }
            var number = index[pair]
            let end = number + max(0, min(index[pair + 1], Self.maxObjects))
            while number < end, p + row <= bytes.count, !isExhausted {
                let kind = widths[0] == 0 ? 1 : field(widths[0])
                let a = field(widths[1])
                let b = field(widths[2])
                switch kind {
                case 0: add(number, nil)
                case 1: add(number, .offset(a, generation: b))
                case 2: add(number, .packed(stream: a, index: b))
                default: break
                }
                number += 1
            }
        }
        return d
    }

    /// The table at the lexer, if there is one; returns its trailer.
    private func table(_ lexer: inout PdfLexer) throws -> PdfDict? {
        guard lexer.keyword("xref") else { return nil }
        while true {
            if lexer.keyword("trailer") {
                guard case .dict(let d) = try lexer.object() else { throw PdfEditFailure.damaged }
                return d
            }
            guard let start = lexer.integer(), let count = lexer.integer(), count <= Self.maxObjects else { throw PdfEditFailure.damaged }
            for i in 0..<count {
                guard let offset = lexer.integer(), let generation = lexer.integer() else { throw PdfEditFailure.damaged }
                if lexer.keyword("n") { add(start + i, .offset(offset, generation: generation)) } else if lexer.keyword("f") { add(start + i, nil) } else {
                    throw PdfEditFailure.damaged
                }
            }
        }
    }

    /// Every entry has to lead to its object; the ones that do not are looked for in the file.
    private func check() throws {
        let bad = try places.filter { number, place in
            guard case .offset(let at, _) = place else { return false }
            return try at >= data.count || read(data, at) { $0.integer() != number || $0.integer() == nil || !$0.keyword("obj") }
        }
        if bad.isEmpty { return }
        let found = scan()
        for number in bad.keys { places[number] = found[number].map { .offset($0.at, generation: $0.generation) } }
    }

    /// Where every "12 0 obj" stands; the last one of a number counts.
    private func scan() -> [Int: (at: Int, generation: Int)] {
        var out: [Int: (at: Int, generation: Int)] = [:]
        let word = Data("obj".utf8)
        var from = 0
        while let hit = data.range(of: word, in: from..<data.count) {
            from = hit.upperBound
            // Backwards: "obj", space, generation, space, number. ("endobj" has no space.)
            var i = hit.lowerBound - 1
            func number() -> Int? {
                let end = i
                while i >= 0, PdfLexer.isSpace(data[i]) { i -= 1 }
                if i == end { return nil }
                var digits = 0, value = 0, scale = 1
                while i >= 0, (0x30...0x39).contains(data[i]), digits < 10 {
                    value += Int(data[i] - 0x30) * scale
                    scale *= 10
                    digits += 1
                    i -= 1
                }
                return digits > 0 ? value : nil
            }
            guard let generation = number(), let n = number(), n > 0, n < Self.maxObjects else { continue }
            out[n] = (i + 1, generation)
        }
        return out
    }

    /// The tables are of no use: finds the objects themselves.
    private func rebuild() {
        places = [:]
        free = []
        trailer = PdfDict()
        unpacked = [:]
        kept = [:]
        usesStreams = false
        let found = scan()
        for (number, place) in found { places[number] = .offset(place.at, generation: place.generation) }
        // Trailers, the last one first; what one of them lacks may be in another.
        var end = data.count
        while let mark = data.range(of: Data("trailer".utf8), options: .backwards, in: 0..<end) {
            end = mark.lowerBound
            guard case .dict(let d)? = try? read(data, mark.upperBound, { try $0.object() }) else { continue }
            for key in ["Root", "Info", "ID", "Encrypt"] where trailer[key] == nil { trailer[key] = d[key] }
        }
        for (number, place) in found.sorted(by: { $0.value.at < $1.value.at }) {
            guard let (_, object) = try? self.object(at: place.at), let d = object.dict else { continue }
            if d["Type"]?.isName("XRef") == true {
                for key in ["Root", "Info", "ID", "Encrypt"] { if let v = d[key] { trailer[key] = v } }
            } else if d["Type"]?.isName("Catalog") == true, trailer["Root"] == nil {
                trailer["Root"] = .ref(number, place.generation)
            } else if d["Type"]?.isName("ObjStm") == true {
                usesStreams = true
                for (i, inner) in ((try? packedNumbers(object)) ?? []).enumerated() where found[inner] == nil { places[inner] = .packed(stream: number, index: i) }
            }
        }
        if let root = dict(trailer["Root"]), root["Pages"] != nil { return }
        // The catalog may be packed itself.
        for number in places.keys.sorted() where dict(.ref(number, 0))?["Type"]?.isName("Catalog") == true { trailer["Root"] = .ref(number, 0) }
    }

    // MARK: Objects

    private func object(at: Int) throws -> (number: Int, object: PdfObject) {
        try read(data, at) { lexer in
            guard at >= 0, let number = lexer.integer(), lexer.integer() != nil, lexer.keyword("obj") else { throw PdfEditFailure.damaged }
            let object = try lexer.object()
            guard case .dict(let d) = object, lexer.keyword("stream") else { return (number, object) }
            // The line end after "stream".
            if lexer.peek == 0x0D { lexer.at += 1 }
            if lexer.peek == 0x0A { lexer.at += 1 }
            return (number, .stream(d, lexer.at))
        }
    }

    /// An object by its number; null when there is none.
    private func load(_ number: Int) -> PdfObject {
        if let object = changed[number] ?? kept[number] { return object }
        switch places[number] {
        case nil: return .null
        case .offset(let at, _)?:
            let before = work
            let object = (try? object(at: at))?.object ?? .null
            if work - before > 1 << 14 { kept[number] = object }
            return object
        case .packed(let stream, _)?:
            if let known = unpacked[stream] { return known[number] ?? .null }
            guard nesting < 4, case .offset(let at, _)? = places[stream], let (_, container) = try? object(at: at) else { return .null }
            // Nothing in it is known while it is read: its own length may be said to be in it.
            unpacked[stream] = [:]
            nesting += 1
            defer { nesting -= 1 }
            let all = (try? unpack(container)) ?? [:]
            unpacked[stream] = all
            return all[number] ?? .null
        }
    }

    /// What a reference stands for.
    func resolve(_ object: PdfObject?) -> PdfObject {
        var object = object ?? .null
        for _ in 0..<16 {
            guard case .ref(let n, _) = object else { return object }
            object = load(n)
        }
        return .null
    }
    func dict(_ object: PdfObject?) -> PdfDict? { resolve(object).dict }

    private func packedNumbers(_ stream: PdfObject) throws -> [Int] { try packedTable(stream).table.map(\.number) }

    private func packedTable(_ stream: PdfObject) throws -> (bytes: Data, table: [(number: Int, at: Int)]) {
        guard let d = stream.dict, let count = resolve(d["N"]).int, count >= 0, count < Self.maxObjects, let first = resolve(d["First"]).int else {
            throw PdfEditFailure.damaged
        }
        let bytes = try decoded(stream)
        return try read(bytes, 0) { lexer in
            var table: [(Int, Int)] = []
            for _ in 0..<count {
                guard let number = lexer.integer(), let offset = lexer.integer() else { break }
                table.append((number, first + offset))
            }
            return (bytes, table)
        }
    }

    private func unpack(_ stream: PdfObject) throws -> [Int: PdfObject] {
        let (bytes, table) = try packedTable(stream)
        var out: [Int: PdfObject] = [:]
        for (number, at) in table where at < bytes.count {
            out[number] = try? read(bytes, at) { try $0.object() }
        }
        return out
    }

    /// The decoded data of a stream of the kinds that hold objects.
    private func decoded(_ stream: PdfObject) throws -> Data {
        guard case .stream(let d, let at) = stream, at <= data.count else { throw PdfEditFailure.damaged }
        var end = -1
        if let length = resolve(d["Length"]).int, length >= 0, length <= data.count - at {
            if try read(data, at + length, { $0.keyword("endstream") }) { end = at + length }
        }
        if end < 0 {
            let mark = data.range(of: Data("endstream".utf8), in: at..<data.count)
            work += (mark?.upperBound ?? data.count) - at
            guard let mark else { throw PdfEditFailure.damaged }
            end = mark.lowerBound
        }
        work += end - at
        var bytes = Data(data[at..<end])
        let filter = resolve(d["Filter"])
        let filters = filter.array ?? (filter.isNull ? [] : [filter])
        let parms = resolve(d["DecodeParms"])
        for (i, f) in filters.enumerated() {
            let f = resolve(f)
            guard f.isName("FlateDecode") || f.isName("Fl") else { throw PdfEditFailure.unsupported }
            if isExhausted { throw PdfEditFailure.damaged }
            let limit = min(256 << 20, maxWork - work)
            guard let raw = Flate.inflated(bytes, limit: limit) else {
                // (There is no telling how much it was.)
                work += limit
                throw PdfEditFailure.damaged
            }
            work += raw.count
            bytes = raw
            if let p = parms.array.map({ i < $0.count ? dict($0[i]) : nil }) ?? parms.dict { bytes = try Self.unpredicted(bytes, self, p) }
        }
        return bytes
    }

    private static func unpredicted(_ bytes: Data, _ file: PdfFile, _ p: PdfDict) throws -> Data {
        let kind = file.resolve(p["Predictor"]).int ?? 1
        if kind <= 1 { return bytes }
        let colors = file.resolve(p["Colors"]).int ?? 1, bits = file.resolve(p["BitsPerComponent"]).int ?? 8
        let columns = file.resolve(p["Columns"]).int ?? 1
        guard kind >= 10, (1...32).contains(colors), (1...16).contains(bits), (1...1 << 20).contains(columns) else { throw PdfEditFailure.unsupported }
        let left = max(1, colors * bits / 8)
        let row = (colors * bits * columns + 7) / 8
        let source = [UInt8](bytes)
        var out: [UInt8] = []
        out.reserveCapacity(source.count)
        // (A line may say that it is a million times as long as what there is.)
        var above = [UInt8](repeating: 0, count: min(row, source.count))
        var p = 0
        while p < source.count {
            let filter = source[p]
            p += 1
            var line = [UInt8](repeating: 0, count: min(row, source.count - p))
            for i in line.indices {
                let a = i >= left ? Int(line[i - left]) : 0, b = Int(above[i]), c = i >= left ? Int(above[i - left]) : 0
                let predicted: Int
                switch filter {
                case 1: predicted = a
                case 2: predicted = b
                case 3: predicted = (a + b) / 2
                case 4:
                    let e = a + b - c
                    predicted = abs(e - a) <= abs(e - b) && abs(e - a) <= abs(e - c) ? a : abs(e - b) <= abs(e - c) ? b : c
                default: predicted = 0
                }
                line[i] = source[p + i] &+ UInt8(truncatingIfNeeded: predicted)
            }
            p += row
            out += line
            above = line
        }
        return Data(out)
    }

    // MARK: Changing it

    /// Adds an object; returns a reference to it.
    func add(_ object: PdfObject) -> PdfObject {
        let number = next
        next += 1
        set(number, object)
        return .ref(number, 0)
    }

    /// Adds a stream. `dict` without its Length.
    func add(_ dict: PdfDict, _ bytes: Data) -> PdfObject {
        let number = next
        next += 1
        var dict = dict
        dict["Length"] = .number(bytes.count)
        var body = Data()
        dict.write(to: &body)
        body.append(contentsOf: "\nstream\n".utf8)
        body.append(bytes)
        body.append(contentsOf: "\nendstream".utf8)
        added.append((number, body))
        return .ref(number, 0)
    }

    /// Replaces an object, or an earlier version of its replacement.
    func set(_ number: Int, _ object: PdfObject) { changed[number] = object }

    /// The file with everything that was added and changed.
    func write() -> Data {
        var out = data
        func text(_ s: String) { out.append(contentsOf: s.utf8) }
        text("\n")
        func generation(_ number: Int) -> Int { if case .offset(_, let g)? = places[number] { g } else { 0 } }
        var written = places
        func begin(_ number: Int) {
            let g = generation(number)
            written[number] = .offset(out.count, generation: g)
            text("\(number) \(g) obj\n")
        }
        for (number, body) in added {
            begin(number)
            out.append(body)
            text("\nendobj\n")
        }
        for number in changed.keys.sorted() {
            begin(number)
            changed[number]?.write(to: &out)
            text("\nendobj\n")
        }

        var last = trailer
        for key in ["Prev", "XRefStm", "Type", "W", "Index", "Length", "Filter", "DecodeParms", "DL", "F", "FFilter", "FDecodeParms"] { last[key] = nil }
        let start = out.count
        if usesStreams {
            // The cross-reference stream lists itself.
            let own = next
            written[own] = .offset(start, generation: 0)
            var rows = Data()
            var index: [PdfObject] = [.number(0), .number(1)]
            rows.append(contentsOf: [0, 0, 0, 0, 0, 0, 0xFF, 0xFF])
            for run in Self.runs(written.keys) {
                index += [.number(run.lowerBound), .number(run.count)]
                for number in run {
                    let kind: UInt8, a: Int, b: Int
                    switch written[number] {
                    case .offset(let at, let g)?: (kind, a, b) = (1, at, g)
                    case .packed(let stream, let i)?: (kind, a, b) = (2, stream, i)
                    case nil: (kind, a, b) = (0, 0, 65535)
                    }
                    rows.append(kind)
                    for shift in stride(from: 32, through: 0, by: -8) { rows.append(UInt8(truncatingIfNeeded: a >> shift)) }
                    rows.append(UInt8(truncatingIfNeeded: b >> 8))
                    rows.append(UInt8(truncatingIfNeeded: b))
                }
            }
            last["Type"] = .name("XRef")
            last["Size"] = .number(own + 1)
            last["W"] = .array([.number(1), .number(5), .number(2)])
            last["Index"] = .array(index)
            if let packed = try? Flate.deflated(rows) {
                last["Filter"] = .name("FlateDecode")
                rows = packed
            }
            last["Length"] = .number(rows.count)
            text("\(own) 0 obj\n")
            last.write(to: &out)
            text("\nstream\n")
            out.append(rows)
            text("\nendstream\nendobj\n")
        } else {
            text("xref\n0 1\n0000000000 65535 f \n")
            for run in Self.runs(written.keys) {
                text("\(run.lowerBound) \(run.count)\n")
                for number in run {
                    guard case .offset(let at, let g)? = written[number] else { continue }
                    text(Self.padded(at, 10) + " " + Self.padded(g, 5) + " n \n")
                }
            }
            last["Size"] = .number(next)
            text("trailer\n")
            last.write(to: &out)
            text("\n")
        }
        text("startxref\n\(start)\n%%EOF\n")
        return out
    }

    private static func padded(_ n: Int, _ width: Int) -> String {
        let s = String(n)
        return String(repeating: "0", count: max(0, width - s.count)) + s
    }

    /// Numbers in a row.
    private static func runs(_ numbers: some Sequence<Int>) -> [Range<Int>] {
        var out: [Range<Int>] = []
        for n in numbers.sorted() {
            if let last = out.last, last.upperBound == n { out[out.count - 1] = last.lowerBound..<(n + 1) } else { out.append(n..<(n + 1)) }
        }
        return out
    }
}

extension PdfObject {
    var isNull: Bool { if case .null = self { true } else { false } }
}
