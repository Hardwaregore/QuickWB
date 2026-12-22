import AppKit
import SwiftUI

/// The colours and sizes of the interface: the custom properties of src/styles.css and kit.css, light and dark.
/// They follow the appearance of the window they are drawn in (WindowModel.theme sets it), so a view never asks
/// which theme is on. `Color` means a board colour string in this module: write `SwiftUI.Color` for this kind.
enum Theme {
    /// Page background.
    static let bg = color(\.bg)
    /// Text; also the fill of the active tool.
    static let ink = color(\.ink)
    /// Secondary text, idle icons.
    static let ink2 = color(\.ink2)
    /// Disabled, hints.
    static let ink3 = color(\.ink3)
    /// Cards and panels.
    static let surface = color(\.surface)
    /// Hover, quiet fills.
    static let surface2 = color(\.surface2)
    /// Pressed, tracks.
    static let surface3 = color(\.surface3)
    /// The solid background of a panel with dense text on it (where glass would be hard to read).
    static let card = surface
    static let border = color(\.border)
    /// Only the primary action, focus and selection.
    static let accent = color(\.accent)
    /// Text on `accent`.
    static let accentInk = color(\.accentInk)
    static let danger = color(\.danger)
    /// Text on `danger`.
    static let dangerInk = color(\.dangerInk)
    /// The outline of a field: a hairline would be too faint to find it by.
    static let fieldLine = color { $0.mix($0.ink, 0.26, $0.surface) }
    static let fieldLineHover = color { $0.mix($0.ink, 0.46, $0.surface) }
    /// Links: the accent, a little darker in the light theme so small text has 4.5:1.
    static let link = color(\.link)
    static let accentWash = color { $0.mix($0.accent, 0.13, $0.surface) }
    static let dangerWash = color { $0.mix($0.danger, 0.12, $0.surface) }
    static let dangerText = color { $0.mix($0.danger, 0.86, $0.ink) }
    static let dangerLine = color { $0.mix($0.danger, 0.45, $0.border) }
    /// Drawn with `Theme.shadow` under floating cards that are not glass.
    static let shadow = color(\.shadow)

    static let radius: CGFloat = 10
    static let radiusSmall: CGFloat = 7
    /// Floating cards over the board.
    static let chromeRadius: CGFloat = 14
    /// Distance of floating cards from the window's edges.
    static let gap: CGFloat = 12
    /// Space inside the cards of a page.
    static let pad: CGFloat = 20

    /// One theme's values, for code that draws for a theme rather than in a window (thumbnails, tests).
    struct Palette: Sendable {
        let bg, ink, ink2, ink3, surface, surface2, surface3, border, accent, accentInk, danger, dangerInk, shadow: RGBA
        var link: RGBA { mix(accent, 0.84, ink) }

        /// CSS `color-mix(in srgb, a <share>, b)`.
        func mix(_ a: RGBA, _ share: Double, _ b: RGBA) -> RGBA {
            func m(_ k: KeyPath<RGBA, Double>) -> Double { a[keyPath: k] * share + b[keyPath: k] * (1 - share) }
            return RGBA(r: m(\.r), g: m(\.g), b: m(\.b), a: m(\.a))
        }

        /// Increase Contrast: secondary text and lines come closer to the ink.
        var highContrast: Palette {
            Palette(
                bg: bg, ink: ink, ink2: mix(ink, 0.6, ink2), ink3: ink2, surface: surface, surface2: surface2, surface3: surface3,
                border: mix(ink, 0.5, surface), accent: mix(accent, 0.8, ink), accentInk: accentInk, danger: mix(danger, 0.85, ink),
                dangerInk: dangerInk, shadow: shadow)
        }

        static let light = Palette(
            bg: .hex(0xffffff), ink: .hex(0x1b1b1f), ink2: .hex(0x5c5f66), ink3: .hex(0x9a9da5), surface: .hex(0xffffff),
            surface2: .hex(0xf3f4f6), surface3: .hex(0xe8e9ed), border: .hex(0xe3e4e8), accent: .hex(0x2f6fed), accentInk: .hex(0xffffff),
            danger: .hex(0xd92d20), dangerInk: .hex(0xffffff), shadow: RGBA(r: 15 / 255, g: 17 / 255, b: 23 / 255, a: 0.1))
        static let dark = Palette(
            bg: .hex(0x17171a), ink: .hex(0xececf1), ink2: .hex(0xa3a6af), ink3: .hex(0x6b6e77), surface: .hex(0x232328),
            surface2: .hex(0x2e2e35), surface3: .hex(0x3a3a42), border: .hex(0x36363d), accent: .hex(0x6b9bff), accentInk: .hex(0x0d1220),
            danger: .hex(0xff6b5e), dangerInk: .hex(0x1a0d0b), shadow: RGBA(r: 0, g: 0, b: 0, a: 0.35))

        static func of(_ theme: ThemeName) -> Palette { theme == .dark ? dark : light }
    }

    struct RGBA: Equatable, Sendable {
        var r, g, b, a: Double
        static func hex(_ v: UInt32) -> RGBA {
            RGBA(r: Double(v >> 16 & 0xff) / 255, g: Double(v >> 8 & 0xff) / 255, b: Double(v & 0xff) / 255, a: 1)
        }
        var nsColor: NSColor { NSColor(srgbRed: r, green: g, blue: b, alpha: a) }
    }

    /// The AppKit twin of a colour above: `Theme.nsColor(\.accent)`.
    static func nsColor(_ pick: @escaping @Sendable (Palette) -> RGBA) -> NSColor {
        NSColor(name: nil) { appearance in
            let match = appearance.bestMatch(from: [.aqua, .darkAqua, .accessibilityHighContrastAqua, .accessibilityHighContrastDarkAqua])
            switch match {
            case .darkAqua?: return pick(.dark).nsColor
            case .accessibilityHighContrastDarkAqua?: return pick(Palette.dark.highContrast).nsColor
            case .accessibilityHighContrastAqua?: return pick(Palette.light.highContrast).nsColor
            default: return pick(.light).nsColor
            }
        }
    }

    private static func color(_ pick: @escaping @Sendable (Palette) -> RGBA) -> SwiftUI.Color {
        SwiftUI.Color(nsColor: nsColor(pick))
    }

    /// A board colour string (`ink`, `transparent`, `#rrggbb`, `#rrggbbaa`, `#rgb`) as it looks in `theme`; nil for
    /// `transparent` and for anything that is not a colour.
    static func boardColor(_ value: Color, _ theme: ThemeName) -> SwiftUI.Color? {
        let text = value == "ink" ? ThemeColors.of(theme).ink : value
        guard text.hasPrefix("#") else { return nil }
        var digits = Array(text.utf8.dropFirst())
        if digits.count == 3 { digits = digits.flatMap { [$0, $0] } }
        guard digits.count == 6 || digits.count == 8, let v = UInt32(String(decoding: digits, as: UTF8.self), radix: 16) else { return nil }
        let rgba = digits.count == 6 ? v << 8 | 0xff : v
        var c = RGBA.hex(rgba >> 8)
        c.a = Double(rgba & 0xff) / 255
        return SwiftUI.Color(nsColor: c.nsColor)
    }

    /// The theme of this Mac (osTheme of io/persist.ts): what a board without a theme of its own starts with.
    @MainActor static var ofSystem: ThemeName {
        NSApplication.shared.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? .dark : .light
    }

    static func appearance(_ theme: ThemeName) -> NSAppearance? { NSAppearance(named: theme == .dark ? .darkAqua : .aqua) }
}

/// Text styles of pages and dialogs.
extension Font {
    static let kitTitle = Font.system(size: 22, weight: .semibold)
    static let kitCardTitle = Font.system(size: 14, weight: .semibold)
    static let kitBody = Font.system(size: 13)
    static let kitLabel = Font.system(size: 13, weight: .medium)
    static let kitSmall = Font.system(size: 12)
    static let kitMono = Font.system(size: 12, design: .monospaced)
}

extension View {
    /// A floating card over the board: Liquid Glass with the system's own edge and shadow.
    func chromeCard(cornerRadius: CGFloat = Theme.chromeRadius) -> some View {
        glassEffect(.regular, in: .rect(cornerRadius: cornerRadius))
    }

    /// A floating panel with dense text on it: solid, with a hairline and a soft shadow.
    /// The hairline is drawn behind the content: over it, it needs `.allowsHitTesting(false)`, like every outline over
    /// controls. While a program on this Mac uses accessibility, SwiftUI gives it the clicks on all that it encloses.
    func panelCard(cornerRadius: CGFloat = Theme.chromeRadius) -> some View {
        // The shadow is the card's alone: on the whole view, everything in it would cast one too.
        background { RoundedRectangle(cornerRadius: cornerRadius).fill(Theme.card).strokeBorder(Theme.border).shadow(color: Theme.shadow, radius: 10, y: 4) }
    }
}
