import SwiftUI

/// The card at the left with the style of the selection, else of the tool in use (src/ui/stylepanel.ts): only the
/// sections that apply. It shows nothing when there is nothing to style, and scrolls in less room than it needs.
struct StylePanelView: View {
    let app: BoardApp

    static let width: CGFloat = 236

    var body: some View {
        if let content = app.chromeModel.style.content {
            ViewThatFits(in: .vertical) {
                sections(content)
                // No scroller: where it is always shown it takes a part of the width.
                ScrollView(.vertical) { sections(content) }.scrollIndicators(.never).scrollBounceBehavior(.basedOnSize)
            }
            .frame(width: Self.width)
            .background(StylePanelKeys(app: app))
            .clipShape(.rect(cornerRadius: Theme.chromeRadius))
            .panelCard()
            // Presses on it leave the text editor open (Board/Editors).
            .reportsChrome("style", .panel, in: app.chrome)
            .accessibilityElement(children: .contain)
            .accessibilityLabel("Style")
        }
    }

    private func sections(_ content: StyleContent) -> some View {
        StyleSections(app: app, model: app.chromeModel.style, content: content).padding(12)
    }
}

private struct StyleSections: View {
    let app: BoardApp
    let model: StylePanelModel
    let content: StyleContent

    private var needs: StyleNeeds { content.needs }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if needs.stroke { colors("Stroke", stroke: true, mixed: content.isMixed(.stroke)) }
            if needs.fill { colors("Fill", stroke: false, mixed: content.isMixed(.fill)) }
            if needs.width {
                StyleSection("Stroke width", mixed: content.isMixed(.width)) {
                    StyleSegments(label: "Stroke width", choices: StyleChoices.widths, value: content.isMixed(.width) ? nil : content.width) {
                        app.actions.setStyle(StylePatch(strokeWidth: Constants.strokeWidths[$0]))
                    } sample: { i in
                        Capsule().frame(width: 22, height: [1.5, 3, 5, 7.5][i])
                    }
                    .keyRing(model, .width)
                }
            }
            if needs.dash {
                StyleSection("Stroke style", mixed: content.isMixed(.dash)) {
                    StyleSegments(label: "Stroke style", choices: StyleChoices.dashes, value: content.isMixed(.dash) ? nil : content.dash) {
                        app.actions.setStyle(StylePatch(dash: $0))
                    } sample: { IconView($0 == .solid ? .dashSolid : $0 == .dashed ? .dashDashed : .dashDotted, size: 15) }
                    .keyRing(model, .dash)
                }
            }
            if needs.radius {
                slider("Corner radius", .radius, value: content.radius, range: 0...50, step: 1, mixed: content.isMixed(.radius), spoken: "\(content.radius)% of the shorter side")
            }
            if needs.arrows {
                StyleSection("Arrowheads", mixed: content.isMixed(.arrowStart) || content.isMixed(.arrowEnd)) {
                    VStack(spacing: 6) {
                        heads("Start", content.isMixed(.arrowStart) ? nil : content.arrowStart, flipped: true) { StylePatch(arrowStart: $0) }.keyRing(model, .arrowStart)
                        heads("End", content.isMixed(.arrowEnd) ? nil : content.arrowEnd, flipped: false) { StylePatch(arrowEnd: $0) }.keyRing(model, .arrowEnd)
                    }
                }
            }
            if needs.font { text }
            slider("Opacity", .opacity, value: content.opacity, range: 0...100, step: 5, mixed: content.isMixed(.opacity), spoken: "\(content.opacity)%")
            if needs.layers { layers }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func colors(_ label: String, stroke: Bool, mixed: Bool) -> some View {
        let (colors, value) = StylePanel.swatches(stroke: stroke, content)
        let known = colors.contains { $0.lowercased() == value.lowercased() }
        return StyleSection(label, mixed: mixed) {
            StyleSwatches(label: label, colors: colors, value: mixed ? nil : value, theme: app.state.theme) {
                StylePanel.colorName($0, stroke: stroke)
            } pick: { model.pick($0, stroke: stroke) }
                .keyRing(model, stroke ? .stroke : .fill)
        } extra: {
            CustomColorChip(label: label, color: !mixed && !known && StylePanel.isHex(value) ? value : nil, theme: app.state.theme) {
                model.openColorPanel(stroke: stroke)
            }
            .keyRing(model, stroke ? .strokeCustom : .fillCustom)
        }
    }

    private func slider(_ label: String, _ which: StylePanelModel.Slider, value: Int, range: ClosedRange<Int>, step: Int, mixed: Bool, spoken: String) -> some View {
        StyleSection(label) {
            HStack(spacing: 10) {
                StyleSlider(label: label, value: value, range: range, step: step, spoken: mixed ? "Mixed" : spoken) { model.beginDrag(which) }
                    onChange: { model.slide(which, $0) }
                    onEnd: { model.endDrag() }
                Text(mixed ? "Mixed" : "\(value)%")
                    .font(.system(size: 12)).monospacedDigit().foregroundStyle(Theme.ink2)
                    .frame(minWidth: 34, alignment: .trailing)
                    .accessibilityHidden(true)
            }
            .keyRing(model, which == .radius ? .radius : .opacity)
        }
    }

    private func heads(_ title: String, _ value: ArrowHead?, flipped: Bool, _ patch: @escaping (ArrowHead) -> StylePatch) -> some View {
        StyleSegments(label: "\(title) arrowhead", choices: StyleChoices.heads(title), value: value) { app.actions.setStyle(patch($0)) } sample: { head in
            IconView([.none: .headNone, .arrow: .headArrow, .triangle: .headTriangle, .dot: .headDot][head] ?? .headNone, size: 15)
                .scaleEffect(x: flipped ? -1 : 1)
        }
    }

    private var text: some View {
        StyleSection("Text", mixed: content.isMixed(.fontSize) || content.isMixed(.fontFamily) || content.isMixed(.textAlign)) {
            VStack(spacing: 6) {
                StyleSegments(label: "Font size", choices: StyleChoices.sizes, value: content.isMixed(.fontSize) ? nil : content.fontSize) {
                    app.actions.setStyle(StylePatch(fontSize: Constants.fontSizes[$0]))
                } sample: { Text(["S", "M", "L", "XL"][$0]).font(.system(size: 12, weight: .semibold)) }
                    .keyRing(model, .fontSize)
                StyleSegments(label: "Font family", choices: StyleChoices.families, value: content.isMixed(.fontFamily) ? nil : content.fontFamily) {
                    app.actions.setStyle(StylePatch(fontFamily: $0))
                } sample: { family in
                    Text("Aa").font(family == .serif ? .custom("Georgia", size: 13).weight(.medium) : family == .mono ? .system(size: 12, weight: .medium, design: .monospaced) : .system(size: 12, weight: .semibold))
                }
                .keyRing(model, .fontFamily)
                StyleSegments(label: "Text alignment", choices: StyleChoices.aligns, value: content.isMixed(.textAlign) ? nil : content.textAlign) {
                    app.actions.setStyle(StylePatch(textAlign: $0))
                } sample: { IconView($0 == .left ? .alignLeft : $0 == .center ? .alignCenter : .alignRight, size: 13, weight: .medium) }
                    .keyRing(model, .textAlign)
                if needs.equation { EquationModeSwitch().keyRing(model, .equation) }
            }
        }
    }

    private var layers: some View {
        StyleSection("Layers & actions") {
            HStack(spacing: 0) {
                let shown = StyleAction.shown(content)
                ForEach(shown, id: \.self) { action in
                    if action == .duplicate { ChromeSeparator(height: 16, margin: 1) }
                    ChromeButton(action.label, icon: action.icon, command: action.command, keys: action.keys, size: 13, side: min(28, 208 / CGFloat(shown.count)), danger: action == .delete) {
                        action.run(app.actions)
                    }
                    .keyRing(model, .action(action))
                    if action != shown.last { Spacer(minLength: 0) }
                }
            }
        }
    }
}

/// Text boxes are typed as equations: a setting of this Mac (src/core/appprefs.ts), also in Settings.
private struct EquationModeSwitch: View {
    @State private var hovered = false

    var body: some View {
        let on = ChromeWatch.shared.equationMode
        HStack(spacing: 8) {
            Text("Equation mode").font(.system(size: 12)).foregroundStyle(hovered ? Theme.ink : Theme.ink2)
            Spacer(minLength: 0)
            Kit.SwitchButton("Equation mode", checked: on) { ChromeWatch.shared.setEquationMode($0) }.controlSize(.mini)
        }
        .frame(height: 26)
        .contentShape(.rect)
        .onTapGesture { ChromeWatch.shared.setEquationMode(!on) }
        .onHover { hovered = $0 }
    }
}

enum StyleChoices {
    static let widths = ["Thin", "Medium", "Bold", "Extra bold"].enumerated().map { StyleChoice(value: $0.offset, label: $0.element) }
    static let dashes = [Dash.solid, .dashed, .dotted].map { StyleChoice(value: $0, label: $0.rawValue.capitalized) }
    static let sizes = ["small", "medium", "large", "extra large"].enumerated().map { StyleChoice(value: $0.offset, label: "Font size \($0.element)") }
    static let families: [StyleChoice<FontFamily>] = [.init(value: .sans, label: "Sans-serif"), .init(value: .serif, label: "Serif"), .init(value: .mono, label: "Monospace")]
    static let aligns = [TextAlign.left, .center, .right].map { StyleChoice(value: $0, label: "Align \($0.rawValue)") }
    static let headKinds: [ArrowHead] = [.none, .arrow, .triangle, .dot]
    static func heads(_ title: String) -> [StyleChoice<ArrowHead>] { headKinds.map { StyleChoice(value: $0, label: "\(title): \($0.rawValue.capitalized)") } }
}
