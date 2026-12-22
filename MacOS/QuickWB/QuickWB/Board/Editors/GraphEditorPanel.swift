import AppKit
import SwiftUI

/// The panel of a selected graph, docked at the side of the window where it covers less of it (src/graph/editor.ts,
/// graph.css). Put it over the canvas, filling the window, in the space named ChromeLayout.space. Nothing is shown
/// without a graph to edit, and presses beside the card go through.
struct GraphEditorPanel: View {
    static let chromeId = "graph"
    let app: BoardApp

    var body: some View {
        if let model = app.graphEditor {
            GeometryReader { geometry in
                if let shown = model.shown {
                    // Between the cards at the top and the zoom controls.
                    let room = geometry.size.height - WindowMetrics.titleBar - Theme.gap - WindowMetrics.barHeight - 8
                    GraphCard(model: model, shown: shown, maxHeight: max(120, room))
                        .reportsChrome(Self.chromeId, .panel, in: app.chrome)
                        .padding(.top, WindowMetrics.titleBar)
                        .padding(.horizontal, Theme.gap)
                        .frame(maxWidth: .infinity, alignment: model.dockRight ? .topTrailing : .topLeading)
                        .transition(.asymmetric(insertion: .opacity, removal: .identity))
                }
            }
            .animation(.easeOut(duration: 0.14), value: model.shown?.id)
        }
    }
}

private struct GraphCard: View {
    let model: GraphEditorModel
    let shown: GraphEditorModel.Shown
    let maxHeight: CGFloat
    @State private var content: CGFloat = 0
    @State private var bodyFrame = CGRect.zero
    @State private var stage = GraphFieldStage()

    private static let space = "quickwb.graph.card"

    var body: some View {
        VStack(spacing: 0) {
            fold
            if !model.collapsed {
                ScrollView(.vertical) {
                    sections.padding(EdgeInsets(top: 2, leading: 10, bottom: 10, trailing: 10))
                        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { content = $0 }
                }
                .scrollBounceBehavior(.basedOnSize)
                .frame(height: min(content, max(60, maxHeight - 38)))
                .onGeometryChange(for: CGRect.self) { $0.frame(in: .named(Self.space)) } action: { bodyFrame = $0 }
            }
        }
        .frame(width: model.collapsed ? nil : GraphEditorModel.panelPx)
        .fixedSize(horizontal: model.collapsed, vertical: false)
        .overlay(alignment: .top) {
            GeometryReader { g in GraphFieldStageView(stage: stage).frame(width: g.size.width, height: g.size.height + GraphFieldStage.below) }
        }
        .coordinateSpace(.named(Self.space))
        .panelCard()
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Graph")
    }

    private var fold: some View {
        Button { model.toggleCollapsed() } label: {
            HStack(spacing: 10) {
                Text(model.collapsed ? "Edit graph" : "Graph").font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.ink)
                if !model.collapsed { Spacer(minLength: 0) }
                IconView(.chevronDown, size: 12, weight: .semibold).foregroundStyle(Theme.ink2).rotationEffect(.degrees(model.collapsed ? 0 : 180))
            }
            .padding(.leading, 12).padding(.trailing, 12)
            .frame(height: WindowMetrics.barHeight)
            .contentShape(.rect)
        }
        .buttonStyle(GraphFoldStyle())
        .accessibilityValue(model.collapsed ? "Closed" : "Open")
    }

    private var sections: some View {
        VStack(alignment: .leading, spacing: 10) {
            let id = shown.id
            GraphFieldBox {
                GraphTextField(focus: model.focus, stop: .title, label: "Graph title", placeholder: "Title", limit: Serialize.graphLimits.labelChars, text: shown.title, focused: $0) {
                    { model.setTitle(id, $0) }
                }
            }
            if !shown.curves.isEmpty {
                VStack(spacing: 6) {
                    ForEach(Array(shown.curves.enumerated()), id: \.offset) { index, curve in
                        GraphCurveRow(model: model, shown: shown, index: index, curve: curve, stage: stage, space: Self.space, bodyFrame: bodyFrame)
                    }
                }
                .accessibilityElement(children: .contain)
                .accessibilityLabel("Expressions")
            }
            Button("+ Add expression") { model.addCurve() }.buttonStyle(GraphTextButtonStyle()).disabled(!model.canAdd).accessibilityLabel("Add expression")
            if !shown.params.isEmpty {
                line
                VStack(spacing: 10) {
                    ForEach(shown.params, id: \.name) { GraphParamRow(model: model, id: id, param: GraphModel.cleanParam($0)) }
                }
                .accessibilityElement(children: .contain)
                .accessibilityLabel("Sliders")
            }
            views
            line
            actions
        }
    }

    private var line: some View { Rectangle().fill(Theme.border).frame(height: 1) }

    private var views: some View {
        HStack(spacing: 4) {
            Button(model.exploring ? "Done" : "Explore") { model.toggleExplore() }
                .buttonStyle(GraphTextButtonStyle(on: model.exploring))
                .help(shown.threeD ? "Drag to turn, scroll to zoom" : "Drag to pan, scroll to zoom")
                .accessibilityLabel(model.exploring ? "Done exploring" : shown.threeD ? "Explore: drag to turn, scroll to zoom" : "Explore: drag to pan, scroll to zoom")
                .accessibilityAddTraits(model.exploring ? .isSelected : [])
            Spacer(minLength: 0)
            Kit.IconButton("Zoom graph out", icon: .minus) { model.zoom(1.25) }
            Kit.IconButton("Zoom graph in", icon: .plus) { model.zoom(0.8) }
            Button("Reset") { model.resetView() }.buttonStyle(GraphTextButtonStyle()).help("Reset view").accessibilityLabel("Reset view")
            if !shown.threeD {
                Button("1:1") { model.square() }.buttonStyle(GraphTextButtonStyle()).help("Equal axis scales").accessibilityLabel("Equal axis scales")
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("View")
    }

    private var actions: some View {
        HStack(spacing: 4) {
            Spacer(minLength: 0)
            Kit.IconButton("Send to back", icon: .back, keys: "Shift+[") { model.perform { $0.reorder(.back) } }
            Kit.IconButton("Bring to front", icon: .front, keys: "Shift+]") { model.perform { $0.reorder(.front) } }
            Kit.IconButton("Duplicate", icon: .duplicate, command: .duplicate) { model.perform { $0.duplicateSelection() } }
            Kit.IconButton("Lock (right-click to unlock)", icon: .lock) { model.perform { $0.lockSelection() } }
            Kit.IconButton("Delete", icon: .trash, command: .delete) { model.perform { $0.deleteSelection() } }.modifier(GraphDanger())
        }
        .padding(.top, -2)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Graph actions")
    }
}

/// Red under the pointer.
private struct GraphDanger: ViewModifier {
    @State private var hovered = false
    func body(content: Content) -> some View {
        content.background { if hovered { RoundedRectangle(cornerRadius: Theme.radiusSmall).fill(Theme.dangerWash) } }
            .overlay { if hovered { IconView(.trash, size: 14, weight: .medium).foregroundStyle(Theme.dangerText).allowsHitTesting(false) } }
            .onHover { hovered = $0 }
    }
}

private struct GraphFoldStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View { Look(configuration: configuration) }
    private struct Look: View {
        let configuration: Configuration
        @State private var hovered = false
        var body: some View {
            configuration.label
                .background(Theme.ink.opacity(configuration.isPressed ? 0.1 : hovered ? 0.05 : 0), in: .rect(cornerRadius: Theme.chromeRadius))
                .onHover { hovered = $0 }
        }
    }
}

/// The outline of a field.
private struct GraphFieldBox<Content: View>: View {
    var height: CGFloat = 28
    var invalid = false
    var padding: CGFloat = 6
    @ViewBuilder let content: (Binding<Bool>) -> Content
    @State private var focused = false
    @State private var hovered = false

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.radiusSmall)
        content($focused)
            .padding(.horizontal, padding)
            .frame(maxWidth: .infinity)
            .frame(height: height)
            .background(Theme.surface, in: shape)
            .overlay {
                shape.strokeBorder(invalid ? Theme.danger : focused ? Theme.accent : hovered ? Theme.fieldLineHover : Theme.fieldLine, lineWidth: focused ? 1.5 : 1)
                    .allowsHitTesting(false)
            }
            .contentShape(shape)
            .onHover { hovered = $0 }
    }
}

private struct GraphCurveRow: View {
    let model: GraphEditorModel
    let shown: GraphEditorModel.Shown
    let index: Int
    let curve: GraphCurve
    let stage: GraphFieldStage
    let space: String
    let bodyFrame: CGRect
    @State private var frame = CGRect.zero
    @State private var height: CGFloat = 34

    var body: some View {
        let n = index + 1, error = GraphModel.curveError(curve, shown.params)
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 4) {
                swatch(n)
                GraphFieldBox(height: height, invalid: error != nil, padding: 0) { focused in
                    GraphExpression(
                        focus: model.focus, stage: stage, index: index, line: GraphModel.curveToLine(curve), theme: shown.theme, error: error, frame: frame, body_: bodyFrame,
                        focused: focused, height: $height
                    ) {
                        guard let ref = model.curveRef(index) else { return { _ in } }
                        return { model.setLine(ref, $0) }
                    }
                    .onGeometryChange(for: CGRect.self) { $0.frame(in: .named(space)) } action: { frame = $0 }
                }
                Kit.IconButton("Remove expression \(n)", icon: .close, size: 12) { model.removeCurve(index) }
            }
            if let error {
                Text(error).font(.system(size: 11)).foregroundStyle(Theme.dangerText).fixedSize(horizontal: false, vertical: true).padding(.leading, 28)
            }
            if curve.kind == .parametric || curve.kind == .polar {
                HStack(spacing: 5) {
                    Text("t from")
                    bound(.tMin, .tMin(index), "Start of t of expression \(n)")
                    Text("to")
                    bound(.tMax, .tMax(index), "End of t of expression \(n)")
                }
                .font(.system(size: 11)).foregroundStyle(Theme.ink2).padding(.leading, 28)
            }
        }
    }

    private func swatch(_ n: Int) -> some View {
        let name = GraphEditorModel.colorNames[curve.color] ?? curve.color
        return Button { model.nextColor(index) } label: {
            Circle().fill(Theme.boardColor(curve.color, shown.theme) ?? Theme.ink).frame(width: 14, height: 14).frame(width: 24, height: 24).contentShape(.circle)
        }
        .buttonStyle(GraphRoundStyle())
        .help("\(name). Press for the next colour")
        .accessibilityLabel("Colour of expression \(n): \(name). Change")
    }

    private func bound(_ which: GraphEditorModel.Bound, _ stop: GraphFocus.Stop, _ label: String) -> some View {
        GraphFieldBox(height: 24, padding: 3) {
            GraphTextField(focus: model.focus, stop: stop, label: label, text: GraphEditorModel.boundText(curve, which), focused: $0) {
                guard let ref = model.curveRef(index) else { return { _ in } }
                return { model.setBound(ref, which, $0) }
            }
        }
    }
}

private struct GraphRoundStyle: ButtonStyle {
    var line = false
    func makeBody(configuration: Configuration) -> some View { Look(line: line, configuration: configuration) }
    private struct Look: View {
        let line: Bool
        let configuration: Configuration
        @State private var hovered = false
        var body: some View {
            configuration.label
                .background(Theme.ink.opacity(configuration.isPressed ? 0.14 : hovered ? 0.07 : 0), in: .circle)
                .overlay { if line { Circle().strokeBorder(Theme.border).allowsHitTesting(false) } }
                .onHover { hovered = $0 }
        }
    }
}

private struct GraphParamRow: View {
    let model: GraphEditorModel
    let id: String
    let param: GraphParam

    var body: some View {
        let name = param.name, playing = model.playing.contains(name), open = model.openRanges.contains(name)
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 4) {
                Button { model.togglePlay(name) } label: {
                    Image(systemName: playing ? "pause.fill" : "play.fill").font(.system(size: 9)).foregroundStyle(Theme.ink).offset(x: playing ? 0 : 0.5)
                        .frame(width: 24, height: 24).contentShape(.circle)
                }
                .buttonStyle(GraphRoundStyle(line: true))
                .help(playing ? "Stop" : "Animate \(name)")
                .accessibilityLabel("Animate \(name)")
                .accessibilityAddTraits(playing ? .isSelected : [])
                Text("\(name) =").font(.kitMono).foregroundStyle(Theme.ink).fixedSize().padding(.horizontal, 2)
                field(.value, .value(name), "Value of \(name)", param.value, height: 28)
                Button("⋯") { model.toggleRange(name) }
                    .buttonStyle(GraphTextButtonStyle(on: open)).help("Range of \(name)").accessibilityLabel("Range of \(name)").accessibilityValue(open ? "Open" : "Closed")
            }
            GraphSlider(focus: model.focus, param: param) { model.setParam(id, name, .value, $0) } onEnd: { model.commit() }
            if open {
                HStack(spacing: 5) {
                    Text("min")
                    field(.min, .min(name), "Minimum of \(name)", param.min, height: 24)
                    Text("max")
                    field(.max, .max(name), "Maximum of \(name)", param.max, height: 24)
                    Text("step")
                    field(.step, .step(name), "Step of \(name)", param.step, height: 24)
                }
                .font(.system(size: 11)).foregroundStyle(Theme.ink2).padding(.leading, 28)
            }
        }
    }

    private func field(_ which: GraphEditorModel.ParamField, _ stop: GraphFocus.Stop, _ label: String, _ value: Double, height: CGFloat) -> some View {
        GraphFieldBox(height: height, padding: height < 28 ? 3 : 6) {
            GraphTextField(focus: model.focus, stop: stop, label: label, text: GraphModel.formatNumber(value), focused: $0) {
                { model.enter(id, param.name, which, $0) }
            }
        }
    }
}
