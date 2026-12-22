import AppKit
import SwiftUI
import XCTest
@testable import QuickWB

/// Pictures of views without anything on screen, to look at them while working: set RENDER_DIR to a folder. System
/// controls are drawn as in an inactive app (a switch that is on is grey) and glass is missing: use #Preview for those.
@MainActor final class ShellRenderTests: XCTestCase {
    /// Draws `view` at its own height (or `height`) into RENDER_DIR/<name>-<theme>.png, at 2x.
    static func render(_ name: String, width: CGFloat, height: CGFloat? = nil, settle: Duration = .milliseconds(120), _ view: some View) async throws {
        let dir = try XCTUnwrap(ProcessInfo.processInfo.environment["RENDER_DIR"])
        for theme in [ThemeName.light, .dark] {
            let host = NSHostingView(rootView: view.frame(width: width, height: height).background(Theme.bg).environment(\.controlActiveState, .key))
            let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: width, height: height ?? 400), styleMask: [.borderless], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.appearance = Theme.appearance(theme)
            window.contentView = host
            host.frame.size = NSSize(width: width, height: height ?? host.fittingSize.height)
            window.setContentSize(host.frame.size)
            host.layoutSubtreeIfNeeded()
            try await Task.sleep(for: settle)
            // Some views only know their height once they are laid out.
            if height == nil { window.setContentSize(NSSize(width: width, height: host.fittingSize.height)) }
            host.layoutSubtreeIfNeeded()
            try await Task.sleep(for: .milliseconds(30))
            let size = host.bounds.size
            let rep = try XCTUnwrap(NSBitmapImageRep(
                bitmapDataPlanes: nil, pixelsWide: Int(size.width * 2), pixelsHigh: Int(size.height * 2), bitsPerSample: 8, samplesPerPixel: 4,
                hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
            rep.size = size
            host.cacheDisplay(in: host.bounds, to: rep)
            let file = URL(filePath: dir).appending(path: "\(name)-\(theme.rawValue).png")
            try XCTUnwrap(rep.representation(using: .png, properties: [:])).write(to: file)
            print("IMAGE \(file.path)")
        }
    }

    override func setUpWithError() throws {
        try XCTSkipIf(ProcessInfo.processInfo.environment["RENDER_DIR"] == nil, "only with RENDER_DIR")
        MainActor.assumeIsolated { ShellTestSupport.prepare() }
    }

    func testGallery() async throws {
        for (name, parts) in [
            ("gallery1", [KitGallery.Part.header, .fields, .choices]), ("gallery2", [.buttons, .dialogs, .figures, .members]), ("gallery3", [.numbers, .states, .floating]),
        ] {
            try await Self.render(name, width: 740, KitGalleryContent(parts: parts).padding(30))
        }
    }

    func testDialogs() async throws {
        try await Self.render("dialogs", width: 900, VStack(spacing: 20) {
            HStack(alignment: .top, spacing: 20) {
                Kit.ConfirmDialog(title: "Clear the board?", message: "Everything on the board will be removed. You can undo this.", confirmLabel: "Clear board", danger: true) { _ in }
                    .background(Theme.surface2)
                Kit.ConfirmDialog(title: "Delete Maths club?", message: "Its boards are deleted for everyone. This cannot be undone.", confirmLabel: "Delete", danger: true, typed: "Maths club") { _ in }
                    .background(Theme.surface2)
            }
            HStack(alignment: .top, spacing: 20) {
                Kit.ChoiceDialog(
                    title: "This board was changed elsewhere", message: "Another window saved a newer version of this board.",
                    choices: [Choice(1, "Load theirs"), Choice(2, "Keep mine", .primary)]) { _ in }.background(Theme.surface2)
                Kit.BusyDialog(title: "Uploading your boards…").background(Theme.surface2)
            }
        }.padding(20))
    }

    /// Whole windows, title bar included: a first launch, then a home page with a toast.
    func testWindows() async throws {
        let dir = try XCTUnwrap(ProcessInfo.processInfo.environment["RENDER_DIR"])
        for theme in [ThemeName.light, .dark] {
            Route.rememberView(.home, theme)
            for (name, prepare) in [("firstlaunch", { }), ("home", { Pointers.writePointer(AccountPointer(username: "alice")) })] as [(String, () -> Void)] {
                Pointers.clearPointer()
                prepare()
                let controller = MainWindowController(.home)
                let window = try XCTUnwrap(controller.window), frame = try XCTUnwrap(window.contentView?.superview)
                window.setContentSize(NSSize(width: 900, height: 560))
                for _ in 0..<200 where controller.model.visit == nil { try await Task.sleep(for: .milliseconds(10)) }
                XCTAssertNotNil(controller.model.visit, "the view asked by itself")
                if name == "home" { controller.model.toast("You can look at this board, but not change it.") }
                try await Task.sleep(for: .milliseconds(400))
                window.layoutIfNeeded()
                let rep = try XCTUnwrap(frame.bitmapImageRepForCachingDisplay(in: frame.bounds))
                frame.cacheDisplay(in: frame.bounds, to: rep)
                let file = URL(filePath: dir).appending(path: "window-\(name)-\(theme.rawValue).png")
                try XCTUnwrap(rep.representation(using: .png, properties: [:])).write(to: file)
                print("IMAGE \(file.path)")
                window.close()
            }
        }
    }
}
