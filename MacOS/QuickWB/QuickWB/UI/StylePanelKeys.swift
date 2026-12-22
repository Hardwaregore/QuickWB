import AppKit
import SwiftUI

/// The style panel from the keyboard while text is edited: Tab in the text goes to the panel and on through its
/// controls, arrows change them, Space or Return presses them. Escape, Command-Return and typing are the text editor's
/// (TextEditorController.keyElsewhere). It works without Full Keyboard Access, which is off on most Macs.
struct StylePanelKeys: NSViewRepresentable {
    let app: BoardApp

    func makeNSView(context: Context) -> KeyView { KeyView() }
    func updateNSView(_ view: KeyView, context: Context) {
        view.app = app
        app.textEditor?.focusPanel = { [weak view] backwards in view?.take(backwards: backwards) ?? false }
    }

    final class KeyView: NSView {
        weak var app: BoardApp?
        private var taking = false

        override var acceptsFirstResponder: Bool { taking }
        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        private var model: StylePanelModel? { app?.chromeModel.style }

        /// The first control (the last one going backwards) gets the keys. False when there is none.
        func take(backwards: Bool) -> Bool {
            guard let window, let model, let content = model.content else { return false }
            let controls = StylePanelKeyboard.controls(content)
            guard let control = backwards ? controls.last : controls.first else { return false }
            taking = true
            defer { taking = false }
            guard window.makeFirstResponder(self) else { return false }
            model.keyControl = control
            return true
        }

        override func resignFirstResponder() -> Bool {
            model?.keyControl = nil
            return super.resignFirstResponder()
        }

        override func keyDown(with event: NSEvent) {
            guard let app, let model, let content = model.content, let control = model.keyControl else { return super.keyDown(with: event) }
            let key = KeyLike(event)
            let controls = StylePanelKeyboard.controls(content)
            switch key.key {
            case "Tab":
                let next = (controls.firstIndex(of: control) ?? 0) + (key.shift ? -1 : 1)
                if controls.indices.contains(next) { model.keyControl = controls[next] } else { app.textEditor?.backToText() }
            case "ArrowLeft", "ArrowUp": StylePanelKeyboard.step(control, -1, app, content)
            case "ArrowRight", "ArrowDown": StylePanelKeyboard.step(control, 1, app, content)
            case "Home": StylePanelKeyboard.step(control, -StyleSteps.toTheEnd, app, content)
            case "End": StylePanelKeyboard.step(control, StyleSteps.toTheEnd, app, content)
            case " ", "Enter": StylePanelKeyboard.press(control, app)
            default: super.keyDown(with: event)
            }
        }
    }
}

@MainActor enum StylePanelKeyboard {
    /// The stops of the Tab key, top to bottom.
    static func controls(_ content: StyleContent) -> [StyleControl] {
        let n = content.needs
        var out: [StyleControl] = []
        if n.stroke { out += [.strokeCustom, .stroke] }
        if n.fill { out += [.fillCustom, .fill] }
        if n.width { out.append(.width) }
        if n.dash { out.append(.dash) }
        if n.radius { out.append(.radius) }
        if n.arrows { out += [.arrowStart, .arrowEnd] }
        if n.font { out += [.fontSize, .fontFamily, .textAlign] }
        if n.equation { out.append(.equation) }
        out.append(.opacity)
        if n.layers { out += StyleAction.shown(content).map(StyleControl.action) }
        return out
    }

    /// An arrow key: the next choice of a row, one step of a slider. Home and End: `StyleSteps.toTheEnd`.
    static func step(_ control: StyleControl, _ by: Int, _ app: BoardApp, _ content: StyleContent) {
        let model = app.chromeModel.style, actions = app.actions!
        switch control {
        case .stroke, .fill:
            let stroke = control == .stroke
            let (colors, value) = StylePanel.swatches(stroke: stroke, content)
            let now = colors.first { $0.lowercased() == value.lowercased() }
            if let next = StyleSteps.next(colors, from: now, by) { model.pick(next, stroke: stroke) }
        case .width:
            if let next = StyleSteps.next(Array(Constants.strokeWidths.indices), from: content.width, by) { actions.setStyle(StylePatch(strokeWidth: Constants.strokeWidths[next])) }
        case .dash: if let next = StyleSteps.next([.solid, .dashed, .dotted], from: content.dash, by) { actions.setStyle(StylePatch(dash: next)) }
        case .radius: model.slide(.radius, max(0, min(50, content.radius + by)))
        case .opacity: model.slide(.opacity, max(0, min(100, content.opacity + 5 * by)))
        case .arrowStart: if let next = StyleSteps.next(StyleChoices.headKinds, from: content.arrowStart, by) { actions.setStyle(StylePatch(arrowStart: next)) }
        case .arrowEnd: if let next = StyleSteps.next(StyleChoices.headKinds, from: content.arrowEnd, by) { actions.setStyle(StylePatch(arrowEnd: next)) }
        case .fontSize:
            if let next = StyleSteps.next(Array(Constants.fontSizes.indices), from: content.fontSize, by) { actions.setStyle(StylePatch(fontSize: Constants.fontSizes[next])) }
        case .fontFamily: if let next = StyleSteps.next([.sans, .serif, .mono], from: content.fontFamily, by) { actions.setStyle(StylePatch(fontFamily: next)) }
        case .textAlign: if let next = StyleSteps.next([.left, .center, .right], from: content.textAlign, by) { actions.setStyle(StylePatch(textAlign: next)) }
        case .strokeCustom, .fillCustom, .equation, .action: break
        }
    }

    /// Space or Return.
    static func press(_ control: StyleControl, _ app: BoardApp) {
        switch control {
        case .strokeCustom: app.chromeModel.style.openColorPanel(stroke: true)
        case .fillCustom: app.chromeModel.style.openColorPanel(stroke: false)
        case .equation: ChromeWatch.shared.setEquationMode(!AppPrefs.equationMode())
        case .action(let action): action.run(app.actions)
        default: break
        }
    }
}

extension View {
    /// A focus ring while this control has the keys of StylePanelKeys.
    func keyRing(_ model: StylePanelModel, _ control: StyleControl) -> some View {
        overlay {
            if model.keyControl == control {
                RoundedRectangle(cornerRadius: 9).strokeBorder(Theme.accent, lineWidth: 2).padding(-4).allowsHitTesting(false)
            }
        }
    }
}
