import AppKit
import SwiftUI

/// Settings > Pen: how pressure and tilt draw, what the side buttons do, and a pad to try it on.
struct PenSettingsView: View {
    @Bindable var settings = PenSettings.shared
    @State var pad = PenPad()
    var height: CGFloat = 640

    var body: some View {
        SwiftUI.Form {
            Section {
                PenPadView(pad: pad, model: settings.model)
                    .frame(height: 190)
                    .clipShape(RoundedRectangle(cornerRadius: 8))
                    .overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(.separator).allowsHitTesting(false) }
                    .overlay {
                        if pad.strokes.isEmpty {
                            Text("Draw here with your pen").foregroundStyle(.secondary).allowsHitTesting(false)
                        }
                    }
                    .accessibilityLabel("Area to try the pen")
                PenReadout(pad: pad, model: settings.model)
            } header: { Text("Try it") }

            Section {
                Toggle(isOn: $settings.values.pressure) {
                    Text("Pressure changes the width")
                    Text("Strokes of the pencil tool. The pen and the highlighter stay even.")
                }
                Group {
                    Picker("Response", selection: $settings.values.response) {
                        Text("Soft").tag(PenSettings.Response.soft)
                        Text("Normal").tag(PenSettings.Response.normal)
                        Text("Firm").tag(PenSettings.Response.firm)
                    }
                    .pickerStyle(.segmented)
                    slider("Fine tuning", $settings.values.fine, -1...1, low: "Lighter touch", high: "Firmer touch")
                    slider("Thinnest", $settings.values.minFactor, PenModel.minRange, value: Self.times(settings.values.minFactor))
                    slider("Thickest", $settings.values.maxFactor, PenModel.maxRange, value: Self.times(settings.values.maxFactor))
                }
                .disabled(!settings.values.pressure)
            } header: { Text("Pressure") }

            Section {
                Toggle(isOn: $settings.values.tilt) {
                    Text("Tilt draws broad strokes")
                    Text("With the pencil tool: lay the pen on its side to shade.")
                }
                slider("Strength", $settings.values.tiltStrength, 0...1, value: "\(Int((settings.values.tiltStrength * 100).rounded())) %")
                    .disabled(!settings.values.tilt)
            } header: { Text("Tilt") }

            Section {
                button("Lower side button", $settings.values.lowerButton)
                button("Upper side button", $settings.values.upperButton)
                Toggle(isOn: $settings.values.hasEraser) {
                    Text("The pen has an eraser end")
                    Text("Leave this off for a pen without one: when its upper button is held before the pen comes near, the tablet reports an eraser, and the button then does what it is set to.")
                }
            } header: {
                Text("Side buttons")
            } footer: {
                Text("\u{201C}Tablet setting\u{201D} is what your tablet's own settings give the button, a right click or a key for example. Hold a button over the area above to see what arrives here. A key does what it does in Shortcuts, where a tool can also be set to work only while its key is held; Space always pans.")
                    .font(.callout).foregroundStyle(.secondary)
            }

            Section {
                HStack {
                    Spacer()
                    Button("Restore Defaults") { settings.reset() }.disabled(settings.values == PenSettings.Values())
                }
            }
        }
        .formStyle(.grouped)
        .frame(height: height)
    }

    static func times(_ v: Double) -> String { v.formatted(.number.precision(.fractionLength(1...2)).locale(Locale(identifier: "en_US"))) + " ×" }

    private func button(_ title: String, _ value: Binding<PenSettings.ButtonAction>) -> some View {
        Picker(title, selection: value) {
            Text("Tablet setting").tag(PenSettings.ButtonAction.system)
            Text("Erase while held").tag(PenSettings.ButtonAction.erase)
            Text("Pan while held").tag(PenSettings.ButtonAction.pan)
        }
    }

    private func slider(
        _ title: String, _ value: Binding<Double>, _ range: ClosedRange<Double>, low: String? = nil, high: String? = nil, value shown: String? = nil
    ) -> some View {
        LabeledContent(title) {
            HStack(spacing: 8) {
                if let low { Text(low).font(.callout).foregroundStyle(.secondary) }
                Slider(value: value, in: range).labelsHidden().frame(width: 240).accessibilityLabel(title)
                if let high { Text(high).font(.callout).foregroundStyle(.secondary) }
                if let shown { Text(shown).monospacedDigit().foregroundStyle(.secondary).frame(width: 56, alignment: .trailing) }
            }
        }
    }
}

/// What was drawn on the pad, as the pen reported it: drawn again with every change of the settings.
@MainActor @Observable final class PenPad {
    struct Stroke {
        var points: [PointerPoint]
        /// The width it has with these settings.
        func element(_ model: PenModel, strokePx: Double = 4) -> WBElement {
            var style = Elements.defaultPrefs()
            style.strokeWidth = strokePx
            guard let first = points.first?.pen else { return Elements.createPath(points.map(\.screen), style, false) }
            var stroke = PenStroke(model, strokePx: strokePx)
            var kept: [Point] = []
            for p in points where stroke.add(p.screen, p.pen ?? first, p.time) { kept.append(p.screen) }
            return Elements.createPath(kept, style, false, widths: stroke.varies ? stroke.finished : nil)
        }
    }

    private(set) var strokes: [Stroke] = []
    /// What the pen says now, also while it hovers. Nil: there is none.
    private(set) var reading: PenReading?
    /// The side button that the tablet says is held.
    private(set) var button: SideButton?
    /// The key that is held: what the driver makes of a side button.
    private(set) var key: KeyLike?
    /// The tablet takes the pen for an eraser.
    private(set) var eraser = false
    private var drawing = false

    enum SideButton: String { case lower = "Lower", upper = "Upper" }

    func down(_ p: PointerPoint) {
        if strokes.count > 40 { strokes.removeFirst() }
        strokes.append(Stroke(points: [p]))
        reading = p.pen
        drawing = true
    }

    func move(_ p: PointerPoint) {
        reading = p.pen
        guard drawing else { return }
        strokes[strokes.count - 1].points.append(p)
    }

    func holds(_ mask: NSEvent.ButtonMask) {
        let now: SideButton? = mask.contains(.penLowerSide) ? .lower : mask.contains(.penUpperSide) ? .upper : nil
        if button != now { button = now }
    }

    func isEraser(_ now: Bool) { if eraser != now { eraser = now } }
    func holds(_ key: KeyLike?) { if self.key != key { self.key = key } }

    /// What arrives of a side button, in words.
    var held: String? {
        if let key { return PenKeys.describe(key) }
        return button?.rawValue ?? (eraser ? "Eraser" : nil)
    }

    func up() { drawing = false }
    func left() {
        if drawing { return }
        reading = nil
        button = nil
        key = nil
        eraser = false
    }
    /// The pen is no longer over its tablet at all.
    func gone() {
        drawing = false
        left()
    }
    func clear() {
        strokes = []
        drawing = false
    }
}

/// Pressure, tilt and azimuth as numbers and as a picture, and the response curve.
struct PenReadout: View {
    let pad: PenPad
    let model: PenModel

    var body: some View {
        let r = pad.reading
        HStack(spacing: 22) {
            VStack(alignment: .leading, spacing: 5) {
                Text("Pressure \(r.map { "\(Int(($0.pressure * 100).rounded())) %" } ?? "–")").monospacedDigit()
                ProgressView(value: r?.pressure ?? 0).frame(width: 130)
                Text("Width \(r.map { $0.pressure > 0 ? PenSettingsView.times(model.pressureFactor($0.pressure)) : "–" } ?? "–")")
                    .monospacedDigit().font(.callout).foregroundStyle(.secondary)
            }
            .frame(width: 140, alignment: .leading)
            PressureCurve(model: model, pressure: r?.pressure).frame(width: 92, height: 56)
            HStack(spacing: 10) {
                TiltDial(reading: r).frame(width: 52, height: 52)
                VStack(alignment: .leading, spacing: 4) {
                    Text("Tilt \(r.map { "\(Int(($0.lean * 180 / .pi).rounded()))°" } ?? "–")").monospacedDigit()
                    Text("Direction \(r.map { Self.direction($0) } ?? "–")").monospacedDigit().font(.callout).foregroundStyle(.secondary)
                    Text("Side button \(pad.held ?? "–")").lineLimit(1).font(.callout).foregroundStyle(.secondary)
                }
                .frame(width: 190, alignment: .leading)
            }
            Spacer(minLength: 0)
            Button("Clear") { pad.clear() }.disabled(pad.strokes.isEmpty)
        }
        .accessibilityElement(children: .contain)
    }

    /// The way the upper end of the pen leans, counted clockwise from straight up.
    static func direction(_ r: PenReading) -> String {
        if r.lean < 2 * .pi / 180 { return "–" }
        let degrees = (r.azimuth * 180 / .pi + 90).truncatingRemainder(dividingBy: 360)
        return "\(Int((degrees < 0 ? degrees + 360 : degrees).rounded()) % 360)°"
    }
}

private struct PressureCurve: View {
    let model: PenModel
    let pressure: Double?

    var body: some View {
        SwiftUI.Canvas { context, size in
            let top = max(model.maxFactor, 1.2)
            func at(_ p: Double) -> CGPoint { CGPoint(x: 2 + p * (size.width - 4), y: size.height - 2 - model.pressureFactor(p) / top * (size.height - 4)) }
            var axes = SwiftUI.Path()
            axes.move(to: CGPoint(x: 1, y: 0))
            axes.addLine(to: CGPoint(x: 1, y: size.height - 1))
            axes.addLine(to: CGPoint(x: size.width, y: size.height - 1))
            context.stroke(axes, with: .style(.quaternary), lineWidth: 1)
            var one = SwiftUI.Path()
            let y = size.height - 2 - 1 / top * (size.height - 4)
            one.move(to: CGPoint(x: 1, y: y))
            one.addLine(to: CGPoint(x: size.width, y: y))
            context.stroke(one, with: .style(.quaternary), style: StrokeStyle(lineWidth: 1, dash: [3, 3]))
            var curve = SwiftUI.Path()
            curve.move(to: at(0))
            for i in 1...40 { curve.addLine(to: at(Double(i) / 40)) }
            context.stroke(curve, with: .color(Theme.accent), lineWidth: 1.5)
            if let pressure, pressure > 0 {
                let c = at(pressure)
                context.fill(SwiftUI.Path(ellipseIn: CGRect(x: c.x - 3.5, y: c.y - 3.5, width: 7, height: 7)), with: .color(Theme.accent))
            }
        }
        .accessibilityHidden(true)
    }
}

/// The tablet from above: the line goes from the tip to the upper end of the pen.
private struct TiltDial: View {
    let reading: PenReading?

    var body: some View {
        SwiftUI.Canvas { context, size in
            let r = min(size.width, size.height) / 2 - 1
            let c = CGPoint(x: size.width / 2, y: size.height / 2)
            for share in [1.0, 0.5] {
                context.stroke(SwiftUI.Path(ellipseIn: CGRect(x: c.x - r * share, y: c.y - r * share, width: 2 * r * share, height: 2 * r * share)), with: .style(.quaternary), lineWidth: 1)
            }
            guard let reading else { return }
            let reach = min(1, reading.lean / PenInput.fullTilt) * r
            let end = CGPoint(x: c.x + cos(reading.azimuth) * reach, y: c.y + sin(reading.azimuth) * reach)
            var line = SwiftUI.Path()
            line.move(to: c)
            line.addLine(to: end)
            context.stroke(line, with: .color(Theme.accent), style: StrokeStyle(lineWidth: 3, lineCap: .round))
            context.fill(SwiftUI.Path(ellipseIn: CGRect(x: c.x - 2.5, y: c.y - 2.5, width: 5, height: 5)), with: .style(.primary))
        }
        .accessibilityHidden(true)
    }
}

private struct PenPadView: NSViewRepresentable {
    let pad: PenPad
    let model: PenModel

    func makeNSView(context: Context) -> PenPadCanvas { PenPadCanvas(pad) }
    func updateNSView(_ view: PenPadCanvas, context: Context) {
        view.model = model
        _ = pad.strokes.count
        view.needsDisplay = true
    }
}

final class PenPadCanvas: NSView {
    private let pad: PenPad
    var model = PenModel()
    private var stopLeave: (() -> Void)?
    private var keys: Any?

    init(_ pad: PenPad) {
        self.pad = pad
        super.init(frame: .zero)
        pressureConfiguration = NSPressureConfiguration(pressureBehavior: .primaryClick)
        PenInput.shared.start()
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        stopLeave?()
        stopLeave = window == nil ? nil : PenInput.shared.onLeave { [weak self] _ in self?.pad.gone() }
        if let keys { NSEvent.removeMonitor(keys) }
        keys = window == nil ? nil : NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .keyUp]) { [weak self] event in
            self?.takes(event) == true ? nil : event
        }
    }

    /// The keys of the side buttons, while the pen is over the pad: they show, and press nothing in this window.
    func takes(_ event: NSEvent) -> Bool {
        guard pad.reading != nil, window != nil, event.window === window, PenKeys.isPens(event) else { return false }
        if event.type == .keyDown { PenKeys.shared.saw(KeyLike(event)) }
        pad.holds(event.type == .keyDown ? KeyLike(event) : nil)
        return true
    }

    override var isFlipped: Bool { true }
    override var mouseDownCanMoveWindow: Bool { false }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { event.map { PenInput.shared.isPen($0) } ?? false }

    override func draw(_ dirty: NSRect) {
        guard let cg = NSGraphicsContext.current?.cgContext else { return }
        let dark = effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
        let theme: ThemeName = dark ? .dark : .light
        let view = Viewport(w: Double(bounds.width), h: Double(bounds.height))
        let camera = Camera(x: 0, y: 0, z: 1)
        if let paper = MathDraw.cssColor(ThemeColors.of(theme).background) {
            cg.setFillColor(paper)
            cg.fill(bounds)
        }
        let options = RenderOptions(theme: theme, pixelRatio: Double(window?.backingScaleFactor ?? 2))
        for s in pad.strokes { Renderer.drawElement(cg, s.element(model), camera, view, options) }
    }

    private func point(_ e: NSEvent) -> PointerPoint {
        let input = PenInput.shared
        pad.holds(input.isPen(e) ? e.buttonMask : [])
        pad.isEraser(input.isPen(e) && input.isEraser(e))
        guard input.isPen(e), let window else { return PointerPoint(screen: Point(convert(e.locationInWindow, from: nil)), time: e.timestamp) }
        return PointerPoint(screen: Point(convert(window.convertPoint(fromScreen: input.location(e)), from: nil)), time: e.timestamp, pen: input.reading(e))
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        for a in trackingAreas { removeTrackingArea(a) }
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseMoved, .mouseEnteredAndExited, .cursorUpdate, .activeInKeyWindow, .inVisibleRect], owner: self))
    }

    override func cursorUpdate(with event: NSEvent) { NSCursor.crosshair.set() }

    override func mouseDown(with event: NSEvent) {
        NSEvent.isMouseCoalescingEnabled = false
        pad.down(point(event))
        needsDisplay = true
    }

    override func mouseDragged(with event: NSEvent) {
        pad.move(point(event))
        needsDisplay = true
    }

    override func mouseUp(with event: NSEvent) {
        NSEvent.isMouseCoalescingEnabled = true
        pad.move(point(event))
        pad.up()
        needsDisplay = true
    }

    override func rightMouseDown(with event: NSEvent) { pad.move(point(event)) }
    override func rightMouseUp(with event: NSEvent) { pad.move(point(event)) }
    override func otherMouseDown(with event: NSEvent) { pad.move(point(event)) }
    override func otherMouseUp(with event: NSEvent) { pad.move(point(event)) }
    override func mouseMoved(with event: NSEvent) { pad.move(point(event)) }
    override func mouseExited(with event: NSEvent) { pad.left() }

    override func tabletPoint(with event: NSEvent) {
        pad.move(point(event))
        needsDisplay = true
    }
}
