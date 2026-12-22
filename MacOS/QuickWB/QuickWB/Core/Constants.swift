import Foundation

/// src/core/constants.ts
enum Constants {
    static let appName = "QuickWB"
    static let fileExtension = "qwb"
    static let fileFormatVersion = 1
    /// UTI of a .qwb file (Support/Info.plist).
    static let boardUTI = "com.hardwaregore.quickwb.board"

    /// Zoom limits (screen points per world unit).
    static let minZoom = 1e-12
    static let maxZoom = 1e12

    /// Stroke width presets, in SCREEN points at creation time.
    static let strokeWidths: [Double] = [2, 4, 8, 14]
    /// Font size presets, in SCREEN points at creation time.
    static let fontSizes: [Double] = [16, 24, 36, 56]

    static let strokeColors: [Color] = ["ink", "#868e96", "#e03131", "#f08c00", "#2f9e44", "#1971c2", "#9c36b5"]
    static let fillColors: [Color] = [
        "transparent", "#ffc9c9", "#ffd8a8", "#ffec99", "#b2f2bb", "#a5d8ff", "#d0bfff", "#e9ecef",
    ]
    static let highlighterDefaultColor: Color = "#ffd43b"
    static let noteDefaultFill: Color = "#ffec99"
    /// Text on sticky notes is always dark, whatever the theme.
    static let noteTextColor: Color = "#1b1b1f"

    /// Line height as a multiple of font size.
    static let lineHeight = 1.3
    /// Text is always laid out / drawn at this size and scaled, so extreme zooms work.
    static let refFontPx = 100.0

    static let maxExportDimension = 16384
    static let maxExportPixels = 64_000_000

    static let themes: [ThemeName: ThemeColors] = [.light: .light, .dark: .dark]
}

struct ThemeColors: Sendable, Equatable {
    /// Board background.
    let background: Color
    /// What the 'ink' colour resolves to.
    let ink: Color
    /// Dot grid colour.
    let grid: Color
    /// Selection outlines, handles, marquee, crop frame.
    let accent: Color

    static let light = ThemeColors(background: "#ffffff", ink: "#1b1b1f", grid: "#d5d7dc", accent: "#2f6fed")
    static let dark = ThemeColors(background: "#17171a", ink: "#ececf1", grid: "#34353b", accent: "#6b9bff")

    static func of(_ theme: ThemeName) -> ThemeColors { theme == .dark ? dark : light }
}
