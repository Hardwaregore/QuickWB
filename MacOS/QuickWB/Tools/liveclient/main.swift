// The app's live client (Store, Api, LiveSync) without the app: reads one JSON command per line on stdin and answers
// each with one line on stdout ({"n": the command's number, ...}). Tools/interop/converge.mjs drives several of them
// against web clients on one server. A process holds any number of windows (the command's "c").
//
//   {"n":1,"c":"w1","do":"login","url":"http://127.0.0.1:1234/","username":"ana","password":"..."}
//   {"n":2,"c":"w1","do":"open","board":"<id>","speed":10,"peer":"..."}       speed: timers run this many times faster
//   {"n":3,"c":"w1","do":"add","els":[...],"at":3,"commit":true}
//   ... guest (login with a share link: "url", "link"), update, remove, order, undo, redo, commit, rollback, select, edit, refit, asset, camera, presence, reconnect,
//   pause, resume, flush, state, close
import Foundation

/// Timers that run faster, so that retries and backoffs do not make a test wait.
@MainActor
final class FastTimers: LiveTimers {
    private let speed: Double
    init(_ speed: Double) { self.speed = speed }
    func setTimeout(_ fn: @escaping @MainActor () -> Void, _ ms: Double) -> Int { SystemTimers.shared.setTimeout(fn, ms / speed) }
    func clearTimeout(_ handle: Int) { SystemTimers.shared.clearTimeout(handle) }
}

struct Refused: Error { var why: String }

/// One window: what the app does around LiveSync, without views.
@MainActor
final class Window {
    private var api: Api?
    private var transport: URLSessionTransport?
    private var store = Store()
    private var sync: LiveSync?
    private var record: BoardRecord?
    private var speed = 1.0
    private var guest = false
    private var reading = false
    private var again = false
    private var notes: [String] = []

    func run(_ c: JSONValue) async throws -> JSONObject {
        func string(_ k: String) -> String? { c[k]?.stringValue }
        func strings(_ k: String) -> [String] { c[k]?.arrayValue?.compactMap(\.stringValue) ?? [] }
        func done() { if c["commit"] != false { store.commit() } }
        switch string("do") {
        case "login":
            transport?.invalidate()
            let transport = URLSessionTransport.inMemory()
            self.transport = transport
            let api = Api(base: URL(string: string("url") ?? "")!, transport: transport)
            self.api = api
            _ = try await api.login(Credentials(username: string("username") ?? "", password: string("password") ?? ""))
        case "guest":
            transport?.invalidate()
            let transport = URLSessionTransport.inMemory()
            self.transport = transport
            guest = true
            api = Api(base: URL(string: string("url") ?? "")!, transport: transport, linkToken: string("link"))
        case "open":
            close()
            guard let api, let board = string("board") else { throw Refused(why: "not signed in") }
            speed = c["speed"]?.doubleValue ?? 1
            let loaded = try await BoardLoader.loadBoard(api, board)
            store = Store()
            for a in loaded.assets { store.assets.put(a) }
            store.loadDocument(loaded.doc)
            record = loaded.record
            store.setAccess(LiveStatus.accessMode(.live, loaded.meta.access.role))
            start(loaded.record, peer: string("peer"))
            fetchHeld(loaded.held)
        case "close": close()
        case "add":
            let els = Serialize.sanitizeElements(c["els"] ?? .null)
            if let at = c["at"]?.intValue, at < store.elements.count {
                var next = store.elements.items
                next.insert(contentsOf: els.filter { store.elements.element($0.id) == nil }, at: max(0, at))
                store.setElements(next)
            } else {
                store.addElements(els)
            }
            done()
        case "update":
            // {id, set: {field: value}, style: {field: value}, unset: [field, "style.<field>"]} for every edit.
            let next = (c["edits"]?.arrayValue ?? []).compactMap { e -> WBElement? in
                guard let id = e["id"]?.stringValue, let el = store.elements.element(id), var o = el.json.objectValue else { return nil }
                for (k, v) in e["set"]?.objectValue ?? [:] { o[k] = v }
                var style = o["style"]?.objectValue ?? [:]
                for (k, v) in e["style"]?.objectValue ?? [:] { style[k] = v }
                for f in e["unset"]?.arrayValue?.compactMap(\.stringValue) ?? [] {
                    if f.hasPrefix("style.") { style[String(f.dropFirst(6))] = nil } else { o[f] = nil }
                }
                o["style"] = .object(style)
                return Serialize.sanitizeElements([.object(o)]).first
            }
            store.updateElements(next)
            done()
        case "remove":
            store.removeElements(strings("ids"))
            done()
        case "order":
            // Moves these to `to`, keeping their order.
            let ids = Set(strings("ids"))
            let moving = store.elements.filter { ids.contains($0.id) }
            var next = store.elements.filter { !ids.contains($0.id) }
            next.insert(contentsOf: moving, at: min(next.count, c["to"]?.intValue ?? 0))
            store.setElements(next)
            done()
        case "undo": store.undo()
        case "redo": store.redo()
        case "commit": store.commit()
        case "rollback": store.rollback()
        case "select": store.setSelection(strings("ids"))
        case "edit": store.setEditing(string("id"))
        case "refit":
            let ids = Set(strings("ids"))
            let grow = c["grow"]?.doubleValue ?? 1
            store.refit { el in ids.contains(el.id) ? el.with { $0.w += grow } : el }
        case "asset":
            let data = Data(base64Encoded: string("data") ?? "") ?? Data()
            store.assets.put(Asset(id: string("id") ?? "", data: data, mime: string("mime") ?? "", name: string("name") ?? ""))
        case "camera": store.setCamera(Camera(x: c["x"]?.doubleValue ?? 0, y: c["y"]?.doubleValue ?? 0, z: 1))
        case "presence": sync?.setPresence(Point(c["x"]?.doubleValue ?? 0, c["y"]?.doubleValue ?? 0), strings("ids"))
        case "reconnect": sync?.reconnect()
        case "pause": await sync?.pause()
        case "resume": sync?.resume()
        case "flush": return ["ok": .bool(await sync?.flush() ?? false)]
        case "state": return state()
        default: throw Refused(why: "unknown command")
        }
        return ["ok": true]
    }

    private func close() {
        sync?.dispose()
        sync = nil
        record = nil
    }

    /// Files that could not be had when the board opened: again a moment later, as the app does (here until they come).
    private func fetchHeld(_ held: [String]) {
        guard !held.isEmpty, let sync, let download = sync.opts.assets?.download else { return }
        let store = store
        Task {
            try? await Task.sleep(for: .milliseconds(3000 / speed))
            for id in held {
                while self.sync === sync, Serialize.referencedAssetIds(store.elements).contains(id), !store.assets.has(id) {
                    if let ok = try? await download(id) {
                        if ok { sync.serverHas(id) }
                        break
                    }
                    try? await Task.sleep(for: .milliseconds(100))
                }
            }
        }
    }

    private func start(_ from: BoardRecord, peer: String? = nil) {
        guard let api else { return }
        let store = store
        let id = from.meta.id
        var o = LiveSync.Options(api: api, store: store, boardId: id, initial: from, canEdit: LiveStatus.canEditRole(from.meta.access.role))
        o.timers = FastTimers(speed)
        o.peer = peer
        if !guest { o.saveView = { try await api.saveView(id, $0) } }
        o.assets = LiveAssets(
            get: { store.assets.get($0) },
            download: { asset in
                do {
                    let data = try await api.getAsset(id, asset)
                    store.assets.put(Asset(id: asset, data: data, mime: LiveStatus.sniffMime(data), name: "image"))
                    return true
                } catch {
                    if Api.isTransient(error) { throw error }
                    return false
                }
            })
        let sync = LiveSync(o)
        self.sync = sync
        sync.subscribe { [weak self, weak sync] event in
            guard let self, self.sync === sync else { return }
            switch event {
            case .access(.role): Task { await self.refresh() }
            case .access(.gone): self.notes.append("gone")
            case .notice(let text): self.notes.append(text)
            default: break
            }
        }
    }

    /// The role changed: a fresh engine for the new role, merging from what is on screen.
    private func refresh() async {
        if reading {
            again = true
            return
        }
        reading = true
        defer { reading = false }
        repeat {
            again = false
            guard let api, let record, let sync else { return }
            let fresh: BoardRecord
            do { fresh = try await api.getBoard(record.meta.id) } catch {
                // The app asks again on the next event; here the test may not send one.
                try? await Task.sleep(for: .milliseconds(100))
                again = true
                continue
            }
            guard self.sync === sync else { return }
            self.record = fresh
            if LiveStatus.canEditRole(fresh.meta.access.role) == sync.canEdit { continue }
            sync.dispose()
            store.setAccess(LiveStatus.accessMode(.live, fresh.meta.access.role))
            start(LiveStatus.mergeStart(fresh, LiveStatus.dataOf(store.elements)))
        } while again
    }

    private func state() -> JSONObject {
        var o: JSONObject = [
            "elements": .array(store.elements.map(\.json)), "canUndo": .bool(store.canUndo), "canRedo": .bool(store.canRedo),
            "selection": JSONValue(Array(store.selection)), "hasUncommitted": .bool(store.hasUncommitted), "notes": JSONValue(notes),
            "assets": .object(
                Dictionary(uniqueKeysWithValues: Serialize.referencedAssetIds(store.elements).map { ($0, JSONValue(store.assets.get($0)?.data.count ?? -1)) })),
        ]
        if let sync {
            o["status"] = .string(sync.status.rawValue)
            o["message"] = .string(sync.message)
            o["unsaved"] = .bool(sync.unsaved)
            o["live"] = .bool(sync.live)
            o["mayEdit"] = .bool(sync.mayEdit)
            o["epoch"] = .string(sync.position.epoch)
            o["seq"] = JSONValue(sync.position.seq)
            o["peers"] = JSONValue(sync.peers.map(\.info.peer))
            o["reading"] = .bool(reading)
        }
        return o
    }
}

@MainActor
final class Shell {
    static let shared = Shell()
    private var windows: [String: Window] = [:]

    func handle(_ line: String) async {
        guard let c = try? JSONValue(parsing: Data(line.utf8)) else { return FileHandle.standardError.write(Data("not JSON: \(line.prefix(200))\n".utf8)) }
        let name = c["c"]?.stringValue ?? ""
        let window = windows[name] ?? Window()
        windows[name] = window
        var answer: JSONObject
        do { answer = try await window.run(c) } catch { answer = ["error": .string("\(error)")] }
        answer["n"] = c["n"] ?? .null
        var data = JSONValue.object(answer).data()
        data.append(0x0a)
        FileHandle.standardOutput.write(data)
    }
}

Thread.detachNewThread {
    while let line = readLine() { DispatchQueue.main.async { Task { @MainActor in await Shell.shared.handle(line) } } }
    exit(0)
}
dispatchMain()
