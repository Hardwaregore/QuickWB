import AppKit
import CoreGraphics
import ImageIO
import SwiftUI
import UniformTypeIdentifiers
import XCTest
@testable import QuickWB

/// A window model with an account page whose server answers what the test says.
@MainActor final class AccountTestBench {
    struct Refusal: Error {}
    let window: WindowModel
    let transport: FakeTransport
    let api: Api
    var user: User
    var facts = SessionFacts(signupAllowed: true, signup: .open, features: ServerFeatures(latex: false))
    var settled = true
    var failures: [String] = []
    var changed: [[String]] = []
    var signedOut = 0
    var deleted: [String] = []
    /// What changePassword / deleteAccount throw.
    var refusal: Error?
    /// `failed` deals with it (the session ended).
    var ended = false

    init(_ route: Route = .account, admin: Bool = false, _ answer: @escaping @Sendable (URLRequest) async throws -> FakeTransport.Answer = { _ in .empty(404) }) {
        window = WindowModel(route: route)
        transport = FakeTransport(answer)
        api = Api(base: NetTest.base, transport: transport)
        user = User(id: "u-ada", username: "ada", displayName: "", avatar: 0, role: admin ? .admin : .user)
    }

    func shell(_ sections: [AccountSection]? = nil) -> AccountShell {
        let host = ProfileHost(
            username: user.username,
            changePassword: { [self] in if let refusal { throw refusal }; changed.append([$0, $1]) },
            signOut: { [self] in signedOut += 1 }, signOutEverywhere: nil,
            deleteAccount: { [self] in if let refusal { throw refusal }; deleted.append($0); return true },
            failed: { [self] in failures.append(Api.errorText($0)); return ended })
        let shell = AccountShell(window: window, api: api, user: user, session: facts, host: host, sections: sections) { [self] in settled }
        window.leaveHandler = { [weak shell] _ in await shell?.confirmDiscard() ?? true }
        shell.start()
        return shell
    }

    func untilTrue(_ seconds: Double = 3, line: UInt = #line, _ test: () -> Bool) async {
        for _ in 0..<Int(seconds * 200) where !test() { try? await Task.sleep(for: .milliseconds(5)) }
        XCTAssertTrue(test(), line: line)
    }

    /// Answers the question that comes up: the button with this label, or Escape.
    @discardableResult func answer(_ yes: Bool, line: UInt = #line) async -> Bool {
        await untilTrue(line: line) { window.hasModal }
        guard let dialog = window.modals.last else { return false }
        if yes {
            guard let confirm = Mirror(reflecting: dialog.view).descendant("storage", "view") as? Kit.ConfirmDialog else { XCTFail("not a confirm dialog", line: line); return false }
            confirm.finish(true)
        } else { dialog.cancel() }
        return true
    }
    /// The open question's texts.
    var question: Kit.ConfirmDialog? { window.modals.last.flatMap { Mirror(reflecting: $0.view).descendant("storage", "view") as? Kit.ConfirmDialog } }

    /// A picture `width` x `height`: left half red, right half blue, with a green top edge.
    nonisolated static func picture(_ width: Int, _ height: Int, _ type: UTType = .png, orientation: Int = 1, alpha: Bool = false) -> Data {
        let c = CGContext(
            data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        c.setFillColor(CGColor(srgbRed: 1, green: 0, blue: 0, alpha: 1))
        c.fill(CGRect(x: 0, y: 0, width: width / 2, height: height))
        if !alpha {
            c.setFillColor(CGColor(srgbRed: 0, green: 0, blue: 1, alpha: 1))
            c.fill(CGRect(x: width / 2, y: 0, width: width - width / 2, height: height))
        }
        c.setFillColor(CGColor(srgbRed: 0, green: 1, blue: 0, alpha: 1))
        c.fill(CGRect(x: 0, y: height - height / 10, width: width, height: height / 10))
        let out = NSMutableData()
        let d = CGImageDestinationCreateWithData(out, type.identifier as CFString, 1, nil)!
        CGImageDestinationAddImage(d, c.makeImage()!, [kCGImagePropertyOrientation: orientation] as CFDictionary)
        CGImageDestinationFinalize(d)
        return out as Data
    }
    /// Noise: as hard to compress as a picture gets.
    nonisolated static func noise(_ side: Int) -> CGImage {
        var bytes = [UInt8](repeating: 255, count: side * side * 4)
        var x: UInt32 = 12345
        for i in bytes.indices where i % 4 != 3 {
            x ^= x << 13; x ^= x >> 17; x ^= x << 5
            bytes[i] = UInt8(truncatingIfNeeded: x)
        }
        return CGImage(
            width: side, height: side, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: side * 4, space: CGColorSpace(name: CGColorSpace.sRGB)!,
            bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue), provider: CGDataProvider(data: Data(bytes) as CFData)!, decode: nil, shouldInterpolate: false,
            intent: .defaultIntent)!
    }
    /// RGBA of the pixel at (x, y) from the top left.
    nonisolated static func pixel(_ data: Data, _ x: Int, _ y: Int) -> [Int] {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil), let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { return [] }
        var out = [UInt8](repeating: 0, count: 4)
        let c = CGContext(
            data: &out, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        c.draw(image, in: CGRect(x: -x, y: y - image.height + 1, width: image.width, height: image.height))
        return out.map(Int.init)
    }
}

/// The account page without a server: its sections, addresses, unsaved changes and history, and the sections' models.
@MainActor final class AccountTests: XCTestCase {
    override func setUp() async throws { ShellTestSupport.prepare() }
    override func tearDown() async throws { ShellTestSupport.cleanUp() }

    // MARK: sections

    func testSections() {
        let bench = AccountTestBench()
        let shell = bench.shell()
        XCTAssertEqual(shell.listed.map(\.id), ["profile", "ai", "security", "organizations", "connections", "danger"])
        XCTAssertEqual(shell.groups.map { $0.map(\.id) }, [["profile", "ai", "security"], ["organizations", "connections"], ["danger"]])
        XCTAssertEqual(shell.listed.map(\.label), ["Profile", "AI", "Security", "Organizations", "Connections", "Danger zone"])
        XCTAssertEqual(shell.current?.section.id, "profile")
        XCTAssertEqual(bench.window.route, .account)
        XCTAssertEqual(bench.window.title, "Profile · Account")

        // Admin is there for admins only; at its address anybody else gets the first section, and the address is put right.
        XCTAssertEqual(AccountTestBench(admin: true).shell().groups.map { $0.map(\.id) }[2], ["admin"])
        let other = AccountTestBench(.account(section: "admin/people"))
        XCTAssertEqual(other.shell().current?.section.id, "profile")
        XCTAssertEqual(other.window.route, .account)
        XCTAssertEqual(Set(AccountSection.all.map(\.id)).count, AccountSection.all.count)
        for section in AccountSection.all { XCTAssertEqual(AccountPath.pathOfHash(AccountPath.hashOfPath(AccountPath(section: section.id))), AccountPath(section: section.id)) }
    }

    private struct Log { var mounted: [String] = []; var left: [String] = [] }

    /// Sections that write down when they come and go.
    private func recording(_ ids: [String]) -> ([AccountSection], () -> Log, (String) -> SectionContext?) {
        final class Box { var log = Log(); var contexts: [String: SectionContext] = [:] }
        let box = Box()
        let sections = ids.map { id in
            AccountSection(id: id, label: id.uppercased(), icon: .user, unlisted: id == "hidden") { ctx in
                box.log.mounted.append(([id] + ctx.path).joined(separator: "/"))
                box.contexts[id] = ctx
                ctx.onLeave { box.log.left.append(id) }
                return Text(id)
            }
        }
        return (sections, { box.log }, { box.contexts[$0] })
    }

    func testMovingBetweenSections() async {
        let bench = AccountTestBench(.account(section: "b/x/y"))
        let (sections, log, context) = recording(["a", "b", "c", "hidden"])
        let shell = bench.shell(sections)
        XCTAssertEqual(log().mounted, ["b/x/y"])
        XCTAssertEqual(shell.listed.map(\.id), ["a", "b", "c"])
        let old = context("b")!
        await shell.go(AccountPath(section: "a"))
        XCTAssertEqual(log().left, ["b"])
        XCTAssertFalse(old.isMounted)
        XCTAssertEqual(bench.window.route, .account, "the first section needs no name")
        // A late answer of a section that was left marks nothing and moves nothing.
        old.dirty("form", true)
        old.setPath(["late"])
        XCTAssertTrue(shell.unsaved.isEmpty)
        XCTAssertEqual(bench.window.route, .account)

        // The same place again does nothing; another page of the section mounts it anew.
        await shell.go(AccountPath(section: "a"))
        XCTAssertEqual(log().mounted, ["b/x/y", "a"])
        context("a")!.open("c", ["one"])
        await bench.untilTrue { shell.current?.section.id == "c" }
        XCTAssertEqual(bench.window.route, .account(section: "c/one"))
        // A tab of the section: the address only.
        context("c")!.setPath(["two"])
        XCTAssertEqual(bench.window.route, .account(section: "c/two"))
        XCTAssertEqual(context("c")!.path, ["two"])
        context("c")!.setPath(["three"], .replace)
        XCTAssertEqual(log().mounted, ["b/x/y", "a", "c/one"])

        // Back and forward through what was visited.
        XCTAssertEqual(shell.past, [AccountPath(section: "b", rest: ["x", "y"]), AccountPath(section: "a"), AccountPath(section: "c", rest: ["one"])])
        await shell.step(forward: false)
        await shell.step(forward: false)
        XCTAssertEqual(bench.window.route, .account)
        XCTAssertEqual(shell.future, [AccountPath(section: "c", rest: ["three"]), AccountPath(section: "c", rest: ["one"])])
        await shell.step(forward: true)
        XCTAssertEqual(bench.window.route, .account(section: "c/one"))
        await shell.go(AccountPath(section: "hidden"))
        XCTAssertTrue(shell.future.isEmpty)
        XCTAssertEqual(shell.current?.section.id, "hidden")
        shell.dispose()
        XCTAssertNil(shell.current)
        XCTAssertEqual(log().left.last, "hidden")
    }

    func testAddressChangedFromOutside() async {
        let bench = AccountTestBench()
        let (sections, log, _) = recording(["a", "b"])
        let shell = bench.shell(sections)
        bench.window.showRoute(.account(section: "b/tab"))
        shell.routeChanged()
        await bench.untilTrue { shell.current?.section.id == "b" }
        XCTAssertEqual(shell.past, [AccountPath(section: "a")])
        // Another spelling of what is open: only the address is put right.
        await shell.go(AccountPath(section: "a"))
        bench.window.showRoute(.account(section: "a"))
        shell.routeChanged()
        XCTAssertEqual(bench.window.route, .account)
        // A section that is not there.
        bench.window.showRoute(.account(section: "nonsense/x"))
        shell.routeChanged()
        await bench.untilTrue { bench.window.route == .account }
        XCTAssertEqual(log().mounted, ["a", "b/tab", "a"])

        // Unsaved changes: the address goes back when the user stays.
        shell.current?.ctx.dirty("form", true)
        bench.window.showRoute(.account(section: "b"))
        shell.routeChanged()
        await bench.answer(false)
        await bench.untilTrue { bench.window.route == .account }
        XCTAssertEqual(shell.current?.section.id, "a")
        bench.window.showRoute(.account(section: "b"))
        shell.routeChanged()
        await bench.answer(true)
        await bench.untilTrue { shell.current?.section.id == "b" }
        XCTAssertEqual(bench.window.route, .account(section: "b"))
    }

    func testUnsavedChangesAsk() async {
        let bench = AccountTestBench()
        let (sections, _, context) = recording(["a", "b"])
        let shell = bench.shell(sections)
        let ctx = context("a")!
        ctx.dirty("one", true)
        ctx.dirty("two", true)
        ctx.dirty("one", false)
        XCTAssertEqual(shell.unsaved.map(\.key), ["two"])

        // Asked once, however many ask at the same time.
        async let first = shell.confirmDiscard()
        async let second = ctx.confirmDiscard()
        await bench.untilTrue { bench.window.hasModal }
        XCTAssertEqual(bench.question?.title, "Discard your changes?")
        XCTAssertEqual(bench.question?.cancelLabel, "Keep editing")
        XCTAssertEqual(bench.window.modals.count, 1)
        await bench.answer(false)
        let kept = await [first, second]
        XCTAssertEqual(kept, [false, false])
        XCTAssertFalse(shell.unsaved.isEmpty)

        // Leaving the page asks too, with the question of what is unsaved.
        ctx.dirty("two", false)
        ctx.dirty("secret", true, ask: DiscardQuestion(title: "Close without copying?", message: "m", confirmLabel: "Close", cancelLabel: "Keep it open", danger: false))
        let leaving = Task { await bench.window.go(.home) }
        await bench.untilTrue { bench.window.hasModal }
        XCTAssertEqual(bench.question?.title, "Close without copying?")
        XCTAssertEqual(bench.question?.danger, false)
        await bench.answer(false)
        await leaving.value
        XCTAssertEqual(bench.window.route, .account)
        let out = Task { await shell.signOut() }
        await bench.answer(true)
        await out.value
        XCTAssertEqual(bench.signedOut, 1)
        XCTAssertTrue(shell.unsaved.isEmpty)
        await shell.back()
        XCTAssertEqual(bench.window.route, .home)
    }

    /// A form filled in on a page that had agreed to the quit, while another window has its question open.
    func testQuitAsksAboutAFormFilledInMeanwhile() async {
        for discard in [false, true] {
            let bench = AccountTestBench(), other = WindowModel(route: .home)
            let (sections, _, context) = recording(["a", "b"])
            let shell = bench.shell(sections)
            var asked = "", ended = false
            bench.window.leaveHandler = { _ in
                asked += "a"
                return asked.count < 6 ? await shell.confirmDiscard() : false
            }
            other.leaveHandler = { _ in
                asked += "b"
                context("a")?.dirty("one", true)
                return true
            }
            let quit = Task {
                defer { ended = true }
                return await AppModel.whoStays([bench.window, other]) { await $0.mayLeave(.home) }
            }
            await bench.untilTrue { bench.window.hasModal || ended }
            XCTAssertEqual(bench.question?.title, "Discard your changes?")
            bench.question?.finish(discard)
            let stays = await quit.value
            XCTAssertEqual(asked, "aba")
            XCTAssertTrue(stays === (discard ? nil : bench.window))
            XCTAssertEqual(shell.unsaved.isEmpty, discard)
        }
    }

    /// Quitting closes the question that is open and asks again: the answer of the closed one does not count for it.
    func testQuittingWithTheQuestionOpen() async throws {
        let bench = AccountTestBench(), app = AppModel.shared
        let (sections, _, context) = recording(["a", "b"])
        let shell = bench.shell(sections)
        context("a")!.dirty("one", true)
        XCTAssertEqual(app.windows.count, 0)
        app.didOpen(bench.window)
        defer {
            bench.window.dispose()
            app.didClose(bench.window)
        }
        var moved = false
        let moving = Task {
            await shell.go(AccountPath(section: "b"))
            moved = true
        }
        await bench.untilTrue { bench.window.hasModal }
        let first = bench.window.modals.last
        try await Quits.during {
            XCTAssertEqual(AppDelegate().applicationShouldTerminate(NSApplication.shared), .terminateLater)
            await bench.untilTrue { moved }
            await bench.untilTrue { bench.window.hasModal }
            XCTAssertTrue(app.quitting, "it waits for the answer")
            XCTAssertEqual(first?.isOpen, false)
            XCTAssertEqual(bench.window.modals.count, 1)
            bench.window.modals.last?.cancel()
            await bench.untilTrue { !app.quitting }
        }
        await moving.value
        XCTAssertEqual(shell.current?.section.id, "a")
        XCTAssertEqual(shell.unsaved.map(\.key), ["one"])

        // The same with a yes, which only the new question gets.
        let before = Task.immediate { @MainActor in await shell.confirmDiscard() }
        await bench.untilTrue { bench.window.hasModal }
        bench.window.closeModals()
        let after = Task.immediate { @MainActor in await shell.confirmDiscard() }
        await bench.answer(true)
        let answers = await [before.value, after.value]
        XCTAssertEqual(answers, [false, true])
        XCTAssertTrue(shell.unsaved.isEmpty)
    }

    func testTheUserIsShownEverywhereAtOnce() {
        let bench = AccountTestBench()
        let shell = bench.shell()
        var heard: [String] = []
        shell.current?.ctx.onUser { heard.append($0.displayName) }
        var next = bench.user
        next.displayName = "Ada"
        shell.current?.ctx.setUser(next)
        XCTAssertEqual(shell.user.displayName, "Ada")
        XCTAssertEqual(shell.current?.ctx.user.displayName, "Ada")
        XCTAssertEqual(heard, ["Ada"])
    }

    // MARK: profile

    private func context(_ bench: AccountTestBench, _ id: String = "x") -> (AccountShell, SectionContext) {
        let shell = bench.shell([AccountSection(id: id, label: id, icon: .user) { _ in EmptyView() }])
        return (shell, shell.current!.ctx)
    }

    func testStorageTexts() {
        func text(_ used: Double, _ quota: Double?, _ boards: Int) -> ProfileModel.Storage {
            ProfileModel.storage(Profile(user: AccountTestBench().user, createdAt: 1, storageBytes: used, quotaBytes: quota ?? -1, boards: boards))
        }
        let mb = 1024.0 * 1024
        let some = text(182 * mb, 2048 * mb, 12)
        XCTAssertEqual(some.used + some.rest, "182 MB of 2 GB used")
        XCTAssertEqual(some.percent, "8%")
        XCTAssertEqual(some.note, "12 boards you own, with the pictures and files on them.")
        XCTAssertEqual(text(0, 2048 * mb, 0).note, "You own no boards yet. Boards you own count here, with the pictures and files on them.")
        XCTAssertEqual(text(1900 * mb, 2048 * mb, 1).note, "1 board you own, with the pictures and files on them. You are close to your limit.")
        XCTAssertTrue(text(2048 * mb, 2048 * mb, 1).note.hasSuffix("Your storage is full: new files and changes may be refused until you delete boards or files."))
        let none = text(0, 0, 0)
        XCTAssertTrue(none.note.hasSuffix("ask an admin of this server for a limit."))
        XCTAssertEqual(none.meter?.value, 1)
        let unlimited = text(5 * mb, nil, 3)
        XCTAssertEqual(unlimited.used + unlimited.rest, "5 MB used")
        XCTAssertNil(unlimited.meter)
    }

    func testDisplayName() async {
        let bench = AccountTestBench { r in
            guard r.httpMethod == "PATCH" else { return .empty(404) }
            let name = r.json?["displayName"]?.stringValue ?? ""
            if name == "bad" { return .json(["error": ["code": "bad_request", "message": "No."]], 400) }
            return .json(["id": "u-ada", "username": "ada", "displayName": .string(name), "avatar": 0, "role": "user"])
        }
        let (shell, ctx) = context(bench)
        let model = ProfileModel(ctx)
        XCTAssertFalse(model.nameChanged)
        model.name = "  Ada L  "
        XCTAssertEqual(shell.unsaved.map(\.key), ["display-name"])
        await model.saveName()
        XCTAssertEqual(shell.user.displayName, "Ada L")
        XCTAssertEqual(model.name, "Ada L")
        XCTAssertEqual(model.nameStatus.text, "Saved")
        XCTAssertTrue(shell.unsaved.isEmpty)
        model.name = "bad"
        await model.saveName()
        XCTAssertFalse(model.nameProblem.isEmpty)
        XCTAssertFalse(shell.unsaved.isEmpty)
        model.name = "Ada L"
        XCTAssertEqual(model.nameProblem, "", "typing clears the message")
        XCTAssertTrue(shell.unsaved.isEmpty)
    }

    func testPictureFlow() async {
        let bench = AccountTestBench { r in
            r.httpMethod == "PUT" ? .json(["id": "u-ada", "username": "ada", "displayName": "", "avatar": 3, "role": "user"]) : .empty(404)
        }
        let (shell, ctx) = context(bench)
        let model = ProfileModel(ctx)
        model.take(Data("not a picture".utf8))
        await bench.untilTrue { !model.pictureProblem.isEmpty }
        XCTAssertNil(model.editor)

        model.take(AccountTestBench.picture(300, 200))
        await bench.untilTrue { model.editor != nil }
        XCTAssertEqual(model.pictureProblem, "")
        XCTAssertEqual(shell.unsaved.map(\.key), ["picture"])
        // Escape closes the editor, not the page.
        shell.escape()
        XCTAssertNil(model.editor)
        XCTAssertTrue(shell.unsaved.isEmpty)
        XCTAssertEqual(bench.window.route, .account)

        model.take(AccountTestBench.picture(300, 200))
        await bench.untilTrue { model.editor != nil }
        await model.editor?.save()
        XCTAssertNil(model.editor)
        XCTAssertEqual(shell.user.avatar, 3)
        XCTAssertEqual(model.pictureStatus.text, "Picture saved")
        let sent = bench.transport.requests.last { $0.httpMethod == "PUT" }
        XCTAssertEqual(sent?.header("content-type"), "image/jpeg")
        // Of two that are read at the same time the last one counts.
        model.take(AccountTestBench.picture(2000, 2000))
        model.take(AccountTestBench.picture(10, 20))
        await bench.untilTrue { model.editor != nil }
        try? await Task.sleep(for: .milliseconds(150))
        XCTAssertEqual(model.editor?.picture.image.width, 10)
        model.editor?.cancel()
    }

    func testPasteboard() throws {
        let board = NSPasteboard(name: .init("quickwb-test-\(UUID().uuidString)"))
        defer { board.releaseGlobally() }
        board.clearContents()
        board.setString("words", forType: .string)
        XCTAssertNil(ProfileModel.pictureType(board))
        XCTAssertNil(ProfileModel.pictureURL(board))
        board.clearContents()
        board.declareTypes([.tiff, .png], owner: nil)
        XCTAssertEqual(ProfileModel.pictureType(board), .png)
        board.clearContents()
        let file = FileManager.default.temporaryDirectory.appending(path: "quickwb-\(UUID().uuidString).png")
        try AccountTestBench.picture(8, 8).write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        board.writeObjects([file as NSURL])
        XCTAssertEqual(ProfileModel.pictureURL(board)?.lastPathComponent, file.lastPathComponent)
    }

    // MARK: pictures

    func testReadPicture() async throws {
        // Upright, whatever the camera wrote down.
        let turned = try await PictureFile.readPicture(AccountTestBench.picture(300, 200, .jpeg, orientation: 6))
        XCTAssertEqual([turned.image.width, turned.image.height], [200, 300])
        let clear = try await PictureFile.readPicture(AccountTestBench.picture(64, 64, .png, alpha: true))
        XCTAssertEqual(clear.image.width, 64)
        for junk in [Data(), Data("hello".utf8), Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0])] {
            do {
                _ = try await PictureFile.readPicture(junk)
                XCTFail("read junk")
            } catch { XCTAssertTrue(error is PictureFile.Problem) }
        }
    }

    func testEncodePicture() async throws {
        let picture = try await PictureFile.readPicture(AccountTestBench.picture(900, 600))
        let whole = try await picture.encodePicture(Crop.centredCrop(900, 600))
        XCTAssertTrue(Contract.avatarTypes.contains(whole.mime))
        XCTAssertLessThanOrEqual(whole.data.count, Contract.avatarMaxBytes)
        let size = CGImageSourceCreateWithData(whole.data as CFData, nil).flatMap { CGImageSourceCreateImageAtIndex($0, 0, nil) }
        XCTAssertEqual(size?.width, 512)
        XCTAssertEqual(size?.height, 512)
        // The middle square: red left, blue right, green on top.
        XCTAssertGreaterThan(AccountTestBench.pixel(whole.data, 100, 300)[0], 220)
        XCTAssertGreaterThan(AccountTestBench.pixel(whole.data, 400, 300)[2], 220)
        XCTAssertGreaterThan(AccountTestBench.pixel(whole.data, 250, 20)[1], 220)
        // Zoomed into the left half: red only, and no larger than the square itself.
        let left = try await picture.encodePicture(Crop(zoom: 4, cx: 100, cy: 300))
        XCTAssertEqual(CGImageSourceCreateWithData(left.data as CFData, nil).flatMap { CGImageSourceCreateImageAtIndex($0, 0, nil) }?.width, 150)
        XCTAssertGreaterThan(AccountTestBench.pixel(left.data, 140, 75)[0], 220)
        // JPEG has no transparency: what was clear is white.
        let clear = try await PictureFile.readPicture(AccountTestBench.picture(400, 400, .png, alpha: true))
        let flat = try await clear.encodePicture(Crop.centredCrop(400, 400))
        if flat.mime == "image/jpeg" { XCTAssertEqual(AccountTestBench.pixel(flat.data, 350, 300).allSatisfy { $0 > 245 }, true) }
        // Noise still fits.
        let noise = try await PictureFile(image: AccountTestBench.noise(1200)).encodePicture(Crop.centredCrop(1200, 1200))
        XCTAssertLessThanOrEqual(noise.data.count, Contract.avatarMaxBytes)
    }

    // MARK: passwords

    func testPasswordForm() async {
        let bench = AccountTestBench()
        let (_, ctx) = context(bench)
        let form = PasswordForm(ctx.host)
        func attempt(_ current: String, _ next: String, _ again: String) async -> String {
            (form.current, form.next, form.repeated) = (current, next, again)
            await form.changePassword()
            return form.error
        }
        var said = await attempt("", "longenough", "longenough")
        XCTAssertEqual(said, "Enter your current password.")
        said = await attempt("old", "short", "short")
        XCTAssertEqual(said, "The new password needs at least 8 characters.")
        said = await attempt("old", "longenough", "longenougH")
        XCTAssertEqual(said, "The new passwords do not match.")
        bench.refusal = ApiFailure(401, "bad_credentials", "x")
        said = await attempt("old", "longenough", "longenough")
        XCTAssertEqual(said, "That password is wrong.")
        XCTAssertEqual(form.current, "old", "it can be corrected")
        bench.refusal = ApiFailure(0, "network", "x")
        said = await attempt("old", "longenough", "longenough")
        XCTAssertEqual(said, Api.errorText(ApiFailure.network))
        bench.ended = true
        said = await attempt("old", "longenough", "longenough")
        XCTAssertEqual(said, "")
        XCTAssertEqual(form.next, "", "the session is over: nothing stays in the fields")
        (bench.ended, bench.refusal) = (false, nil)
        said = await attempt("old", "longenough", "longenough")
        XCTAssertEqual(said, "")
        XCTAssertEqual(bench.changed, [["old", "longenough"]])
        XCTAssertEqual(form.changed.text, "Password changed. Other devices were signed out.")
        XCTAssertEqual(form.current + form.next + form.repeated, "")

        await form.deleteAccount()
        XCTAssertEqual(form.error, "Enter your password.")
        form.current = "old"
        await form.deleteAccount()
        XCTAssertEqual(bench.deleted, ["old"])
    }

    // MARK: AI

    func testAiForm() async {
        var stored: [AccountSettings] = []
        let attachment = SolveSettingsStore.useAccountSettings(nil) { stored.append($0) }
        defer { attachment.detach() }
        let bench = AccountTestBench { r in r.url!.path.hasSuffix("/orgs") ? .json(["orgs": []]) : .empty(404) }
        let (shell, ctx) = context(bench)
        let model = AiModel(ctx)
        XCTAssertEqual(model.form.model, SolveTypes.defaultSolveModel)
        XCTAssertEqual(model.keyNote, "")
        XCTAssertTrue(model.showsOwnKey)
        model.form.apiKey = "sk-ant-test-000000000000abcd"
        model.form.effort = .low
        XCTAssertEqual(shell.unsaved.map(\.key), ["ai"])
        // The switches apply at once, and leave the form alone.
        await model.flip(AiModel.switches[0], false)
        XCTAssertEqual(stored.last?.showWork, false)
        XCTAssertEqual(stored.last?.apiKey, "")
        XCTAssertEqual(model.switched.text, "Saved")
        XCTAssertFalse(shell.unsaved.isEmpty)
        await model.save()
        XCTAssertEqual(stored.last?.apiKey, "sk-ant-test-000000000000abcd")
        XCTAssertEqual(stored.last?.effort, "low")
        XCTAssertEqual(stored.last?.showWork, false)
        XCTAssertEqual(model.status.text, "Saved to your account.")
        XCTAssertTrue(shell.unsaved.isEmpty)
        XCTAssertEqual(model.keyNote, "Saved in your account: \(SolveSettingsStore.maskApiKey("sk-ant-test-000000000000abcd"))")
        bench.settled = false
        model.form.instructions = "Use SI units."
        await model.save(removingKey: true)
        XCTAssertEqual(stored.last?.apiKey, "")
        XCTAssertEqual(stored.last?.instructions, "Use SI units.")
        XCTAssertEqual(model.status.text, "Not saved yet. It is kept and retried.")
        XCTAssertEqual(model.form.apiKey, "")
        await bench.untilTrue { bench.transport.requests.contains { $0.url!.path.hasSuffix("/orgs") } }
        XCTAssertEqual(model.sources, .hidden, "nothing to choose")
    }

    nonisolated private static func org(_ id: String, _ name: String, _ status: String = "active") -> JSONValue {
        ["id": .string(id), "name": .string(name), "role": "member", "status": .string(status), "members": 3]
    }
    nonisolated private static func pool(_ org: String, _ keys: Double, _ tools: [String] = ["solve", "handwriting", "annotate", "figures"]) -> JSONValue {
        [
            "orgId": .string(org), "keys": .number(keys), "tools": JSONValue(tools), "available": .bool(keys > 0),
            "limits": ["dailyCents": 500, "weeklyCents": nil, "monthlyCents": nil], "spent": ["day": 350, "week": 350, "month": 350],
        ]
    }

    private func keyBench() -> AccountTestBench {
        AccountTestBench { r in
            let path = r.url!.path, org = r.url!.query ?? ""
            if path.hasSuffix("/orgs") { return .json(["orgs": [Self.org("o1", "Maths club"), Self.org("o2", "Empty"), Self.org("o3", "Invited", "invited"), Self.org("o4", "Lab")]]) }
            if org == "org=o1" { return .json(Self.pool("o1", 2)) }
            if org == "org=o4" { return .json(Self.pool("o4", 1, ["solve"])) }
            return .json(Self.pool("o2", 0))
        }
    }

    func testWhoseKey() async {
        var stored: [AccountSettings] = []
        let attachment = SolveSettingsStore.useAccountSettings(nil) { stored.append($0) }
        defer { attachment.detach() }
        let bench = keyBench()
        let (_, ctx) = context(bench)
        let model = AiModel(ctx)
        XCTAssertEqual(model.sources, .hidden, "no place is held for a choice that may not come")
        await bench.untilTrue { model.sources != .hidden }
        XCTAssertEqual(model.sourceOptions.map(\.label), ["My own key", "Maths club (shared keys)", "Lab (shared keys)"])
        XCTAssertEqual(model.source, .own)
        XCTAssertEqual(model.sourceHint, AiModel.ownHint)
        await model.choose(.org("o4"))
        XCTAssertEqual(stored.last?.keySource, "org:o4")
        XCTAssertFalse(model.showsOwnKey)
        XCTAssertTrue(model.sourceHint.hasSuffix("Turned off with these keys: handwriting to LaTeX, writing on the board, LaTeX figures."), model.sourceHint)
        XCTAssertEqual(model.sourceStatus.text, "Saved")
        // Saving the form keeps the choice.
        await model.save()
        XCTAssertEqual(stored.last?.keySource, "org:o4")

        // Opened again: the place is held while it loads.
        let again = AiModel(ctx)
        XCTAssertEqual(again.sources, .loading)
        XCTAssertFalse(again.showsOwnKey)
        await bench.untilTrue { again.sources != .loading }
        XCTAssertEqual(again.source, .org("o4"))
        await again.choose(.own)
        XCTAssertTrue(again.showsOwnKey)
        XCTAssertEqual(again.sourceHint, AiModel.ownHint)
    }

    func testAChoiceThatIsGone() async {
        let settings = AccountSettings(apiKey: "", model: SolveTypes.defaultSolveModel, keySource: "org:gone")
        let attachment = SolveSettingsStore.useAccountSettings(settings) { _ in }
        defer { attachment.detach() }
        let bench = keyBench()
        let (_, ctx) = context(bench)
        let model = AiModel(ctx)
        XCTAssertEqual(model.sources, .loading)
        await bench.untilTrue { model.sources != .loading }
        XCTAssertEqual(model.source, .own)
        XCTAssertTrue(model.showsOwnKey)
        XCTAssertEqual(model.sourceHint, AiModel.staleHint)

        // The list cannot be read: the form for the own key stays usable.
        let broken = AccountTestBench()
        let (_, other) = context(broken)
        let without = AiModel(other)
        XCTAssertFalse(without.showsOwnKey)
        await broken.untilTrue { without.showsOwnKey }
        XCTAssertEqual(without.sources, .hidden)
    }

    // MARK: connections

    func testTokens() async {
        final class Server: @unchecked Sendable { var tokens: [JSONValue] = []; var refuse: FakeTransport.Answer? }
        let server = Server()
        let bench = AccountTestBench { r in
            if let refuse = server.refuse { return refuse }
            switch r.httpMethod {
            case "POST":
                let token: JSONValue = ["id": .string("t\(server.tokens.count + 1)"), "name": r.json?["name"] ?? "", "scope": r.json?["scope"] ?? "", "createdAt": .number(Double(server.tokens.count + 1)), "lastUsed": 0]
                server.tokens.append(token)
                return .json(["token": token, "secret": "qwb_secret"], 201)
            case "DELETE": return .empty()
            default: return r.url!.path.hasSuffix("tokens") ? .json(["tokens": .array(server.tokens)]) : .json(["grants": []])
            }
        }
        let (shell, ctx) = context(bench)
        let model = ConnectionsState(ctx)
        XCTAssertFalse(model.canMake, "not before the list is there: a name could be taken")
        await model.tokens.reload()
        XCTAssertFalse(model.showsHeaderButton, "the empty list has its own")
        model.openForm()
        XCTAssertEqual(model.open, .form)
        XCTAssertEqual(model.name, "Claude Code")
        XCTAssertTrue(shell.unsaved.isEmpty)
        model.name = ""
        await model.make()
        XCTAssertEqual(model.nameProblem, "Give the token a name, such as the program or computer it is for.")
        XCTAssertEqual(shell.unsaved.map(\.key), ["new-token"])
        model.name = "My  agent"
        XCTAssertEqual(model.nameProblem, "")
        model.scope = .read
        await model.make()
        guard case .secret(let made) = model.open else { return XCTFail("no secret") }
        XCTAssertEqual(made.token.name, "My agent")
        XCTAssertEqual(made.token.scope, .read)
        XCTAssertEqual(model.tokens.value?.map(\.id), ["t1"])

        // Closing asks until the secret was copied.
        let closing = Task { await model.doneWithSecret() }
        await bench.untilTrue { bench.window.hasModal }
        XCTAssertEqual(bench.question?.title, "Close without copying?")
        XCTAssertEqual(bench.question?.cancelLabel, "Keep it open")
        await bench.answer(false)
        await closing.value
        XCTAssertEqual(model.open, .secret(made))
        model.pasteboardChanged("something else")
        XCTAssertEqual(shell.unsaved.map(\.key), ["new-token"])
        model.pasteboardChanged("export QUICKWB_TOKEN=\(made.secret)")
        XCTAssertTrue(shell.unsaved.isEmpty)
        await model.doneWithSecret()
        XCTAssertEqual(model.open, .nothing)

        // Refused by the server.
        model.openForm()
        server.refuse = .json(["error": ["code": "bad_request", "message": "That name is not allowed."]], 400)
        await model.make()
        XCTAssertFalse(model.nameProblem.isEmpty)
        server.refuse = .json(["error": ["code": "too_many", "message": "Enough."]], 429)
        await model.make()
        XCTAssertFalse(model.formStatus.text.isEmpty)
        server.refuse = nil
        await model.cancelForm()
        XCTAssertEqual(model.open, .nothing)

        // Revoking asks, and one that is gone already is gone.
        let token = model.tokens.value![0]
        let no = Task { await model.revoke(token) }
        await bench.untilTrue { bench.window.hasModal }
        XCTAssertEqual(bench.question?.title, "Revoke My agent?")
        await bench.answer(false)
        await no.value
        XCTAssertEqual(model.tokens.value?.count, 1)
        server.refuse = .json(["error": ["code": "internal", "message": "x"]], 500)
        let failing = Task { await model.revoke(token) }
        await bench.answer(true)
        await failing.value
        XCTAssertTrue(model.status.text.hasPrefix("Could not revoke My agent."))
        XCTAssertEqual(model.tokens.value?.count, 1)
        server.refuse = .json(["error": ["code": "not_found", "message": "x"]], 404)
        let yes = Task { await model.revoke(token) }
        await bench.answer(true)
        await yes.value
        XCTAssertEqual(model.tokens.value?.count, 0)
        XCTAssertEqual(model.status.text, "Revoked My agent")
        XCTAssertFalse(model.work(token.id).busy)
    }

    func testTheSecretGoesWithTheSection() async {
        let bench = AccountTestBench { r in
            r.httpMethod == "POST" ? .json(["token": ["id": "t", "name": "a", "scope": "read", "createdAt": 1, "lastUsed": 0], "secret": "qwb_secret"], 201) : .json(["tokens": []])
        }
        let (shell, ctx) = context(bench)
        let model = ConnectionsState(ctx)
        await model.tokens.reload()
        model.openForm()
        await model.make()
        shell.dispose()
        XCTAssertEqual(model.open, .nothing)
    }

    func testConnectedApps() async {
        let bench = AccountTestBench { r in
            if r.httpMethod == "DELETE" { return .empty() }
            return .json(["grants": [
                ["id": "g1", "clientName": "Claude", "sentTo": "claude.ai", "scope": "write", "createdAt": 1, "lastUsed": 0],
                ["id": "g2", "clientName": " ", "sentTo": "this computer", "scope": "read", "createdAt": 5, "lastUsed": 0],
            ]])
        }
        let (_, ctx) = context(bench)
        let model = ConnectionsState(ctx)
        await model.apps.reload()
        XCTAssertEqual(model.apps.value?.map(\.id), ["g2", "g1"])
        let done = Task { await model.disconnect(model.apps.value![0]) }
        await bench.untilTrue { bench.window.hasModal }
        XCTAssertEqual(bench.question?.title, "Disconnect Unnamed app?")
        await bench.answer(true)
        await done.value
        XCTAssertEqual(model.apps.value?.map(\.id), ["g1"])
        XCTAssertEqual(model.appsStatus.text, "Disconnected Unnamed app")
    }
}
