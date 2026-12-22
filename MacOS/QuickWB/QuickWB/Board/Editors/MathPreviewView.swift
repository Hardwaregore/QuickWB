import AppKit
import SwiftUI

/// The card with the typeset text below the editor while its source has a formula in it. Presses go through to the board.
@MainActor final class MathPreviewView {
    let view = Host(rootView: Card(image: nil, size: .zero, errors: []))
    private var drawn = ""

    init() {
        view.isHidden = true
        view.setAccessibilityElement(true)
        view.setAccessibilityRole(.group)
        view.setAccessibilityLabel("Math preview")
    }

    func hide() { view.isHidden = true }

    /// `left`, `top`, `bottom`: the box of the text being typed, on the layer.
    func update(_ element: WBElement, _ text: String, left: Double, top: Double, bottom: Double, layer: Viewport, theme: ThemeName, images: ImageCache, ratio: Double) {
        guard let card = MathPreview.card(element, text, layer.w) else { return hide() }
        let key = [card.key, theme.rawValue, "\(ratio)", "\(MathEngine.mathGeneration())"].joined(separator: "\0")
        if key != drawn {
            drawn = key
            let options = RenderOptions(theme: theme, pixelRatio: ratio, images: images)
            let picture = Renderer.renderImage([card.element], card.camera, card.size, options, background: .none)
            view.rootView = Card(image: picture, size: CGSize(width: card.size.w, height: card.size.h), errors: card.errors)
        }
        view.isHidden = false
        let size = view.fittingSize
        let at = MathPreview.position(Viewport(w: size.width, h: size.height), left: left, top: top, bottom: bottom, layer: layer)
        view.frame = NSRect(origin: at.cg, size: size)
    }

    /// (A hosting view takes the presses that its content lets through.)
    final class Host: NSHostingView<Card> {
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
    }

    struct Card: View {
        let image: CGImage?
        let size: CGSize
        let errors: [String]

        var body: some View {
            VStack(alignment: .leading, spacing: 4) {
                if let image {
                    Image(decorative: image, scale: size.width > 0 ? CGFloat(image.width) / size.width : 1).accessibilityLabel("Typeset preview")
                        .accessibilityHidden(false)
                }
                ForEach(Array(errors.enumerated()), id: \.offset) { _, message in
                    Text(message).font(.kitSmall).foregroundStyle(Theme.danger).fixedSize(horizontal: false, vertical: true).frame(maxWidth: 320, alignment: .leading)
                }
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 9)
            .panelCard(cornerRadius: Theme.radiusSmall)
            .fixedSize()
            .allowsHitTesting(false)
        }
    }
}
