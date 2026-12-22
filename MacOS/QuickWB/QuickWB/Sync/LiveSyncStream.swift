import Foundation

/// The event stream, loading the board again, downloads, presence and the person's own view (see LiveSync.swift).
extension LiveSync {
    func connect() {
        if conn != nil || disposed || blocked != nil { return }
        clear(\.reconnectTimer)
        connGen += 1
        let gen = connGen
        connected = false
        resyncing = nil
        conn = opts.api.live.connect(
            opts.boardId,
            LiveConnectOptions(
                peer: peer, epoch: epoch, seq: seq, key: peerKey,
                onEvent: { [weak self] event in
                    guard let self, gen == self.connGen, !self.disposed else { return }
                    self.onEvent(event)
                },
                onClose: { [weak self] reason in
                    guard let self, gen == self.connGen, !self.disposed else { return }
                    self.onClose(reason)
                }))
    }

    func closeStream() {
        connGen += 1
        connected = false
        resyncing = nil
        let old = conn
        conn = nil
        old?.close()
        clear(\.reconnectTimer)
    }

    /// Ends the stream and connects again at once (with where shadow stands).
    func restartStream() {
        if disposed || blocked != nil { return }
        closeStream()
        connect()
    }

    private func onClose(_ reason: LiveCloseReason) {
        conn = nil
        connected = false
        resyncing = nil
        if blocked != nil { return }
        let delay: Double
        switch reason {
        case .aborted: return
        case .ended:
            // 'bye' (a restart, a replaced stream): back at once, then slower if it keeps happening.
            delay = streamFailures == 0 ? 50 + opts.random() * 250 : backoff(streamFailures)
            if streamFailures > 0 { setRetrying("The live connection was lost. Reconnecting.") }
        case .failed(let error):
            switch error.status {
            case 401:
                blocked = .signedout
                detail = Api.errorText(error)
                emitStatus()
                return
            case 404:
                Task.immediate { @MainActor in await notFound() }
                return
            case 403:
                accessOver(true, "You no longer have access to this board.")
                return
            case 409 where error.code == "peer_taken": takeNewPeer()
            default: break
            }
            delay = backoff(streamFailures + 1)
            setRetrying(Api.errorText(error))
        }
        streamFailures += 1
        clear(\.reconnectTimer)
        reconnectTimer = timers.setTimeout({ [weak self] in
            self?.reconnectTimer = nil
            self?.connect()
        }, delay)
    }

    private func setRetrying(_ message: String) {
        if problem != .toolarge, problem != .failed {
            problem = .retrying
            detail = message
        }
        emitStatus()
    }

    private func onEvent(_ event: LiveEvent) {
        switch event {
        case .hello(let hello): onHello(hello)
        case .ops, .ack, .saved:
            if resyncing != nil { resyncing!.append(event) } else if ordered(event) { queueReconcile() }
        case .asset(let id):
            knownAssets.insert(id)
            // (A download under way may have asked too early.)
            if downloading.contains(id) { arrived.insert(id) }
            if awaitingAssets.remove(id) != nil || referenced(id) { download(id) }
        case .join(let peer):
            if peer.peer == self.peer { return }
            peerMap[peer.peer] = LivePeerState(info: peer)
            emit(.peers)
        case .leave(let peer):
            if !peerMap.has(peer) { return }
            peerMap[peer] = nil
            emit(.peers)
        case .presence(let peer, let cursor, let selection):
            guard let p = peerMap[peer] else { return }
            peerMap[peer] = LivePeerState(info: p.info, cursor: cursor, selection: selection)
            emit(.presence(peer: peer))
        case .meta(let name): emit(.meta(name: name))
        case .access(.gone):
            // The server says so as well when this person's session ended (signed out elsewhere): that is not the board
            // gone, and signing in again goes on with it.
            closeStream()
            Task.immediate { @MainActor in await accessEnded() }
        case .access(.role):
            // The stream ends next; the hello of the next one says what this person may do now.
            emit(.access(.role))
        case .bye: break
        }
    }

    /// After the stream's 'access gone': gone when the same user is still signed in, else signed out.
    private func accessEnded() async {
        var same = true
        if let verifyUser = opts.verifyUser {
            do { same = try await verifyUser() } catch {
                // Cannot ask now: connecting again tells (401 signed out, 403 or 404 gone).
                if !disposed, blocked == nil { onClose(.failed(error as? ApiFailure ?? .network)) }
                return
            }
        }
        if disposed || blocked != nil { return }
        accessOver(same, "You no longer have access to this board.")
    }

    /// The peer id is someone else's now: a new id, and no key until its hello.
    func takeNewPeer() {
        peer = opts.newId()
        peerKey = nil
    }

    private func onHello(_ hello: LiveHello) {
        peerKey = hello.key
        me = hello.you
        peerMap = OrderedMap()
        for p in hello.peers where p.peer != peer { peerMap[p.peer] = LivePeerState(info: p) }
        emit(.peers)
        if canEdit {
            if !hello.you.canEdit {
                becomeReadOnly()
            } else if readOnly {
                readOnly = false
                // Files refused to the viewer are the editor's to upload.
                rejectedAssets = rejectedAssets.filter { $0.value != "read_only" }
                emit(.access(.role))
            }
        } else if hello.you.canEdit {
            // Made an editor while the stream was down: no 'access' event told of it.
            emit(.access(.role))
        }
        if hello.epoch == epoch, !hello.resync {
            savedSeq = max(savedSeq, hello.saved)
            pruneOwn()
            streamUp()
            return
        }
        resync(hello.epoch, hello.saved)
    }

    /// The stream is in step: posts may go out.
    private func streamUp() {
        connected = true
        streamFailures = 0
        if problem == .retrying {
            problem = nil
            detail = ""
        }
        presenceSent = nil
        schedulePresence()
        // Files that could not be had before, or that the engine of the former role was still after: the room may have them now.
        let used = Serialize.referencedAssetIds(store.elements)
        awaitingAssets.formIntersection(used)
        if let assets = opts.assets { for id in used where assets.get(id) == nil { download(id) } }
        if let b = inflight, !b.posting, blocked == nil, !paused { post(b) } else { kick() }
        emitStatus()
    }

    private func applyToShadow(_ ops: [LiveOp]) {
        // (Dropped first, so that the change does not copy the board.)
        optimisticCache = nil
        LiveOps.applyOps(&shadow, ops)
    }

    /// One sequenced event, in order. False when it does not follow on (the stream is restarted to replay from where
    /// shadow stands).
    private func ordered(_ event: LiveEvent) -> Bool {
        switch event {
        case .saved(let seq):
            savedSeq = max(savedSeq, seq)
            pruneOwn()
            emitStatus()
            return true
        case .ops(let seq, _, let ops):
            if seq <= self.seq { return true }
            if seq != self.seq + 1 {
                restartStream()
                return false
            }
            applyToShadow(ops)
            self.seq = seq
            return true
        case .ack(let seq, let batch, _):
            let b = inflight?.id == batch ? inflight : nil
            if seq <= self.seq {
                // Already in shadow (a replay, or a reloaded board): our own batch among them is done.
                if let b {
                    b.answered = seq
                    inflight = nil
                    ownBatch(seq, b)
                    recovered()
                }
                return true
            }
            if seq != self.seq + 1 {
                restartStream()
                return false
            }
            guard let b else {
                // A batch of ours this window no longer knows: shadow cannot follow, load the board again.
                resync(epoch, savedSeq)
                return false
            }
            applyToShadow(b.ops)
            self.seq = seq
            inflight = nil
            ownBatch(seq, b)
            postFailures = 0
            recovered()
            return true
        default: return true
        }
    }

    private func pruneOwn() { ownUnsaved.removeAll { $0.seq <= savedSeq } }

    /// The room cannot replay from where shadow stands: load the board and merge (see RESYNC in
    /// server/protocol-live.ts). Stream events meanwhile are buffered.
    private func resync(_ epoch: String, _ saved: Int) {
        connected = false
        resyncing = []
        let gen = connGen
        Task.immediate { @MainActor in
            let record: BoardRecord
            do {
                record = try await opts.api.getBoard(opts.boardId)
            } catch {
                if gen != connGen || disposed { return }
                resyncing = nil
                if let status = (error as? ApiFailure)?.status, [401, 403, 404].contains(status) {
                    await failed(error)
                    if blocked == nil { closeStream() }
                    emitStatus()
                    return
                }
                // Try the whole thing again a little later.
                closeStream()
                onClose(.failed(error as? ApiFailure ?? .network))
                return
            }
            guard gen == connGen, !disposed, let buffer = resyncing else { return }
            resyncing = nil
            merge(record, epoch, saved, buffer)
        }
    }

    private func merge(_ record: BoardRecord, _ helloEpoch: String, _ saved: Int, _ buffer: [LiveEvent]) {
        guard let live = record.live else {
            closeStream()
            problem = .failed
            detail = "This board is no longer shared."
            emit(.access(.role))
            emitStatus()
            return
        }
        if live.epoch != helloEpoch {
            // The room started again meanwhile: begin anew with a fresh stream.
            restartStream()
            return
        }
        if canEdit, record.meta.access.role == .viewer { becomeReadOnly() }
        let fresh = LiveOps.docFrom(LiveSync.elementsOf(record.data))
        var forced: LocalChanges?
        if live.epoch != epoch {
            // A new epoch: sequence numbers start over, and own work no 'saved' covered may be lost.
            let ops = ownUnsaved.flatMap(\.ops) + (inflight?.ops ?? [])
            let known = optimistic()
            forced = LiveDiff.lostChanges(ops, { fresh.els[$0]?.raw }, { known.els[$0]?.raw })
            inflight = nil
            ownUnsaved = []
            lastOwnSeq = 0
            savedSeq = saved
        } else {
            savedSeq = max(savedSeq, saved)
            pruneOwn()
            if let b = inflight, let answered = b.answered, answered <= live.seq {
                inflight = nil
                ownBatch(answered, b)
            }
        }
        knownAssets.formUnion(record.assets.map(\.id))
        epoch = live.epoch
        shadow = fresh
        seq = live.seq
        for event in buffer where !ordered(event) {
            // A gap: restartStream() connects again from here; the merge still holds.
            reconcile(forced)
            afterRemote()
            return
        }
        reconcile(forced)
        streamUp()
        afterRemote()
    }

    // MARK: Downloads

    private func referenced(_ assetId: String) -> Bool { referencedFiles().contains(assetId) }

    func downloadReferenced(_ ids: [String]) {
        guard let assets = opts.assets, assets.download != nil else { return }
        for id in ids {
            guard let el = store.elements.element(id), let file = el.assetId, !file.isEmpty, assets.get(file) == nil else { continue }
            download(file)
        }
    }

    private func download(_ assetId: String) {
        guard let assets = opts.assets, let fetch = assets.download, !disposed, assets.get(assetId) == nil, !downloading.contains(assetId)
        else { return }
        if let waiting = downloadRetries.removeValue(forKey: assetId) { timers.clearTimeout(waiting) }
        downloading.insert(assetId)
        awaitingAssets.remove(assetId)
        Task.immediate { @MainActor in
            do {
                let ok = try await fetch(assetId)
                downloading.remove(assetId)
                downloadFailures[assetId] = nil
                let again = arrived.remove(assetId) != nil
                if ok {
                    serverHas(assetId)
                } else {
                    awaitingAssets.insert(assetId)
                    if again, referenced(assetId) { download(assetId) }
                }
            } catch {
                // A passing failure: again a little later, slower each time, while the board still shows the file.
                downloading.remove(assetId)
                arrived.remove(assetId)
                awaitingAssets.insert(assetId)
                if disposed { return }
                let n = (downloadFailures[assetId] ?? 0) + 1
                downloadFailures[assetId] = n
                downloadRetries[assetId] = timers.setTimeout({ [weak self] in
                    guard let self else { return }
                    self.downloadRetries[assetId] = nil
                    if self.referenced(assetId) { self.download(assetId) } else { self.awaitingAssets.remove(assetId) }
                }, backoff(n))
            }
        }
    }

    // MARK: Presence and view

    func schedulePresence() {
        if presenceWanted == nil || !connected || presenceTimer != nil || disposed { return }
        let wait = max(0, presenceAt + LiveSync.presenceSendMs - opts.now())
        presenceTimer = timers.setTimeout({ [weak self] in
            self?.presenceTimer = nil
            self?.sendPresence()
        }, wait)
    }

    private func sendPresence() {
        guard let p = presenceWanted, connected, !disposed, p != presenceSent else { return }
        presenceSent = p
        presenceAt = opts.now()
        let message = LivePresence(peer: peer, cursor: p.cursor, selection: p.selection)
        let key = peerKey ?? ""
        Task.immediate { @MainActor in
            do { try await opts.api.live.sendPresence(opts.boardId, message, key) } catch {
                // Lossy by design; a later change sends it again.
                if presenceSent == p { presenceSent = nil }
            }
        }
    }

    func viewChanged() {
        if opts.saveView == nil || disposed { return }
        viewDirty = true
        if viewTimer != nil { return }
        viewTimer = timers.setTimeout({ [weak self] in
            self?.viewTimer = nil
            self?.saveViewNow()
        }, opts.viewDelay)
    }

    func saveViewNow() {
        guard viewDirty, let saveView = opts.saveView else { return }
        viewDirty = false
        clear(\.viewTimer)
        let view = BoardView(camera: store.camera.json, prefs: store.prefs.json, theme: .string(store.theme.rawValue))
        Task.immediate { @MainActor in
            do { try await saveView(view) } catch { viewDirty = true }
        }
    }
}
