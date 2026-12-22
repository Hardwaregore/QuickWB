import SwiftUI

/// The choices of the export bar and what it does (src/ui/exportbar.ts). Kept as long as the board is open.
@MainActor @Observable final class ExportBarModel {
    static let scales = [1.0, 2, 4]
    static let autoCropPadding = 80.0
    /// Room kept between the bar and the crop frame (the frame's handles stick out a little).
    static let clearance = 16.0

    var format = ExportIO.ExportFormat.png
    var scale = 1.0
    var background = true
    private(set) var busy = false

    @ObservationIgnored unowned let app: BoardApp
    /// The bar on the board, in screen points; nil while it is hidden.
    @ObservationIgnored var frame: Rect? { didSet { if frame != nil, fitWhenPlaced { fitWhenPlaced = false; fitCropBesideBar(force: false) } } }
    @ObservationIgnored private var fitWhenPlaced = false
    /// Tests put their own here.
    @ObservationIgnored var run: (BoardApp, ExportIO.ExportSettings) async -> Bool = { await ExportIO.exportAndDownload($0, $1) }

    init(_ app: BoardApp) { self.app = app }

    /// PDF pages always have a background.
    var paintsBackground: Bool { format == .pdf || background }

    static func isValid(_ crop: Rect?) -> Bool {
        guard let crop else { return false }
        return crop.w > 0 && crop.h > 0 && crop.w.isFinite && crop.h.isFinite
    }

    /// "941 × 488 px"; `limited`: no larger file can be made.
    func size(of crop: Rect?) -> (text: String, limited: Bool) {
        guard let crop, Self.isValid(crop) else { return ("Select an area", false) }
        let px = ExportIO.exportPixelSize(crop, ExportIO.exportBaseScale(app.store) * scale)
        return ("\(Self.grouped(px.width)) × \(Self.grouped(px.height)) px", px.limited)
    }

    private static func grouped(_ n: some BinaryInteger) -> String { Int(n).formatted(.number.locale(Locale(identifier: "en_US"))) }

    func autoCrop() {
        guard let crop = ExportIO.autoCrop(app.store.elements) else { return }
        app.store.setCrop(crop)
        fitCropBesideBar(force: true)
    }

    /// Export began: the crop and the camera are set right after the mode, and the bar is placed a moment later.
    func opened() {
        if frame == nil { return fitWhenPlaced = true }
        DispatchQueue.main.async { [weak self, weak app] in if app != nil { self?.fitCropBesideBar(force: false) } }
    }

    /// Fits the crop into the largest part of the board the bar leaves free: always (`force`, Auto crop), or only when
    /// the frame reaches under the bar.
    func fitCropBesideBar(force: Bool) {
        let store = app.store, vp = store.viewport
        guard store.mode == .export, let crop = store.crop, let bar = frame, vp.w > 0, vp.h > 0 else { return }
        let gap = Self.clearance
        let reach = Rect(x: bar.x - gap, y: bar.y - gap, w: bar.w + 2 * gap, h: bar.h + 2 * gap)
        if !force, !ScreenLayout.rectsOverlap(CameraMath.worldRectToScreen(store.camera, crop), reach) { return }
        let area = ScreenLayout.largestFreeRect(vp, bar, gap)
        let pad = max(gap, min(Self.autoCropPadding, 0.12 * min(area.w, area.h)))
        store.setCamera(ScreenLayout.cameraFittingRect(crop, area, pad))
    }

    func export() async {
        guard !busy, Self.isValid(app.store.crop) else { return }
        busy = true
        _ = await run(app, ExportIO.ExportSettings(format: format, multiplier: scale, background: paintsBackground))
        busy = false
    }
}

/// The export controls, shown while the crop frame is on the board. One row at the top; rows in a narrower window; a
/// column at the right in a short one.
struct ExportBarView: View {
    let app: BoardApp
    var shape = ChromeRules.ExportShape.row

    private var model: ExportBarModel { app.chromeModel.export }

    var body: some View {
        if app.state.mode == .export {
            Group {
                switch shape {
                case .row:
                    HStack(spacing: 12) {
                        hint
                        HStack(spacing: 8) { auto; formats; scales; background }
                        HStack(spacing: 8) { size.frame(minWidth: 112, alignment: .leading); cancel; export }
                    }
                    // Its halves are offered the same width each: the left one needs more.
                    .fixedSize()
                    .padding(.leading, 14).padding(.trailing, 6).frame(height: 40)
                case .rows:
                    VStack(alignment: .leading, spacing: 8) {
                        hint.padding(.horizontal, 4)
                        HStack(spacing: 8) { auto; formats; scales; background }
                        HStack(spacing: 8) { size.padding(.leading, 4); Spacer(minLength: 8); cancel; export }
                    }
                    .fixedSize().padding(10)
                case .column:
                    VStack(alignment: .leading, spacing: 8) {
                        hint
                        auto
                        HStack(spacing: 8) { formats; Spacer(minLength: 0); scales }
                        background
                        size
                        HStack(spacing: 8) { cancel; Spacer(minLength: 0); export }
                    }
                    .frame(width: 212).padding(12)
                }
            }
            .chromeCard()
            .disabled(model.busy)
            .onGeometryChange(for: CGRect.self) { $0.frame(in: .named(ChromeLayout.space)) } action: { model.frame = Rect($0) }
            .onAppear { model.opened() }
            .onDisappear { model.frame = nil }
            .reportsChrome("export", .ignored, in: app.chrome)
            .accessibilityElement(children: .contain)
            .accessibilityLabel("Export")
        }
    }

    private var hint: some View { Text("Drag to crop, or use Auto crop").font(.kitBody).foregroundStyle(Theme.ink2).lineLimit(1).fixedSize() }

    private var auto: some View {
        Kit.Button("Auto crop", icon: .crop, disabled: app.state.isEmpty) { model.autoCrop() }.help("Crop to fit all content")
    }

    private var formats: some View {
        choices("Format", [ExportIO.ExportFormat.png, .pdf], value: model.format, name: { "\($0.rawValue.uppercased()) format" }, text: { $0.rawValue.uppercased() }) { model.format = $0 }
    }

    private var scales: some View {
        choices("Scale", ExportBarModel.scales, value: model.scale, name: { "\(Int($0))x scale" }, text: { "\(Int($0))x" }) { model.scale = $0 }
    }

    private func choices<T: Hashable>(
        _ label: String, _ all: [T], value: T, name: @escaping (T) -> String, text: @escaping (T) -> String, pick: @escaping (T) -> Void
    ) -> some View {
        StyleSegments(label: label, choices: all.map { StyleChoice(value: $0, label: name($0)) }, value: value, pick: pick) {
            Text(text($0)).font(.system(size: 12, weight: .semibold)).padding(.horizontal, 8)
        }
        .fixedSize()
    }

    private var background: some View {
        let pdf = model.format == .pdf
        return HStack(spacing: 7) {
            Kit.SwitchButton("Background", checked: model.paintsBackground, disabled: pdf) { model.background = $0 }
            Text("Background").font(.kitBody).foregroundStyle(Theme.ink2).lineLimit(1).fixedSize()
                .onTapGesture { if !pdf { model.background.toggle() } }
                .accessibilityHidden(true)
        }
        .padding(.horizontal, 4)
        .opacity(pdf ? 0.6 : 1)
        .help(pdf ? "PDF pages always have a background" : "Paint the board background")
    }

    private var size: some View {
        let shown = model.size(of: app.state.crop)
        return HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(shown.text).font(.kitBody).monospacedDigit()
            if shown.limited { Text("max size").font(.system(size: 11)) }
        }
        .foregroundStyle(Theme.ink2)
        .lineLimit(1)
        .fixedSize()
        .accessibilityElement(children: .combine)
    }

    private var cancel: some View { Kit.Button("Cancel") { app.actions.cancelExport() } }

    private var export: some View {
        Kit.Button(model.busy ? "Exporting…" : "Export", kind: .primary, icon: .download, disabled: !ExportBarModel.isValid(app.state.crop)) { await model.export() }
            // Return exports: on the board too, which keeps the keys.
            .keyboardShortcut(.defaultAction)
            .background(ReturnOnBoard(app: app) { Task { await model.export() } })
    }
}

/// Runs `action` for the Return key while the board itself has the focus.
private struct ReturnOnBoard: NSViewRepresentable {
    let app: BoardApp
    let action: () -> Void

    func makeNSView(context: Context) -> Watcher { Watcher() }
    func updateNSView(_ view: Watcher, context: Context) {
        view.app = app
        view.action = action
    }

    final class Watcher: NSView {
        weak var app: BoardApp?
        var action: () -> Void = {}
        private var monitor: Any?

        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        override func viewWillMove(toWindow newWindow: NSWindow?) {
            super.viewWillMove(toWindow: newWindow)
            if let monitor { NSEvent.removeMonitor(monitor) }
            monitor = newWindow == nil ? nil : NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
                MainActor.assumeIsolated { self?.take(event) == true } ? nil : event
            }
        }

        private func take(_ event: NSEvent) -> Bool {
            guard event.keyCode == 36 || event.keyCode == 76, !event.isARepeat, let window, event.window === window, let app, !app.window.hasModal,
                  window.firstResponder === window || window.firstResponder === app.canvasView else { return false }
            action()
            return true
        }
    }
}
