import SwiftUI

/// The main menu, the Share menu of a board that cannot be shared, and what is in them (src/ui/menu.ts).
@MainActor enum MainMenu {
    static func entries(_ app: BoardApp) -> [MenuEntry] {
        let store = app.store, actions = app.actions!
        let dark = store.theme == .dark
        let empty = store.elements.isEmpty
        let edit = !store.readOnly
        var out: [MenuEntry] = []
        // A guest through a share link has only this board.
        if !app.linkGuest {
            out += [.item("Home — all boards", icon: .boards, command: .home) { actions.goHome() }, .separator]
        }
        if edit { out.append(.item("Open…", icon: .open, command: .openBoard) { actions.openBoard() }) }
        out += [
            .item("Save to file", icon: .download, command: .saveBoard) { actions.saveBoard() },
            .item("Export PNG / PDF…", icon: .export, command: .export) { actions.startExport() },
        ]
        if edit {
            out += [
                .item("Insert file…", icon: .image, command: .insertFiles) { actions.insertFiles() },
                .item("Insert graph", icon: .graph, command: .insertGraph) { actions.insertGraph() },
                .item("Keep tool active", icon: .pin, command: .toggleToolLock, checked: store.toolLocked) { actions.toggleToolLock() },
            ]
        }
        out += [.separator, .item("Select all", icon: .select, command: .selectAll, disabled: empty) { actions.selectAll() }]
        if edit { out.append(.item("Unlock all", icon: .unlock, disabled: !app.state.anyLocked) { actions.unlockAll() }) }
        out.append(.item("Zoom to fit", icon: .fit, command: .zoomToFit, disabled: empty) { actions.zoomToFit() })
        if edit { out.append(.item("Clear board", icon: .trash, disabled: empty, danger: true) { actions.clearBoard() }) }
        out += [
            .separator,
            .item(dark ? "Light theme" : "Dark theme", icon: dark ? .sun : .moon) { actions.toggleTheme() },
            .submenu("Scroll wheel: \(ChromeWatch.wheelLabel(AppPrefs.wheelMode()))", icon: .mouse, wheelEntries()),
            .item("Solve settings…", icon: .settings) { actions.openSolveSettings() },
            .item("Keyboard shortcuts", icon: .keyboard, command: .help) { actions.showHelp() },
        ]
        let account = app.accountMenu?() ?? []
        if !account.isEmpty { out += [.separator] + account }
        return out
    }

    static func wheelEntries() -> [MenuEntry] {
        let current = AppPrefs.wheelMode()
        return [.heading("Scroll wheel")]
            + AppPrefs.wheelModes.map { mode, label in .item(label, checked: mode == current, radio: true) { ChromeWatch.shared.setWheelMode(mode) } }
            + [.note(ChromeWatch.wheelNote)]
    }

    /// Share, for a board without people to share it with: the ways to hand it on.
    static func shareEntries(_ app: BoardApp) -> [MenuEntry] {
        let actions = app.actions!
        return [
            .item("Export PNG / PDF…", icon: .export, command: .export) { actions.startExport() },
            .item("Save to file", icon: .download, command: .saveBoard) { actions.saveBoard() },
        ]
    }
}

struct MainMenuButton: View {
    let app: BoardApp

    var body: some View {
        if app.state.mode != .export {
            KitMenuButton("Menu") { MainMenu.entries(app) } label: { IconView(.menu, size: 15, weight: .medium) }
                .buttonStyle(ChromeButtonStyle())
                .help("Menu")
                .padding(.horizontal, 4)
                .frame(height: WindowMetrics.barHeight)
                .chromeCard()
                .reportsChrome("menu", in: app.chrome)
        }
    }
}

/// The blue Share button at the top right. With `chromeModel.share` it opens the Share dialog, else a small menu
/// with Export and Save to file (a board of this Mac, a guest's board).
struct ShareButton: View {
    let app: BoardApp
    var showsLabel = true

    var body: some View {
        if app.state.mode != .export {
            Group {
                if let share = app.chromeModel.share {
                    Button(action: share) { label(.people) }.help("Share")
                } else {
                    KitMenuButton("Share") { MainMenu.shareEntries(app) } label: { label(.export) }.help("Share: export or save to a file")
                }
            }
            .buttonStyle(ShareButtonStyle(wide: showsLabel))
            .accessibilityLabel("Share")
            .reportsChrome("share", in: app.chrome)
        }
    }

    private func label(_ icon: Icon) -> some View {
        HStack(spacing: 6) {
            IconView(icon, size: 13, weight: .medium)
            if showsLabel { Text("Share").font(.system(size: 13, weight: .semibold)) }
        }
    }
}

private struct ShareButtonStyle: ButtonStyle {
    let wide: Bool

    func makeBody(configuration: Configuration) -> some View { Look(wide: wide, configuration: configuration) }

    private struct Look: View {
        let wide: Bool
        let configuration: Configuration
        @State private var hovered = false

        var body: some View {
            configuration.label
                .foregroundStyle(Theme.accentInk)
                .padding(.horizontal, wide ? 13 : 0)
                .frame(minWidth: WindowMetrics.barHeight)
                .frame(height: WindowMetrics.barHeight)
                .background {
                    let shape = RoundedRectangle(cornerRadius: Theme.chromeRadius - 2)
                    shape.fill(Theme.accent).shadow(color: Theme.shadow, radius: 6, y: 2)
                    shape.fill(SwiftUI.Color.black.opacity(configuration.isPressed ? 0.14 : 0))
                    shape.fill(SwiftUI.Color.white.opacity(hovered && !configuration.isPressed ? 0.1 : 0))
                }
                .contentShape(.rect(cornerRadius: Theme.chromeRadius - 2))
                .onHover { hovered = $0 }
        }
    }
}
