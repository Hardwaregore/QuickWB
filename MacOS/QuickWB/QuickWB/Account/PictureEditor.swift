import SwiftUI

/// The state of cropping one picture; nothing leaves this Mac until save().
@MainActor @Observable final class PictureEditor {
    let picture: PictureFile
    private(set) var crop: Crop
    private(set) var problem = ""
    let saving = Kit.Work()
    /// Leaves without the picture.
    let onCancel: () -> Void
    /// Stores the encoded picture. What went wrong, for the user; "" when it is stored.
    private let onSave: (PictureFile.Encoded) async -> String

    init(_ picture: PictureFile, onCancel: @escaping () -> Void, onSave: @escaping (PictureFile.Encoded) async -> String) {
        self.picture = picture
        self.onCancel = onCancel
        self.onSave = onSave
        crop = Crop.centredCrop(picture.width, picture.height)
    }

    /// Drag by points of a stage `view` points wide.
    func pan(_ dx: Double, _ dy: Double, view: Double) {
        guard view > 0 else { return }
        crop = Crop.panCrop(picture.width, picture.height, crop, dx, dy, view)
    }
    func setZoom(_ zoom: Double) { crop = Crop.zoomCrop(picture.width, picture.height, crop, zoom) }

    func cancel() { if !saving.busy { onCancel() } }

    func save() async {
        problem = ""
        do {
            problem = await onSave(try await picture.encodePicture(crop))
        } catch let error as PictureFile.Problem {
            problem = error.message
        } catch {
            problem = "The picture could not be prepared."
        }
    }
}

/// Drag the picture (or use the arrow keys), zoom with the slider, a pinch or + and -, and see it as a circle at the
/// sizes it is shown elsewhere.
struct PictureEditorView: View {
    @Bindable var editor: PictureEditor

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .top, spacing: 24) {
                PictureStage(editor: editor).frame(width: 264, height: 264)
                controls.frame(minWidth: 240, idealWidth: 240, maxWidth: .infinity, minHeight: 264, alignment: .topLeading)
            }
            VStack(alignment: .leading, spacing: 16) {
                PictureStage(editor: editor).frame(width: 264, height: 264).frame(maxWidth: .infinity)
                controls
            }
        }
    }

    private var controls: some View {
        VStack(alignment: .leading, spacing: 16) {
            Kit.Note("Drag the picture to place it. The arrow keys move it too.")
            VStack(alignment: .leading, spacing: 4) {
                Text("Zoom").font(.kitLabel).accessibilityHidden(true)
                Slider(value: Binding(get: { editor.crop.zoom }, set: { editor.setZoom($0) }), in: 1...Crop.maxZoom) { Text("Zoom") }
                    .labelsHidden()
                    .accessibilityValue("\(Int((editor.crop.zoom * 100).rounded()))%")
            }
            HStack(spacing: 10) {
                ForEach([56.0, 32], id: \.self) { side in
                    CropView(picture: editor.picture, crop: editor.crop).frame(width: side, height: side).background(Theme.surface3).clipShape(.circle)
                }
                Text("How others see it").font(.kitSmall).foregroundStyle(Theme.ink2)
            }
            .accessibilityHidden(true)
            Kit.ErrorLine(editor.problem)
            Spacer(minLength: 0)
            Kit.CardFooter {
                Kit.Button("Cancel", disabled: editor.saving.busy) { editor.cancel() }
                Kit.Button("Save picture", kind: .primary, busyLabel: "Saving…", work: editor.saving) { await editor.save() }
            }
        }
    }
}

/// The square cut-out, filling the view.
struct CropView: View {
    let picture: PictureFile
    let crop: Crop

    var body: some View {
        Canvas { ctx, size in
            let rect = Crop.cropRect(picture.width, picture.height, crop)
            guard rect.side > 0 else { return }
            let k = size.width / rect.side
            ctx.draw(
                Image(decorative: picture.image, scale: 1).interpolation(.high),
                in: CGRect(x: -rect.x * k, y: -rect.y * k, width: picture.width * k, height: picture.height * k))
        }
        .clipped()
    }
}

private struct PictureStage: View {
    let editor: PictureEditor
    @State private var dragged = CGSize.zero
    @State private var pinched = 1.0
    @State private var holding = false
    @FocusState private var focused: Bool

    var body: some View {
        GeometryReader { box in
            CropView(picture: editor.picture, crop: editor.crop)
                .background(Theme.surface3)
                // Everything outside the circle is veiled with the page's colour.
                .overlay {
                    Path { path in
                        path.addRect(CGRect(origin: .zero, size: box.size))
                        path.addEllipse(in: CGRect(origin: .zero, size: box.size))
                    }
                    .fill(Theme.bg.opacity(0.68), style: FillStyle(eoFill: true))
                    Circle().strokeBorder(.white.opacity(0.85), lineWidth: 1.5)
                }
                .contentShape(.rect)
                .gesture(
                    DragGesture(minimumDistance: 0)
                        .onChanged { drag in
                            holding = true
                            focused = true
                            editor.pan(drag.translation.width - dragged.width, drag.translation.height - dragged.height, view: box.size.width)
                            dragged = drag.translation
                        }
                        .onEnded { _ in
                            holding = false
                            dragged = .zero
                        }
                )
                .simultaneousGesture(
                    MagnifyGesture()
                        .onChanged { pinch in
                            guard pinch.magnification > 0 else { return }
                            editor.setZoom(editor.crop.zoom * pinch.magnification / pinched)
                            pinched = pinch.magnification
                        }
                        .onEnded { _ in pinched = 1 }
                )
                .focusable()
                .focused($focused)
                .focusEffectDisabled()
                .onKeyPress(phases: [.down, .repeat]) { press in key(press, box.size.width) }
        }
        .clipShape(.rect(cornerRadius: Theme.radius))
        .background { if focused { RoundedRectangle(cornerRadius: Theme.radius + 3).fill(Theme.accent.opacity(0.24)).padding(-3) } }
        .pointerStyle(holding ? .grabActive : .grabIdle)
        // (A turn later: see Kit.TextInput.)
        .onAppear { DispatchQueue.main.async { focused = true } }
        .accessibilityElement()
        .accessibilityLabel("Position of the picture")
        .accessibilityHint("Drag the picture to place it. The arrow keys move it too.")
        .accessibilityValue("\(Int((editor.crop.zoom * 100).rounded()))%")
        .accessibilityAdjustableAction { editor.setZoom(editor.crop.zoom + ($0 == .increment ? 0.1 : -0.1)) }
    }

    private func key(_ press: KeyPress, _ view: Double) -> KeyPress.Result {
        let step = press.modifiers.contains(.shift) ? 48.0 : 12
        switch press.key {
        case .leftArrow: editor.pan(-step, 0, view: view)
        case .rightArrow: editor.pan(step, 0, view: view)
        case .upArrow: editor.pan(0, -step, view: view)
        case .downArrow: editor.pan(0, step, view: view)
        default:
            switch press.characters {
            case "+", "=": editor.setZoom(editor.crop.zoom + 0.1)
            case "-": editor.setZoom(editor.crop.zoom - 0.1)
            default: return .ignored
            }
        }
        return .handled
    }
}
