import SwiftUI
import XCTest
@testable import QuickWB

/// The top of a card, laid out at the widths a card has from the smallest window (with scroll bars that always show) to a
/// wide one.
@MainActor final class ShellCardTests: XCTestCase {
    private struct Line { let frame: CGRect, cut: Bool }
    private final class Found { var texts: [Line] = [] }

    /// The texts of a card in the order they stand in it, with where they are.
    private func texts(_ width: CGFloat, _ card: some View) async throws -> [Line] {
        let found = Found()
        let window = try await NSWindow.offscreen(width, 400, card.frame(width: width).overlayPreferenceValue(Text.LayoutKey.self) { all in
            GeometryReader { box in
                let _ = found.texts = all.map { text in
                    let at = box[text.origin], lines = text.layout.map(\.typographicBounds.rect)
                    return Line(frame: lines.dropFirst().reduce(lines.first ?? .zero) { $0.union($1) }.offsetBy(dx: at.x, dy: at.y), cut: text.layout.isTruncated)
                }
                SwiftUI.Color.clear
            }
        })
        // (They are gone with the view.)
        let texts = found.texts
        window.contentView = nil
        window.close()
        return texts
    }

    /// Whatever a status says, the button stays where it is, with all of its words, and the heading keeps its half.
    func testALongStatusGoesBelowTheButton() async throws {
        let description = "Requests made with a shared key go through this server, which counts what each one costs against the limits."
        func head(_ width: CGFloat, _ said: String) async throws -> [Line] {
            let status = Kit.Status()
            status.say(said, .ok, stay: true)
            return try await texts(width, Kit.Card(title: "Shared keys", description: description, flush: true) {} actions: {
                Kit.InlineStatus(status)
                Kit.Button("Share a key", icon: .plus, small: true) {}
            })
        }
        for width in [398, 500, 680] as [CGFloat] {
            let plain = try await head(width, "")
            guard plain.count == 3 else { return XCTFail("title, description and button expected: \(plain)") }
            for (said, beside) in [("Saved", true), ("“AI Research Solve Mode Key” is shared. The key cannot be shown again.", false), ("“\(String(repeating: "Verylongname", count: 6))” is on.", false)] {
                let what = "\(said) at \(width)", all = try await head(width, said)
                guard all.count == 4 else { return XCTFail("\(what): \(all)") }
                let (title, text, status, button) = (all[0].frame, all[1].frame, all[2].frame, all[3].frame)
                XCTAssertFalse(all.contains(where: \.cut), what)
                XCTAssertEqual(title.minY, plain[0].frame.minY, accuracy: 0.6, what)
                XCTAssertEqual(button.minX, plain[2].frame.minX, accuracy: 0.6, what)
                XCTAssertEqual(button.minY, plain[2].frame.minY, accuracy: 0.6, what)
                XCTAssertEqual(button.width, plain[2].frame.width, accuracy: 0.6, what)
                XCTAssertLessThanOrEqual(text.maxX, status.minX - 16, what)
                XCTAssertLessThanOrEqual(status.maxX, width - Theme.pad + 0.6, what)
                if beside {
                    XCTAssertEqual(status.midY, button.midY, accuracy: 2, what)
                    XCTAssertLessThan(status.maxX, button.minX, what)
                } else {
                    XCTAssertGreaterThan(status.minY, button.maxY, what)
                    XCTAssertGreaterThanOrEqual(status.minX, width / 2, what)
                    XCTAssertGreaterThan(status.width, (width / 2 - Theme.pad) * 0.6, "a column of single words: \(what)")
                }
            }
        }
    }

    /// Without a button a status stands beside the title, and wraps in its half.
    func testAStatusAlone() async throws {
        let status = Kit.Status()
        status.say("Not changed. The server could not be reached. Check your connection and try again.", .problem)
        let all = try await texts(398, Kit.Card(title: "AI tools", description: "A tool turned off here is off on the organization’s boards.") {} actions: { Kit.InlineStatus(status) })
        guard all.count == 3 else { return XCTFail("\(all)") }
        XCTAssertGreaterThanOrEqual(all[2].frame.minX, 398 / 2)
        XCTAssertLessThanOrEqual(all[1].frame.maxX, all[2].frame.minX - 16)
        XCTAssertEqual(all[2].frame.minY, all[0].frame.minY, accuracy: 4)
        XCTAssertFalse(all.contains(where: \.cut))
    }

    /// A title without a description leaves its half to the status: nothing below it moves while the status shows.
    func testAShortTitleLeavesItsRoom() async throws {
        let status = Kit.Status()
        status.say("Revoked Claude Code on my laptop", .ok, stay: true)
        let all = try await texts(560, Kit.Card(title: "Access tokens", flush: true) {} actions: {
            Kit.InlineStatus(status)
            Kit.Button("New token", icon: .plus, small: true) {}
        })
        guard all.count == 3 else { return XCTFail("\(all)") }
        XCTAssertEqual(all[1].frame.midY, all[2].frame.midY, accuracy: 2)
        XCTAssertLessThan(all[1].frame.maxX, all[2].frame.minX)
        XCTAssertGreaterThanOrEqual(all[1].frame.minX, all[0].frame.maxX + 16)
        XCTAssertFalse(all.contains(where: \.cut))
    }

    /// The button of a footer keeps all of its words beside an error.
    func testAFooterKeepsItsButton() async throws {
        let status = Kit.Status()
        status.say("Your role in this organization does not allow that.", .problem)
        let all = try await texts(399, Kit.Card(title: "Remove from the organization") { Kit.CardFooter(status) { Kit.Button("Remove from organization…", kind: .danger) {} } })
        guard all.count == 3 else { return XCTFail("\(all)") }
        XCTAssertFalse(all.contains(where: \.cut))
        XCTAssertLessThan(all[1].frame.maxX, all[2].frame.minX)
    }
}
