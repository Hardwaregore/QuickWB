import Foundation
import XCTest
@testable import QuickWB

/// Convergence of LiveSync (tests/livesyncconverge.test.ts): several windows, each a real Store + LiveSync, edit one
/// board in the fake room while a seeded scheduler interleaves everything that can happen on a network: requests and
/// answers delayed and reordered between clients, answers and requests lost, stream events held, connections reset, the
/// server restarted (continuing its epoch, with a new one, or losing what it had not saved), and the room saving at
/// random moments.
///
/// After quiescence every window's store and the room hold the same elements in the same order, nothing is left unsaved,
/// and no window ever sent an operation for a change it did not make (checked on every posted batch).
///
/// LIVESYNC_SEEDS, LIVESYNC_STEPS and LIVESYNC_FIRST for longer runs by hand.
@MainActor
final class SyncConvergeTests: XCTestCase {
    func testConverges() async throws {
        func number(_ name: String, _ fallback: Int) -> Int { ProcessInfo.processInfo.environment[name].flatMap(Int.init) ?? fallback }
        let seeds = number("LIVESYNC_SEEDS", 150)
        let first = number("LIVESYNC_FIRST", 1)
        let steps = number("LIVESYNC_STEPS", 160)
        var failed: [String] = []
        var totals = LiveSim.Stats()
        for seed in first..<first + seeds {
            let sim = LiveSim(UInt32(truncatingIfNeeded: seed))
            try await sim.start()
            await sim.run(steps)
            let problems = sim.problems + (await sim.quiesce() ? sim.differences() : ["never went quiet: \(sim.describe())"])
            if !problems.isEmpty { failed.append("seed \(seed): \(problems.prefix(3).joined(separator: " | "))") }
            totals.add(sim.stats)
            sim.dispose()
        }
        XCTAssertTrue(failed.isEmpty, "\(failed.count) of \(seeds) failed:\n\(failed.prefix(5).joined(separator: "\n"))")
        // The runs exercised what they are meant to.
        XCTAssertGreaterThan(totals.batches, seeds * 5)
        XCTAssertGreaterThan(totals.restarts, seeds / 3)
        XCTAssertGreaterThan(totals.lost, seeds / 2)
        print("converged: \(seeds - failed.count) of \(seeds) seeds, \(totals)")
    }
}

/// Mulberry32, as Tools/golden/lib.mjs.
final class SeededRandom {
    private var a: UInt32
    init(_ seed: UInt32) { a = seed }
    func next() -> Double {
        a &+= 0x6d2b_79f5
        var t = a
        t = (t ^ (t >> 15)) &* (t | 1)
        t ^= t &+ ((t ^ (t >> 7)) &* (t | 61))
        return Double(t ^ (t >> 14)) / 4_294_967_296
    }
    func int(_ n: Int) -> Int { Int(next() * Double(n)) }
    func pick<T>(_ list: some RandomAccessCollection<T>) -> T { list[list.index(list.startIndex, offsetBy: int(list.count))] }
}

@MainActor
private final class LiveSim {
    struct Stats { 
        var batches = 0
        var resyncs = 0
        var restarts = 0
        var lost = 0
        mutating func add(_ o: Stats) {
            batches += o.batches
            resyncs += o.resyncs
            restarts += o.restarts
            lost += o.lost
        }
    }

    final class NetItem {
        let call: @MainActor () async throws -> any Sendable
        let resume: (Result<any Sendable, Error>) -> Void
        var answer: Result<any Sendable, Error>?
        init(_ call: @escaping @MainActor () async throws -> any Sendable, _ resume: @escaping (Result<any Sendable, Error>) -> Void) {
            self.call = call
            self.resume = resume
        }
    }

    /// What one window did itself: the only things it may ever send.
    struct Touched {
        var created = Set<String>()
        var deleted = Set<String>()
        var fields: [String: Set<String>] = [:]
        var reordered = false

        /// What a local edit changed, by the group rule (the sender sends those).
        mutating func changed(_ before: WBElement, _ after: WBElement) {
            switch LiveDiff.changedFields(before, after) {
            case .none: break
            case .type: created.insert(after.id)
            case .fields(let f):
                fields[after.id, default: []].formUnion(f)
                // Typing changes w / h with the text; a later edit can take the text back and leave only the size
                // changed, which goes out with all of the geometry. Points of another number take widths away, somebody
                // else's too.
                if f.contains("points") { fields[after.id, default: []].insert("widths") }
                if f.contains("text"), before.w != after.w || before.h != after.h { fields[after.id, default: []].formUnion(LiveDiff.geometry) }
            }
        }

        func bad(_ op: LiveOp) -> String? {
            switch op {
            case .put, .del: return created.contains(op.id) || deleted.contains(op.id) ? nil : "never created or deleted it"
            case .move: return reordered ? nil : "never reordered anything"
            case .set(let id, let props, let unset):
                guard let mine = fields[id] else { return "never changed it" }
                for (k, v) in props {
                    if k == "style" {
                        for sk in (v.objectValue ?? [:]).keys where !mine.contains("style.\(sk)") { return "never changed style.\(sk)" }
                    } else if !mine.contains(k) {
                        return "never changed \(k)"
                    }
                }
                return (unset ?? []).first { !mine.contains($0) }.map { "never removed \($0)" }
            }
        }
    }

    final class Tab {
        let n: Int
        let c: LiveTestClient
        var touched = Touched()
        var gesture: (text: Bool, id: String, steps: Int)?
        var made = 0
        init(_ n: Int, _ c: LiveTestClient) {
            self.n = n
            self.c = c
        }
    }

    let server = FakeServer()
    let clock = VirtualClock()
    let random: SeededRandom
    var items: [NetItem] = []
    var tabs: [Tab] = []
    var problems: [String] = []
    var stats = Stats()
    var auto = true
    /// Chance that a delivered request or its answer is lost.
    let loss = 0.04

    init(_ seed: UInt32) {
        random = SeededRandom(seed)
        server.addBoard("b1", [], shared: true)
        server.holdStreams = true
    }

    func start() async throws {
        server.liveAutoSave = random.next() < 0.6
        server.liveLogLimit = random.next() < 0.3 ? 3 : 1000
        for n in 0..<2 + random.int(2) {
            let api = server.client()
            api.wrap = { [weak self] name, call in try await self!.request(n, name, call) }
            api.onBatch = { [weak self] in self?.check(n, $0) }
            var ids = 0
            let random = random
            let c = try await LiveTestClient("b1", api, clock) {
                $0.peer = "tab\(n)"
                $0.newId = {
                    ids += 1
                    return "t\(n)x\(ids)"
                }
                $0.random = random.next
                $0.delay = { 20 + Double(random.int(60)) }
            }
            tabs.append(Tab(n, c))
        }
        // Let the streams come up before the chaos starts.
        await settle()
        for s in server.open("b1") { s.deliver() }
        await settle()
        auto = false
    }

    // MARK: The network

    private func request(_ n: Int, _ name: String, _ call: @escaping @MainActor () async throws -> any Sendable) async throws -> any Sendable {
        if name == "GET boards/b1", tabs.count > n { stats.resyncs += 1 }
        if auto { return try await call() }
        return try await withCheckedThrowingContinuation { c in items.append(NetItem(call) { c.resume(with: $0) }) }
    }

    private func deliver(_ item: NetItem, _ lossy: Bool) async {
        items.removeAll { $0 === item }
        if lossy, random.next() < loss {
            stats.lost += 1
            return item.resume(.failure(ApiFailure.network))
        }
        if let answer = item.answer { return item.resume(answer) }
        do { item.answer = .success(try await item.call()) } catch { item.answer = .failure(error) }
        items.append(item)
    }

    /// Every posted batch: an op for something this window did not change is a bug.
    private func check(_ n: Int, _ batch: LiveBatch) {
        stats.batches += 1
        guard tabs.count > n else { return }
        for op in batch.ops {
            if let bad = tabs[n].touched.bad(op) { problems.append("tab\(n) sent \(op.json.jsonString().prefix(200)): \(bad)") }
        }
    }

    // MARK: Local edits

    private static let colors = ["#ff0000", "#00aa00", "#0000ff", "#888888", "ink"]
    private static let words = ["x", "hello", "f(x)", "note", "ab", "quite a long line"]

    private func widths(_ n: Int) -> [Double] { (0..<n).map { _ in (random.next() * 300 + 20).rounded() / 100 } }

    private func edit(_ tab: Tab) {
        if tab.gesture != nil { return continueGesture(tab) }
        let s = tab.c.store
        let els = s.elements
        let r = random.next()
        if r < 0.2 || els.isEmpty {
            tab.made += 1
            let id = "c\(tab.n)-\(tab.made)"
            let x = (random.next() * 500).rounded()
            let kind = random.next()
            var data = ElementData(id: id, x: x, y: 10, w: 40, h: 30, style: Build.style, content: .shape(.rect, text: ""))
            if kind >= 0.7 {
                data.content = .path(points: [0, 0, 5, 5, 10, 10], highlighter: false, widths: random.next() < 0.5 ? widths(3) : nil)
            } else if kind >= 0.4 {
                data.content = .text("ab")
            }
            s.addElements([WBElement(data)])
            s.commit()
            tab.touched.created.insert(id)
            return
        }
        let el = random.pick(els.items)
        func update(_ change: (inout ElementData) -> Void) {
            let next = el.with(change)
            s.updateElements([next])
            s.commit()
            tab.touched.changed(el, next)
        }
        if r < 0.33 {
            update {
                $0.x += (random.next() * 40 - 20).rounded()
                $0.y += 1
            }
        } else if r < 0.35 {
            update { $0.group = random.next() < 0.3 ? nil : random.pick(["g1", "g2"]) }
        } else if r < 0.47 {
            update {
                $0.style.stroke = random.pick(Self.colors)
                if random.next() < 0.5 { $0.style.strokeWidth = 1 + Double(random.int(6)) }
                if random.next() < 0.3, el.type == .rect { $0.style.cornerRadius = random.next() < 0.5 ? nil : 0.25 }
            }
        } else if r < 0.57 {
            if case .path(let old, let highlighter, _) = el.data.content {
                // Other widths, none, or a stroke of another number of points (with or without widths).
                let n = random.next() < 0.5 ? old.count / 2 : 2 + random.int(3)
                let points = n * 2 == old.count ? old : (0..<n * 2).map(Double.init)
                let w = random.next() < 0.7 ? widths(n) : nil
                return update { $0.content = .path(points: points, highlighter: highlighter, widths: w) }
            }
            retext(el, random.pick(Self.words), 5, update)
        } else if r < 0.65 {
            let from = els.firstIndex { $0 === el }!
            let to = random.int(els.count)
            if from == to { return }
            var next = els.items
            next.insert(next.remove(at: from), at: to)
            s.setElements(next)
            s.commit()
            tab.touched.reordered = true
        } else if r < 0.73 {
            s.removeElements([el.id])
            s.commit()
            tab.touched.deleted.insert(el.id)
        } else if r < 0.81 {
            s.undo()
        } else if r < 0.86 {
            s.redo()
        } else if r < 0.94 {
            tab.gesture = (false, el.id, 1 + random.int(4))
            s.setSelection([el.id])
        } else if el.type != .path {
            tab.gesture = (true, el.id, 1 + random.int(4))
            s.setEditing(el.id)
        }
    }

    private func retext(_ el: WBElement, _ value: String, _ more: Double, _ update: ((inout ElementData) -> Void) -> Void) {
        update {
            $0.w = Double(value.utf16.count) * 10 + more
            if case .shape(let kind, _) = $0.content { $0.content = .shape(kind, text: value) } else { $0.content = .text(value) }
        }
    }

    private func continueGesture(_ tab: Tab) {
        let s = tab.c.store
        guard var g = tab.gesture, let el = s.elements.element(g.id), g.steps > 0 else { return endGesture(tab, random.next() < 0.8) }
        g.steps -= 1
        tab.gesture = g
        func update(_ change: (inout ElementData) -> Void) {
            let next = el.with(change)
            s.updateElements([next])
            tab.touched.changed(el, next)
        }
        if g.text {
            retext(el, (el.text ?? "") + "k", 0, update)
        } else {
            update {
                $0.x += 3
                $0.y += 2
            }
        }
    }

    private func endGesture(_ tab: Tab, _ commit: Bool) {
        let s = tab.c.store
        if commit { s.commit() } else { s.rollback() }
        if tab.gesture?.text == true { s.setEditing(nil) }
        s.setSelection([String]())
        tab.gesture = nil
    }

    // MARK: The scheduler

    func run(_ steps: Int) async {
        for _ in 0..<steps {
            let r = random.next()
            let streams = server.open("b1").filter { !$0.pending.isEmpty }
            if r < 0.22 {
                edit(random.pick(tabs))
            } else if r < 0.62, !items.isEmpty {
                await deliver(random.pick(items), true)
            } else if r < 0.9, !streams.isEmpty {
                random.pick(streams).deliver(1 + random.int(3))
            } else if r < 0.96 {
                await clock.fireNext()
            } else if r < 0.975 {
                let open = server.open("b1")
                if !open.isEmpty { random.pick(open).error() }
            } else if r < 0.985, !server.liveAutoSave {
                server.saveRoom("b1")
            } else if r < 0.99 {
                stats.restarts += 1
                server.restartRoom("b1", random.pick(FakeServer.Restart.allCases))
            }
            await settle(1)
        }
    }

    /// Ends every gesture and lets everything settle, without losses.
    func quiesce() async -> Bool {
        for tab in tabs where tab.gesture != nil { endGesture(tab, true) }
        for _ in 0..<3000 {
            var moved = false
            while let item = items.first {
                moved = true
                await deliver(item, false)
            }
            for s in server.open("b1") where s.deliver() > 0 { moved = true }
            await settle(2)
            if moved || !items.isEmpty { continue }
            // The room saves what it has not stored yet (only then: saving again would never let the timers run).
            let board = server.boards["b1"]!
            if !server.liveAutoSave, board.room != nil, board.seq > board.savedSeq {
                server.saveRoom("b1")
                if server.open("b1").contains(where: { !$0.pending.isEmpty }) { continue }
            }
            if clock.nextAt == nil { return true }
            await clock.fireNext()
        }
        return false
    }

    /// What differs between the room and the windows (empty when they agree).
    func differences() -> [String] {
        let room = Serialize.sanitizeElements(server.roomElements("b1"))
        var out: [String] = []
        for tab in tabs {
            let mine = tab.c.store.elements
            if mine.map(\.id) != room.map(\.id) {
                out.append("tab\(tab.n) order \(mine.map(\.id)) vs room \(room.map(\.id))")
            } else if let d = SyncJSON.difference(.array(mine.map(\.json)), .array(room.map(\.json))) {
                out.append("tab\(tab.n) \(d)")
            }
            if tab.c.sync.unsaved { out.append("tab\(tab.n) still unsaved (\(tab.c.sync.status))") }
            if tab.c.sync.status != .saved { out.append("tab\(tab.n) status \(tab.c.sync.status): \(tab.c.sync.message)") }
        }
        return out
    }

    /// Where everything stands (for a failure message).
    func describe() -> String {
        let room = server.boards["b1"]!
        let windows = tabs.map { t in
            "tab\(t.n) \(t.c.sync.status) live=\(t.c.sync.live) \(t.c.sync.position) \(t.c.sync.message) inflight=\(t.c.sync.inflight?.id ?? "none") "
                + "diff \(LiveDiff.diffLists(t.c.sync.base, t.c.store.elements))"
        }
        return "\(windows.joined(separator: "; ")); room \(room.epoch)/\(room.seq) saved \(room.savedSeq); streams \(server.open("b1").count); "
            + "items \(items.count); timers \(clock.pending)"
    }

    func dispose() { for tab in tabs { tab.c.sync.dispose() } }
}
