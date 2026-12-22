import Foundation

/// Cuts a very long line of text into pieces that can be shaped one by one. In a line of more than some 10 000 UTF-16 units
/// CoreText stops shaping (Arabic letters stand unjoined, families of emoji fall apart), and with flags its time grows with the
/// square of the length.
enum LongLine {
    /// Lines up to this many UTF-16 units stay whole.
    static let most = 4096

    struct Piece: Equatable {
        let range: Range<Int>
        /// Inside of text that runs from right to left, all of the piece.
        var rightToLeft = false
    }

    /// The pieces of a line that runs from left to right, in the order they stand in from the left. Cut at spaces, or between
    /// whole characters where there are none; the pieces of a long stretch of Arabic or Hebrew stand the other way round.
    static func pieces(_ units: [UInt16], most: Int = LongLine.most) -> [Piece] {
        if units.count <= most { return [Piece(range: 0..<units.count)] }
        let backwards = stretches(units)
        var pieces: [Piece] = []
        var at = 0
        var next = 0
        for long in backwards.filter({ $0.count > most }) + [units.count..<units.count] {
            while at < long.lowerBound {
                var end = cut(units, at, long.lowerBound, most)
                // Not in the middle of a stretch.
                while next < backwards.count, backwards[next].upperBound <= end { next += 1 }
                if next < backwards.count, backwards[next].lowerBound < end {
                    end = backwards[next].lowerBound > at ? backwards[next].lowerBound : backwards[next].upperBound
                }
                pieces.append(Piece(range: at..<end))
                at = end
            }
            var parts: [Piece] = []
            while at < long.upperBound {
                // Spaces go in front: at the end of a line that runs from right to left they would hang out at its left.
                let end = cut(units, at, long.upperBound, most, before: true)
                parts.append(Piece(range: at..<end, rightToLeft: true))
                at = end
            }
            pieces.append(contentsOf: parts.reversed())
        }
        return pieces
    }

    /// Where a piece from `from` ends, `to` at the latest: after a space (or before it), if there is one.
    private static func cut(_ units: [UInt16], _ from: Int, _ to: Int, _ most: Int, before: Bool = false) -> Int {
        if to - from <= most { return to }
        let limit = from + most
        if let space = units[(from + max(1, most / 2))..<limit].lastIndex(of: 0x20) { return before ? space : space + 1 }
        // The last character may go on beyond the limit.
        let whole = limit - (String(decoding: units[from..<limit], as: UTF16.self).last?.utf16.count ?? 0)
        if whole > from { return whole }
        return UTF16.isLeadSurrogate(units[limit - 1]) && most > 1 ? limit - 1 : limit
    }

    /// The stretches that run from right to left in a line that runs from left to right: from a letter of such a script to the
    /// last one (or number) before a letter of another.
    private static func stretches(_ units: [UInt16]) -> [Range<Int>] {
        if !units.contains(where: { $0 >= 0x590 && isBackwards(UInt32($0)) || (0xD802...0xD803).contains($0) || (0xD83A...0xD83B).contains($0) }) { return [] }
        var out: [Range<Int>] = []
        var open: Range<Int>?
        var i = 0
        for scalar in String(decoding: units, as: UTF16.self).unicodeScalars {
            let end = i + (scalar.value > 0xFFFF ? 2 : 1)
            if isBackwards(scalar.value) {
                open = (open?.lowerBound ?? i)..<end
            } else if let o = open {
                if (0x30...0x39).contains(scalar.value) {
                    open = o.lowerBound..<end
                } else if scalar.properties.isAlphabetic || (0x1F1E6...0x1F1FF).contains(scalar.value) {
                    out.append(o)
                    open = nil
                }
            }
            i = end
        }
        return out + (open.map { [$0] } ?? [])
    }

    /// Letters, marks and digits of the scripts that run from right to left.
    private static func isBackwards(_ c: UInt32) -> Bool {
        switch c {
        case 0x590...0x8FF, 0xFB1D...0xFDFF, 0xFE70...0xFEFC, 0x10800...0x10FFF, 0x1E800...0x1EFFF, 0x200F, 0x202B, 0x202E, 0x2067: return true
        default: return false
        }
    }
}
