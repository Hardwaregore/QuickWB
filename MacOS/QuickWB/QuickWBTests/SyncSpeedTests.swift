import Foundation
import XCTest
@testable import QuickWB

/// What a board of 20 000 elements costs the live engine. The limits are loose (a debug build on a busy machine); the
/// times are printed.
@MainActor
final class SyncSpeedTests: XCTestCase {
    private let count = 20_000

    private func time(_ what: String, _ limitMs: Double, _ repeats: Int = 1, _ work: () -> Void) {
        let clock = ContinuousClock()
        let took = clock.measure { for _ in 0..<repeats { work() } } / repeats
        let ms = Double(took.components.attoseconds) / 1e15 + Double(took.components.seconds) * 1000
        print("sync speed: \(what): \(String(format: "%.3f", ms)) ms")
        XCTAssertLessThan(ms, limitMs, what)
    }

    private func settled(_ work: () async -> Void) async -> Double {
        let start = SystemTimers.now()
        await work()
        return SystemTimers.now() - start
    }

    func testABigBoardIsCheapWhenLittleChanges() async throws {
        let points: [Double] = (0..<60).map { Double($0) }
        let widths = [Double](repeating: 1.5, count: 30)
        let elements: [WBElement] = (0..<count).map { i in
            let content: ElementContent = i % 4 == 0 ? .path(points: points, highlighter: false, widths: widths) : .shape(.rect, text: "t\(i)")
            return WBElement(ElementData(id: "e\(i)", x: Double(i % 200) * 30, y: Double(i / 200) * 30, w: 20, h: 20, style: Build.style, content: content))
        }
        let list = ElementList(elements)
        time("diff, same list", 0.05, 100) { XCTAssertTrue(LiveDiff.diffLists(list, list) { _ in false }.isEmpty) }
        let copy = ElementList(elements)
        time("diff, same elements in another list", 60, 5) { XCTAssertTrue(LiveDiff.diffLists(list, copy) { _ in false }.isEmpty) }

        let server = FakeServer()
        server.addBoard("b1", elements.map(\.json), shared: true)
        let clock = VirtualClock()
        let alice = try await LiveTestClient("b1", server.api, clock) { $0.peer = "alice" }
        let bob = try await LiveTestClient("b1", server.api, clock) { $0.peer = "bob" }
        await settle()
        while await clock.fireNext() { await settle() }

        // A drag of one element, step by step: what each step costs in the store's notification.
        alice.store.setSelection(["e7"])
        var x = 0.0
        time("one step of a drag", 60, 20) {
            x += 1
            alice.store.updateElements([alice.store.elements.element("e7")!.with { $0.x = x }])
        }
        let sent = await settled { await clock.advance(200) }
        print("sync speed: sending it and applying it elsewhere: \(String(format: "%.1f", sent)) ms")
        alice.store.commit()
        while await clock.fireNext() { await settle() }
        XCTAssertEqual(bob.store.elements.element("e7")?.x, 20)

        // One remote change.
        let one = await settled {
            server.remoteOps("b1", [.set(id: "e9", props: ["x": 5], unset: [])])
            await settle()
            await clock.advance(50)
        }
        print("sync speed: a remote change in two windows: \(String(format: "%.1f", one)) ms")
        XCTAssertEqual(alice.store.elements.element("e9")?.x, 5)
        XCTAssertEqual(alice.sync.status, .saved)
        alice.sync.dispose()
        bob.sync.dispose()
    }
}
