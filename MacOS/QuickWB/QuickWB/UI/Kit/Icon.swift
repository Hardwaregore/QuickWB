import AppKit
import SwiftUI

/// The web app's icon names (src/ui/icons.ts) as SF Symbols. The line samples of the style panel (dashes and
/// arrowheads) have no symbol that reads as a line, so they are drawn as on the web.
enum Icon: String, CaseIterable, Sendable {
    // tools
    case select, hand, pen, pencil, highlighter, eraser, rect, ellipse, diamond, line, arrow, text, note, image
    case lock, unlock, pin, solve, settings, graph, mouse, handwriting
    // accounts
    case user, boards, signout
    // home page
    case search, more, sort, people, eye, offline
    // actions
    case menu, undo, redo, plus, minus, fit, export, download, open, trash, copy, duplicate, paste, cut
    case front, back, forward, backward, sun, moon, help, close, check, crop, file, keyboard, send, group, ungroup
    // style
    case alignLeft = "align-left", alignCenter = "align-center", alignRight = "align-right"
    case dashSolid = "dash-solid", dashDashed = "dash-dashed", dashDotted = "dash-dotted"
    case headNone = "head-none", headArrow = "head-arrow", headTriangle = "head-triangle", headDot = "head-dot"
    case chevronDown = "chevron-down"
    // account page
    case chevronLeft = "chevron-left", chevronRight = "chevron-right", building, plug, shield, warning, key

    /// The SF Symbol, or nil for the drawn line samples.
    var symbol: String? {
        switch self {
        case .select: return "cursorarrow"
        case .hand: return "hand.raised"
        case .pen: return "pencil.tip"
        case .pencil: return "pencil"
        case .highlighter: return "highlighter"
        case .eraser: return "eraser"
        case .rect: return "rectangle"
        case .ellipse: return "circle"
        case .diamond: return "diamond"
        case .line: return "line.diagonal"
        case .arrow: return "arrow.up.right"
        case .text: return "textformat"
        case .note: return "note"
        case .image: return "photo"
        case .lock: return "lock"
        case .unlock: return "lock.open"
        case .pin: return "pin"
        case .solve: return "sparkles"
        case .settings: return "slider.horizontal.3"
        case .graph: return "chart.xyaxis.line"
        case .mouse: return "computermouse"
        case .handwriting: return "sum"
        case .user: return "person"
        case .boards: return "square.grid.2x2"
        case .signout: return "rectangle.portrait.and.arrow.right"
        case .search: return "magnifyingglass"
        case .more: return "ellipsis"
        case .sort: return "arrow.up.arrow.down"
        case .people: return "person.2"
        case .eye: return "eye"
        case .offline: return "icloud.slash"
        case .menu: return "line.3.horizontal"
        case .undo: return "arrow.uturn.backward"
        case .redo: return "arrow.uturn.forward"
        case .plus: return "plus"
        case .minus: return "minus"
        case .fit: return "arrow.up.left.and.down.right.and.arrow.up.right.and.down.left"
        case .export: return "square.and.arrow.up"
        case .download: return "square.and.arrow.down"
        case .open: return "folder"
        case .trash: return "trash"
        case .copy: return "square.on.square"
        case .duplicate: return "plus.square.on.square"
        case .paste: return "clipboard"
        case .cut: return "scissors"
        case .front: return "square.3.layers.3d.top.filled"
        case .back: return "square.3.layers.3d.bottom.filled"
        case .forward: return "square.2.layers.3d.top.filled"
        case .backward: return "square.2.layers.3d.bottom.filled"
        case .sun: return "sun.max"
        case .moon: return "moon"
        case .help: return "questionmark.circle"
        case .close: return "xmark"
        case .check: return "checkmark"
        case .crop: return "crop"
        case .file: return "doc"
        case .keyboard: return "keyboard"
        case .send: return "arrow.up"
        case .group: return "rectangle.3.group"
        case .ungroup: return "rectangle.3.group.dashed"
        case .alignLeft: return "text.alignleft"
        case .alignCenter: return "text.aligncenter"
        case .alignRight: return "text.alignright"
        case .chevronDown: return "chevron.down"
        case .chevronLeft: return "chevron.left"
        case .chevronRight: return "chevron.right"
        case .building: return "building.2"
        case .plug: return "powerplug"
        case .shield: return "shield"
        case .warning: return "exclamationmark.triangle"
        case .key: return "key"
        case .dashSolid, .dashDashed, .dashDotted, .headNone, .headArrow, .headTriangle, .headDot: return nil
        }
    }

    /// The icon of a tool in the toolbar.
    static func tool(_ id: ToolId) -> Icon { Icon(rawValue: id.rawValue) ?? .select }

    /// For NSMenu and AppKit controls: a template image, so it takes the colour of its surroundings.
    func nsImage(size: CGFloat = 14, weight: NSFont.Weight = .regular) -> NSImage? {
        if let symbol {
            return NSImage(systemSymbolName: symbol, accessibilityDescription: nil)?
                .withSymbolConfiguration(.init(pointSize: size, weight: weight))
        }
        let side = size * 1.3
        let image = NSImage(size: NSSize(width: side, height: side), flipped: true) { box in
            guard let ctx = NSGraphicsContext.current?.cgContext else { return false }
            for part in LineSample(icon: self).parts(in: box) {
                ctx.addPath(part.path.cgPath)
                if part.filled { ctx.fillPath() } else {
                    ctx.setLineWidth(part.width)
                    ctx.setLineCap(.round)
                    ctx.setLineJoin(.round)
                    ctx.strokePath()
                }
            }
            return true
        }
        image.isTemplate = true
        return image
    }
}

/// An icon in the size of the text around it, or `size` points (the web's px size reads about 0.8 of that here).
struct IconView: View {
    let icon: Icon
    var size: CGFloat = 15
    var weight: Font.Weight = .regular

    init(_ icon: Icon, size: CGFloat = 15, weight: Font.Weight = .regular) {
        self.icon = icon
        self.size = size
        self.weight = weight
    }

    var body: some View {
        Group {
            if let symbol = icon.symbol {
                Image(systemName: symbol).font(.system(size: size, weight: weight))
            } else {
                LineSample(icon: icon).frame(width: size * 1.3, height: size * 1.3)
            }
        }
        .accessibilityHidden(true)
    }
}

/// The dash and arrowhead samples, on the web's 24 x 24 grid.
private struct LineSample: View {
    let icon: Icon

    struct Part {
        var path: Path
        var filled = false
        var width: CGFloat = 0
    }

    func parts(in box: CGRect) -> [Part] {
        let k = min(box.width, box.height) / 24
        func p(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: box.minX + x * k, y: box.minY + y * k) }
        func line(_ points: [CGPoint]) -> Path { Path { $0.addLines(points) } }
        func strokes(_ path: Path, _ width: CGFloat = 1.75) -> Part { Part(path: path, width: width * k) }
        switch icon {
        case .dashDashed: return [strokes(Path { for x in [4, 10, 16] as [CGFloat] { $0.move(to: p(x, 12)); $0.addLine(to: p(x + 4, 12)) } })]
        case .dashDotted:
            return [Part(path: Path { for x in [4.5, 8.25, 12, 15.75, 19.5] as [CGFloat] { $0.addEllipse(in: CGRect(x: p(x - 1.3, 0).x, y: p(0, 10.7).y, width: 2.6 * k, height: 2.6 * k)) } }, filled: true)]
        case .headArrow: return [strokes(line([p(4, 12), p(19, 12)])), strokes(line([p(14.5, 7.5), p(19, 12), p(14.5, 16.5)]))]
        case .headTriangle: return [strokes(line([p(4, 12), p(14, 12)])), Part(path: line([p(14, 7.5), p(20, 12), p(14, 16.5)]), filled: true)]
        case .headDot: return [strokes(line([p(4, 12), p(15, 12)])), Part(path: Path(ellipseIn: CGRect(x: p(14.25, 0).x, y: p(0, 9.25).y, width: 5.5 * k, height: 5.5 * k)), filled: true)]
        default: return [strokes(line([p(4, 12), p(20, 12)]))]
        }
    }

    var body: some View {
        Canvas { ctx, size in
            for part in parts(in: CGRect(origin: .zero, size: size)) {
                if part.filled { ctx.fill(part.path, with: .foreground) }
                else { ctx.stroke(part.path, with: .foreground, style: StrokeStyle(lineWidth: part.width, lineCap: .round, lineJoin: .round)) }
            }
        }
    }
}
