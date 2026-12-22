import Foundation
import libxml2

/// Reads XML from other people, within limits. The parser is libxml2, as in browsers. (XMLDocument, which is built on it,
/// crashes on some malformed files and takes minutes for one attribute of more than 10 MB.)
///
/// It does what the document type tells it: a kilobyte of entities that stand for one another becomes gigabytes. So it never
/// gets to see the one of the file. SvgText puts in what the entities stand for and writes a document type of its own in
/// front, and a second one is an error. A file that SvgText misreads is drawn wrong at worst. The rest is counted by the
/// parser itself, not by something that only guesses what it will do.
enum SvgLimits {
    /// Drawings are a few dozen levels deep.
    static let maxDepth = 500
    /// Bytes that entities and defaults of attributes may add.
    static let maxGrowth = 10 << 20
    /// Bytes of memory, or about two seconds: four million elements, or one with thirty thousand attributes.
    static let maxCost = 1_000_000_000
    fileprivate static let nodeCost = 250, attributeCost = 240, referenceCost = 100

    /// What a drawing has used up, with the drawings embedded in it.
    struct Spent {
        fileprivate(set) var growth = 0
        fileprivate(set) var cost = 0
    }

    static func parse(_ data: Data, _ spent: inout Spent) -> SvgTree? {
        guard let body = utf8(data) else { return nil }
        let watch = Watch(spent)
        defer { spent = watch.spent }
        let text = body.withUnsafeBytes { raw in
            var text = SvgText(raw.bindMemory(to: UInt8.self), watch)
            return text.make() ? text.out : nil
        }
        guard let text, watch.allows(text), let size = Int32(exactly: text.count), let parser = xmlNewParserCtxt() else { return nil }
        defer { xmlFreeParserCtxt(parser) }
        parser.pointee._private = Unmanaged.passUnretained(watch).toOpaque()
        parser.pointee.sax.pointee.serror = { context, error in
            guard let context, let error, error.pointee.level.rawValue >= XML_ERR_ERROR.rawValue else { return }
            let parser = context.assumingMemoryBound(to: xmlParserCtxt.self)
            Watch.of(parser).failed = true
            // (It would go on, and find fault with all the rest.)
            if error.pointee.level == XML_ERR_FATAL { xmlStopParser(parser) }
        }
        parser.pointee.sax.pointee.startElementNs = { context, name, prefix, uri, namespaces, namespaceList, attributes, defaulted, attributeList in
            guard let context, let name else { return }
            let parser = context.assumingMemoryBound(to: xmlParserCtxt.self), watch = Watch.of(parser)
            guard watch.allows(parser, name, prefix, Int(namespaces) + Int(attributes)) else {
                watch.failed = true
                return xmlStopParser(parser)
            }
            xmlSAX2StartElementNs(context, name, prefix, uri, namespaces, namespaceList, attributes, defaulted, attributeList)
            // Written out again as it stands, which would be broken XML.
            var next = namespaces > 0 ? parser.pointee.node?.pointee.nsDef : nil
            while let namespace = next {
                if let address = namespace.pointee.href, strpbrk(UnsafeRawPointer(address).assumingMemoryBound(to: CChar.self), "&<\"") != nil,
                    let escaped = xmlEncodeSpecialChars(nil, address) {
                    namespace.pointee.href = UnsafePointer(escaped)
                    xmlFree(UnsafeMutableRawPointer(mutating: address))
                }
                next = namespace.pointee.next
            }
        }
        let options = XML_PARSE_NONET.rawValue | XML_PARSE_HUGE.rawValue | XML_PARSE_NOENT.rawValue | XML_PARSE_DTDATTR.rawValue
        let doc = text.withUnsafeBytes { xmlCtxtReadMemory(parser, $0.baseAddress?.assumingMemoryBound(to: CChar.self), size, nil, nil, Int32(options)) }
        guard let doc, let tree = SvgTree(doc), !watch.failed else { return nil }
        return tree
    }

    /// Counts for one file.
    fileprivate final class Watch {
        var spent: Spent
        var failed = false
        /// Bytes that the defaults of its attributes add to each element of a name.
        var declared: [[UInt8]: Int] = [:]

        init(_ spent: Spent) { self.spent = spent }
        static func of(_ parser: xmlParserCtxtPtr) -> Watch { Unmanaged<Watch>.fromOpaque(parser.pointee._private).takeUnretainedValue() }

        func costs(_ n: Int) -> Bool {
            spent.cost += n
            return spent.cost <= maxCost
        }
        func grows(_ n: Int) -> Bool {
            spent.growth += n
            return spent.growth <= maxGrowth
        }
        /// The parser compares each attribute with the others.
        private func cost(attributes n: Int) -> Int { n * (attributeCost + n) }

        /// Before it is parsed: every "<" counts as a tag, whatever it stands in, so there is no tag that this misses.
        func allows(_ text: [UInt8]) -> Bool {
            var total = 0, attributes = 0, inTag = false, quote: UInt8 = 0
            text.withUnsafeBufferPointer { text in
                for (i, c) in text.enumerated() {
                    if c == UInt8(ascii: "<") {
                        total += cost(attributes: attributes)
                        if i + 1 < text.count, text[i + 1] != UInt8(ascii: "/") { total += nodeCost }
                        (attributes, inTag, quote) = (0, true, 0)
                    } else if !inTag {
                        continue
                    } else if quote != 0 {
                        if c == quote { quote = 0 }
                    } else if c == UInt8(ascii: "\"") || c == UInt8(ascii: "'") {
                        quote = c
                    } else if c == UInt8(ascii: "=") {
                        attributes += 1
                    } else if c == UInt8(ascii: ">") {
                        inTag = false
                    }
                }
            }
            return costs(total + cost(attributes: attributes))
        }

        /// The start of an element. (Names are looked for in all namespaces that are in scope.)
        func allows(_ parser: xmlParserCtxtPtr, _ name: UnsafePointer<xmlChar>, _ prefix: UnsafePointer<xmlChar>?, _ attributes: Int) -> Bool {
            if failed || parser.pointee.nodeNr >= maxDepth || !costs((1 + attributes) * Int(parser.pointee.nsNr)) { return false }
            if declared.isEmpty { return true }
            func bytes(_ s: UnsafePointer<xmlChar>) -> [UInt8] { Array(UnsafeBufferPointer(start: s, count: Int(xmlStrlen(s)))) }
            guard let more = declared[(prefix.map { bytes($0) + [UInt8(ascii: ":")] } ?? []) + bytes(name)] else { return true }
            return grows(more) && costs(cost(attributes: attributes))
        }
    }

    fileprivate static func isSpace(_ c: UInt8) -> Bool { c == 0x20 || c == 0x09 || c == 0x0A || c == 0x0D }

    /// In UTF-8, whatever the file is in, and without its XML declaration. nil when there is no telling what it is in. What is
    /// wrong in its encoding becomes U+FFFD, as in browsers: one odd letter in a comment is no reason to show nothing.
    private static func utf8(_ data: Data) -> Data? {
        let head = [UInt8](data.prefix(4))
        func converted(_ data: Data, _ encoding: String.Encoding) -> Data? { String(data: data, encoding: encoding).map { Data($0.utf8) } }
        func repaired(_ data: Data) -> Data? {
            if String(validating: data, as: UTF8.self) != nil { return data }
            let text = Data(String(decoding: data, as: UTF8.self).utf8)
            return text.count - data.count <= maxGrowth ? text : nil
        }
        func repairedWide(_ data: Data, _ high: Int) -> Data {
            let units = data.withUnsafeBytes { raw in (0..<raw.count / 2).map { UInt16(raw[2 * $0 + high]) << 8 | UInt16(raw[2 * $0 + 1 - high]) } }
            return Data(String(decoding: units, as: UTF16.self).utf8)
        }
        let wide: String.Encoding? =
            head.starts(with: [0xFF, 0xFE]) || head.starts(with: [0xFE, 0xFF]) ? .utf16
            : head.starts(with: [0x3C, 0]) ? .utf16LittleEndian : head.starts(with: [0, 0x3C]) ? .utf16BigEndian : nil
        var text = wide.map { converted(data, $0) ?? repairedWide(data, head[0] == 0xFF || head[1] == 0 ? 1 : 0) } ?? data
        let marked = text.starts(with: [0xEF, 0xBB, 0xBF])
        if marked { text = text.dropFirst(3) }
        // (An encoding that writes "<" in another way, as EBCDIC does, is known to the parser by its first letters.)
        guard text.first(where: { !isSpace($0) }) == UInt8(ascii: "<") else { return nil }
        guard text.starts(with: "<?xml".utf8), let after = text.dropFirst(5).first, isSpace(after) else { return repaired(text) }

        guard let end = text.prefix(1024).range(of: Data("?>".utf8))?.upperBound else { return nil }
        let declaration = String(decoding: text[..<end], as: UTF8.self), rest = text[end...]
        let value = { (name: String, value: String) in "\(name)\\s*=\\s*(\"\(value)\"|'\(value)')" }
        let form = "^<\\?xml\\s+\(value("version", "1\\.[0-9]*"))(\\s+\(value("encoding", "[A-Za-z][A-Za-z0-9._-]*")))?(\\s+\(value("standalone", "(yes|no)")))?\\s*\\?>$"
        guard declaration.range(of: form, options: .regularExpression) != nil else { return nil }
        // The mark says more than the name, and what says UTF-16 in single bytes is wrong about itself.
        guard wide == nil, !marked, let named = declaration.range(of: value("encoding", "[^\"']*"), options: .regularExpression) else { return repaired(rest) }
        let name = declaration[named].dropLast().split(whereSeparator: { $0 == "\"" || $0 == "'" }).last.map { $0.lowercased() } ?? ""
        if ["utf-8", "utf8", "us-ascii", "ascii"].contains(name) || name.hasPrefix("utf-16") { return repaired(rest) }
        let known = CFStringConvertIANACharSetNameToEncoding(name as CFString)
        // (No browser reads UTF-7.)
        guard known != kCFStringEncodingInvalidId, known != CFStringEncodings.UTF7.rawValue else { return nil }
        return converted(rest, String.Encoding(rawValue: CFStringConvertEncodingToNSStringEncoding(known))) ?? repaired(rest)
    }
}

/// A document that was read, without its document type.
final class SvgTree {
    private let doc: xmlDocPtr
    let root: xmlNodePtr

    fileprivate init?(_ doc: xmlDocPtr) {
        guard let root = xmlDocGetRootElement(doc) else {
            xmlFreeDoc(doc)
            return nil
        }
        self.doc = doc
        self.root = root
        // What it says is in the elements by now.
        if let type = doc.pointee.intSubset {
            xmlUnlinkNode(UnsafeMutableRawPointer(type).assumingMemoryBound(to: xmlNode.self))
            xmlFreeDtd(type)
        }
    }
    deinit { xmlFreeDoc(doc) }

    /// Written out in UTF-8.
    var text: Data? {
        var bytes: UnsafeMutablePointer<xmlChar>?, size: Int32 = 0
        xmlDocDumpMemoryEnc(doc, &bytes, &size, "UTF-8")
        defer { bytes.map { xmlFree($0) } }
        return bytes.flatMap { size > 0 ? Data(bytes: $0, count: Int(size)) : nil }
    }
}

/// What the parser gets for a file.
private struct SvgText {
    private struct Entity {
        var text: [UInt8] = []
        /// As it is put into an attribute.
        var quoted: [UInt8] = []
        /// It is in another file, which is never read.
        var isElsewhere = false
    }

    private let bytes: UnsafeBufferPointer<UInt8>
    private let watch: SvgLimits.Watch
    private(set) var out = Array("<?xml version=\"1.0\"?><!DOCTYPE svg [".utf8)
    /// Everything before i has been looked at; everything before `copied` is in `out`, as far as it belongs there.
    private var i = 0, copied = 0
    private var entities: [[UInt8]: Entity] = [:]
    /// Defaults of attributes. The parser looks through them for each element.
    private var defaults = 0
    private static let maxDefaults = 100
    private static let predefined = Set(["amp", "lt", "gt", "quot", "apos"].map { Array($0.utf8) })
    /// What ends a name.
    private static let marks = (0..<256).map { "<>&%;\"'()[]|,#= \t\r\n".utf8.contains(UInt8($0)) }

    init(_ bytes: UnsafeBufferPointer<UInt8>, _ watch: SvgLimits.Watch) {
        self.bytes = bytes
        self.watch = watch
    }

    mutating func make() -> Bool {
        repeat { skipSpace() } while take("<!--") ? skip(past: "-->") : take("<?") && skip(past: "?>")
        let start = i
        if take("<!DOCTYPE"), !documentType() { return false }
        let end = i
        out += "]>".utf8
        (i, copied) = (0, 0)
        copy(to: start)
        (i, copied) = (end, end)
        if !entities.isEmpty, !content() { return false }
        copy(to: bytes.count)
        return true
    }

    // MARK: Pieces

    private mutating func copy(to end: Int) {
        out.append(contentsOf: UnsafeBufferPointer(rebasing: bytes[copied..<max(copied, end)]))
        copied = max(copied, end)
    }

    private mutating func skipSpace() { while i < bytes.count, SvgLimits.isSpace(bytes[i]) { i += 1 } }

    private mutating func take(_ word: StaticString) -> Bool {
        let n = word.utf8CodeUnitCount
        guard i + n <= bytes.count, memcmp(bytes.baseAddress! + i, word.utf8Start, n) == 0 else { return false }
        i += n
        return true
    }

    /// Goes on after the next `end`; to the end of the file when there is none.
    @discardableResult private mutating func skip(past end: StaticString) -> Bool {
        let n = end.utf8CodeUnitCount, hit = memmem(bytes.baseAddress! + i, bytes.count - i, end.utf8Start, n)
        i = hit.map { UnsafePointer($0.assumingMemoryBound(to: UInt8.self)) - bytes.baseAddress! + n } ?? bytes.count
        return hit != nil
    }

    private mutating func name() -> [UInt8]? {
        let start = i
        while i < bytes.count, !Self.marks[Int(bytes[i])] { i += 1 }
        return i > start ? Array(bytes[start..<i]) : nil
    }

    /// Where the text in quotes stands that comes next.
    private mutating func literal() -> Range<Int>? {
        skipSpace()
        guard i < bytes.count, bytes[i] == UInt8(ascii: "\"") || bytes[i] == UInt8(ascii: "'") else { return nil }
        let start = i + 1
        guard let end = bytes[start...].firstIndex(of: bytes[i]) else { return nil }
        i = end + 1
        return start..<end
    }

    // MARK: The document type

    private mutating func documentType() -> Bool {
        skipSpace()
        guard name() != nil, address() != nil else { return false }
        skipSpace()
        if take("[") {
            while true {
                skipSpace()
                if take("]") { break }
                // (Anything else is wrong, or a parameter entity: there is no telling what that declares.)
                guard take("<!--") ? skip(past: "-->") : take("<?") ? skip(past: "?>") : take("<!ENTITY") ? entity() : take("<!ATTLIST") ? attributes()
                    : (take("<!ELEMENT") || take("<!NOTATION")) && declaration()
                else { return false }
            }
            skipSpace()
        }
        return take(">")
    }

    /// SYSTEM "…" or PUBLIC "…" "…": whether it is there, nil when it is wrong.
    private mutating func address() -> Bool? {
        skipSpace()
        let isPublic = take("PUBLIC")
        if !isPublic, !take("SYSTEM") { return false }
        if isPublic, literal() == nil { return nil }
        return literal() == nil ? nil : true
    }

    /// One that says nothing about how the drawing looks.
    private mutating func declaration() -> Bool {
        while !take(">") {
            skipSpace()
            if i >= bytes.count { return false }
            if literal() == nil, bytes[i] != UInt8(ascii: ">") { i += 1 }
        }
        return true
    }

    private mutating func entity() -> Bool {
        skipSpace()
        guard let name = name(), watch.costs(2 * SvgLimits.nodeCost) else { return false }
        var entity = Entity()
        if let value = literal() {
            guard let text = replacement(bytes[value]) else { return false }
            entity.text = text
            entity.quoted = text.contains { $0 == UInt8(ascii: "\"") || $0 == UInt8(ascii: "'") }
                ? text.flatMap { $0 == UInt8(ascii: "\"") ? Array("&#34;".utf8) : $0 == UInt8(ascii: "'") ? Array("&#39;".utf8) : [$0] } : text
        } else {
            guard address() == true else { return false }
            skipSpace()
            if take("NDATA") {
                skipSpace()
                if self.name() == nil { return false }
            }
            entity.isElsewhere = true
        }
        // Declared twice, the first one counts.
        if entities[name] == nil { entities[name] = entity }
        skipSpace()
        return take(">")
    }

    /// What an entity with this value stands for. References in it to characters mean the character. One to another entity
    /// stays as it is, and is an error where this one is used: drawing programs write none.
    private func replacement(_ value: Slice<UnsafeBufferPointer<UInt8>>) -> [UInt8]? {
        var out: [UInt8] = []
        out.reserveCapacity(value.count)
        var k = value.startIndex
        while k < value.endIndex {
            let c = value[k]
            if c == UInt8(ascii: "%") { return nil }
            if c == UInt8(ascii: "&"), k + 1 < value.endIndex, value[k + 1] == UInt8(ascii: "#"), let end = value[k...].prefix(12).firstIndex(of: UInt8(ascii: ";")) {
                let digits = String(decoding: value[(k + 2)..<end], as: UTF8.self)
                guard let scalar = (digits.hasPrefix("x") ? UInt32(digits.dropFirst(), radix: 16) : UInt32(digits)).flatMap(Unicode.Scalar.init), scalar.value > 0
                else { return nil }
                out += String(scalar).utf8
                k = end + 1
            } else {
                out.append(c)
                k += 1
            }
        }
        return out
    }

    /// <!ATTLIST element attribute type default ...>: the parser gets the defaults.
    private mutating func attributes() -> Bool {
        skipSpace()
        guard let element = name() else { return false }
        while true {
            skipSpace()
            if take(">") { return true }
            guard let attribute = name() else { return false }
            // A word, a list, or both.
            skipSpace()
            let word = name() != nil
            skipSpace()
            if take("(") ? !skip(past: ")") : !word { return false }
            skipSpace()
            if take("#REQUIRED") || take("#IMPLIED") { continue }
            _ = take("#FIXED")
            guard let value = literal() else { return false }
            defaults += 1
            if defaults > Self.maxDefaults { return false }
            out += "<!ATTLIST ".utf8 + element + " ".utf8 + attribute + " CDATA ".utf8
            let after = i, before = out.count
            (i, copied) = (value.lowerBound, value.lowerBound - 1)
            while i < value.upperBound {
                if bytes[i] != UInt8(ascii: "&") { i += 1 } else if !reference(inTag: true) { return false }
            }
            copy(to: value.upperBound + 1)
            i = after
            watch.declared[element, default: 0] += attribute.count + out.count - before
            out += ">".utf8
        }
    }

    // MARK: The elements

    private mutating func content() -> Bool {
        var inTag = false, quote: UInt8 = 0
        while i < bytes.count {
            let c = bytes[i]
            if c == UInt8(ascii: "&") {
                if !reference(inTag: inTag) { return false }
            } else if inTag {
                i += 1
                if quote != 0 {
                    if c == quote { quote = 0 }
                } else if c == UInt8(ascii: "\"") || c == UInt8(ascii: "'") {
                    quote = c
                } else if c == UInt8(ascii: ">") {
                    inTag = false
                }
            } else if c != UInt8(ascii: "<") {
                i += 1
            } else if take("<!--") {
                skip(past: "-->")
            } else if take("<![CDATA[") {
                skip(past: "]]>")
            } else if take("<?") {
                skip(past: "?>")
            } else {
                i += 1
                inTag = true
            }
        }
        return true
    }

    /// At an "&": puts in what it stands for. What is not known stays as it is, for the parser to find fault with. (One that
    /// begins an element that it does not end is not noticed.)
    private mutating func reference(inTag: Bool) -> Bool {
        let start = i
        i += 1
        guard let name = name(), i < bytes.count, bytes[i] == UInt8(ascii: ";"), !Self.predefined.contains(name), let entity = entities[name] else { return true }
        i += 1
        if inTag && entity.isElsewhere { return false }
        let text = inTag ? entity.quoted : entity.text
        copy(to: start)
        out += text
        copied = i
        return watch.costs(SvgLimits.referenceCost) && watch.grows(text.count)
    }
}
