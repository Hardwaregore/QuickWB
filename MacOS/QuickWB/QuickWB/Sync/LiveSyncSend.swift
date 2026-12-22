import Foundation
import os

private let log = Logger(subsystem: "QuickWB", category: "sync")

/// Sending: the diff becomes batches; files go before the batch that names them (see LiveSync.swift).
extension LiveSync {
    private var canSend: Bool {
        canEdit && !readOnly && blocked == nil && !paused && !disposed && !heldUntilChange && connected && inflight == nil && !uploading
            && straggler == nil
    }

    func schedule(_ delay: Double) {
        if sendTimer != nil || !canEdit || disposed { return }
        sendTimer = timers.setTimeout({ [weak self] in
            self?.sendTimer = nil
            self?.run()
        }, delay)
    }

    /// Sends now if there is something to send and nothing in the way.
    func kick() { schedule(0) }

    /// One step of the send loop: diff, upload files, post one batch.
    func run() {
        if !canSend { return }
        if reconcileQueued { reconcile() }
        let S = store.elements
        let U = LiveDiff.diffLists(base, S) { self.store.selection.contains($0) }
        // Files the room lacks, also of elements it has (refused before, or a board that was saved whole until now).
        let unsent = unsentFiles()
        if U.isEmpty {
            if unsent.isEmpty { emitStatus() } else { uploadThenRun(unsent) }
            return
        }
        let known = { (id: String) in self.shadow.els[id] != nil }
        let skip = { (id: String) -> Bool in
            if let big = self.oversize[id] {
                if let el = S.element(id), el === big { return true }
                self.oversize[id] = nil
            }
            return U.news.has(id) && self.tombstones.contains(id)
        }
        var plan = LiveDiff.planOps(U, S, known, skip)
        // Elements too large for any batch stay on this Mac.
        var tooBig = false
        for p in plan where p.sizeBound > LiveSync.maxBatchBytes && LiveDiff.jsonSize(p.op.json) > LiveSync.maxBatchBytes {
            if let el = S.element(p.id) { oversize[p.id] = el }
            tooBig = true
        }
        if tooBig {
            plan = LiveDiff.planOps(U, S, known, skip)
            problem = .toolarge
            detail = "Something on this board is too large to share. It stays on this Mac."
        }
        if growthHeld { plan = plan.filter { !grows($0.op) } }
        if plan.isEmpty {
            emitStatus()
            return
        }
        // At most liveMaxOps and the byte limit per batch; the rest goes in the next one.
        var ops: [LiveOp] = []
        var bytes = 0
        var assetIds = OrderedIds()
        for p in plan.prefix(Contract.liveMaxOps) {
            let op = p.op
            let size = LiveDiff.jsonSize(op.json) + 1
            if !ops.isEmpty, bytes + size > LiveSync.maxBatchBytes { break }
            bytes += size
            ops.append(op)
            switch op {
            case .put(let fields, _), .set(_, let fields, _):
                if let id = fields["assetId"]?.stringValue, !id.isEmpty { assetIds.insert(id) }
            default: break
            }
        }
        var upload = OrderedIds(unsent)
        for id in assetIds where !knownAssets.contains(id) && rejectedAssets[id] == nil && opts.assets?.get(id) != nil { upload.insert(id) }
        if !upload.isEmpty {
            uploadThenRun(upload.list)
            return
        }
        let batch = Inflight(id: opts.newId(), epoch: epoch, ops: ops, assetIds: assetIds.list, whole: !growthHeld && !tooBig)
        inflight = batch
        let busy = busyIds()
        reconcile(nil, busy.isEmpty ? [] : busy.intersection(ops.map(\.id)))
        post(batch)
        emitStatus()
    }

    /// True when the operation makes the board bigger (what a full quota refuses).
    private func grows(_ op: LiveOp) -> Bool {
        switch op {
        case .del, .move: return false
        case .put(let el, _):
            guard let old = shadow.els[op.id] else { return true }
            return LiveDiff.jsonSize(.object(el)) > LiveDiff.jsonSize(.object(old.raw))
        case .set(let id, let props, let unset):
            guard let old = shadow.els[id] else { return false }
            let before = old.raw.filter { props[$0.key] != nil }
            var removed = 0
            for key in unset ?? [] { if let value = old[key] { removed += LiveDiff.jsonSize(value) + key.utf16.count } }
            return LiveDiff.jsonSize(.object(props)) - removed > LiveDiff.jsonSize(.object(before))
        }
    }

    // MARK: Files

    private func refuse(_ id: String, _ code: String) {
        rejectedAssets[id] = code
        problem = .toolarge
        detail =
            code == "quota"
            ? "The board owner’s storage is full: a file on this board is not shared." : "A file on this board is too large to share."
    }

    private func uploadThenRun(_ ids: [String]) {
        uploading = true
        Task.immediate { @MainActor in
            var retry = false
            for id in ids {
                if disposed || paused { break }
                guard let asset = opts.assets?.get(id) else { continue }
                do {
                    try await opts.api.putAsset(opts.boardId, id, asset)
                    knownAssets.insert(id)
                    uploadFailures = 0
                    recovered()
                } catch let error as ApiFailure where error.status == 413 {
                    refuse(id, error.code)
                } catch {
                    if Api.isTransient(error) {
                        retry = true
                        uploadFailures += 1
                        retryLater(error, uploadFailures)
                    } else {
                        // (Signed out: nothing is sent until they are back, and then the file is as welcome as before.)
                        let refusal = error as? ApiFailure
                        if refusal?.status != 401 { rejectedAssets[id] = refusal?.code ?? "error" }
                        await failed(error)
                    }
                    break
                }
            }
            uploading = false
            if !retry, !disposed { run() }
            emitStatus()
        }
    }

    /// The room lacks files it was thought to have: like any other file not sent yet, but at once.
    private func uploadMissing(_ ids: [String]) {
        knownAssets.subtract(ids)
        let wanted = ids.filter { rejectedAssets[$0] == nil && opts.assets?.get($0) != nil }
        // (An upload under way is followed by a run, which takes them along.)
        if !wanted.isEmpty, !uploading { uploadThenRun(wanted) }
    }

    /// A file the store still references was refused for its size or the quota.
    func fileRefused() -> Bool { !rejectedAssets.isEmpty && referencedFiles().contains { rejectedAssets[$0] != nil } }

    /// The files the store's elements reference, in order, once each.
    func referencedFiles() -> [String] {
        let els = store.elements
        if let c = referencedCache, c.store === els { return c.ids }
        var ids = OrderedIds()
        for el in els.items { if let id = el.assetId, !id.isEmpty { ids.insert(id) } }
        referencedCache = (els, ids.list)
        return ids.list
    }

    /// Referenced files this app holds and the room does not have (yet): leaving would lose them.
    func heldFiles() -> [String] {
        guard let assets = opts.assets else { return [] }
        return referencedFiles().filter { !knownAssets.contains($0) && assets.get($0) != nil }
    }

    /// The held files worth sending now (not refused).
    private func unsentFiles() -> [String] { heldFiles().filter { rejectedAssets[$0] == nil } }

    /// Forget the files a full quota refused (the owner may have made room).
    func forgetQuota() { rejectedAssets = rejectedAssets.filter { $0.value != "quota" } }

    // MARK: Posting

    func post(_ b: Inflight) {
        if b.posting || inflight !== b { return }
        b.posting = true
        let batch = LiveBatch(id: b.id, peer: peer, epoch: b.epoch, ops: b.ops, assetIds: b.assetIds.isEmpty ? nil : b.assetIds)
        let key = peerKey ?? ""
        var over = false
        let task = Task.immediate { @MainActor in
            defer {
                over = true
                if posting?.batch === b { posting = nil }
                if straggler === b { stragglerOver() }
                emitStatus()
            }
            do {
                let ack = try await opts.api.live.sendOps(opts.boardId, batch, key)
                b.posting = false
                postFailures = 0
                recovered()
                uploadMissing(ack.missingAssets)
                if inflight !== b { return }
                b.answered = ack.seq
                // Already in shadow (it came with a reloaded board): nothing more will arrive for it.
                if ack.seq <= seq, resyncing == nil { included(b) }
            } catch {
                b.posting = false
                if inflight !== b || disposed { return }
                await postFailed(b, error)
            }
        }
        if !over { posting = (b, task) }
    }

    /// The batch is part of shadow already (seen in a reloaded board).
    private func included(_ b: Inflight) {
        if inflight !== b { return }
        inflight = nil
        if let seq = b.answered { ownBatch(seq, b) }
        reconcile()
        afterRemote()
    }

    private func stragglerOver() {
        straggler = nil
        clear(\.stragglerTimer)
        kick()
    }

    func ownBatch(_ seq: Int, _ b: Inflight) {
        if b.posting {
            straggler = b
            clear(\.stragglerTimer)
            stragglerTimer = timers.setTimeout({ [weak self] in self?.stragglerOver() }, LiveSync.stragglerMs)
        }
        lastOwnSeq = max(lastOwnSeq, seq)
        if seq > savedSeq { ownUnsaved.append((seq, b.ops)) }
        if b.whole, problem == .toolarge, oversize.isEmpty, !fileRefused() {
            // Everything got through again (the user made room): the board fits.
            problem = nil
            detail = ""
        }
        // A repeated answer may have named files that were sent since: they are asked for again now that nothing is in
        // flight.
        if !unsentFiles().isEmpty { kick() }
    }

    /// Takes a refused batch back: its changes count as unsent again.
    private func takeBack(_ b: Inflight) {
        if inflight !== b { return }
        inflight = nil
        reconcile(LiveDiff.changesOf(b.ops) { shadow.els[$0] != nil })
    }

    private func postFailed(_ b: Inflight, _ error: Error) async {
        let status = (error as? ApiFailure)?.status ?? -1
        let code = (error as? ApiFailure)?.code ?? ""
        if status == 409, ["stale_epoch", "unknown_peer", "peer_taken"].contains(code) {
            // The stream is not where the room is: connect again, then post it again (or merge it, in a new epoch).
            // 'peer_taken': another holder of the same link (or credential) has this peer id now: take a new one.
            if code == "peer_taken" { takeNewPeer() }
            postFailures += 1
            if postFailures > 3 { retryLater(error) } else { restartStream() }
        } else if status == 413 {
            takeBack(b)
            growthHeld = true
            problem = .toolarge
            detail =
                code == "quota"
                ? "The board owner’s storage is full. Remove something to keep saving." : "The board is too large to save. Remove some content."
            kick()
        } else if status == 403 {
            takeBack(b)
            becomeReadOnly()
        } else if status == 401 {
            blocked = .signedout
            detail = Api.errorText(error)
            closeStream()
        } else if status == 404 {
            await notFound()
        } else if Api.isTransient(error) {
            postFailures += 1
            retryLater(error)
        } else {
            log.error("Sending live changes failed: \(error.logged, privacy: .public)")
            takeBack(b)
            problem = .failed
            detail = Api.errorText(error)
            heldUntilChange = true
        }
    }

    /// A request got through: a 'retrying' left by a failed post or upload is over (while the stream is up).
    func recovered() {
        if problem == .retrying, connected {
            problem = nil
            detail = ""
        }
    }

    /// `failures`: how often in a row it went wrong (the posts' count, unless a file's upload says its own).
    func retryLater(_ error: Error, _ failures: Int? = nil) {
        problem = .retrying
        detail = Api.errorText(error)
        clear(\.retryTimer)
        retryTimer = timers.setTimeout({ [weak self] in
            guard let self else { return }
            self.retryTimer = nil
            if let b = self.inflight, !b.posting, self.connected, self.blocked == nil, !self.paused {
                self.post(b)
            } else {
                // What failed got through meanwhile (its ack came on the stream): nothing is left to retry.
                if self.inflight == nil { self.recovered() }
                self.kick()
                self.emitStatus()
            }
        }, backoff(failures ?? postFailures))
    }

    func backoff(_ n: Int) -> Double {
        min(LiveSync.retryMaxMs, LiveSync.retryFirstMs * pow(2, Double(max(0, n - 1)))) * (0.75 + opts.random() * 0.5)
    }

    func becomeReadOnly() {
        if readOnly { return }
        readOnly = true
        clear(\.sendTimer)
        emit(.access(.role))
    }

    func notFound() async {
        var same = true
        if let verifyUser = opts.verifyUser {
            do { same = try await verifyUser() } catch {
                retryLater(error)
                return
            }
        }
        closeStream()
        accessOver(same, "This board no longer exists on the server, or you no longer have access to it.")
    }

    /// Gone when the same user is still signed in, else signed out.
    func accessOver(_ sameUser: Bool, _ text: String) {
        if sameUser {
            blocked = .gone
            detail = text
            emit(.access(.gone))
        } else {
            blocked = .signedout
            detail = "You are no longer signed in to this account."
        }
        emitStatus()
    }

    func failed(_ error: Error) async {
        switch (error as? ApiFailure)?.status {
        case 401:
            blocked = .signedout
            detail = Api.errorText(error)
            closeStream()
        case 404: await notFound()
        case 403: becomeReadOnly()
        default:
            problem = .failed
            detail = Api.errorText(error)
        }
    }
}
