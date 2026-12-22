import AppKit
import SwiftUI

/// The menu bar: MenuBar as SwiftUI commands, for the window in front. Its key equivalents are the user's bindings that
/// have Command in them.
struct AppCommands: Commands {
    var body: some Commands {
        SwiftUI.CommandGroup(after: .appSettings) { BarMenu { $0.account() } }

        // Every group of the system's File and Edit menus is filled: an empty one leaves a line behind.
        Group {
            SwiftUI.CommandGroup(replacing: .newItem) { BarMenu { $0.file()[0] } }
            SwiftUI.CommandGroup(replacing: .saveItem) { BarMenu { $0.file()[1] } }
            SwiftUI.CommandGroup(replacing: .importExport) { BarMenu { $0.file()[2] } }
            SwiftUI.CommandGroup(replacing: .printItem) { BarMenu { $0.file()[3] } }
            SwiftUI.CommandGroup(replacing: .undoRedo) { BarMenu { $0.edit()[0] } }
            SwiftUI.CommandGroup(replacing: .pasteboard) { BarMenu { $0.edit()[1] } }
        }
        SwiftUI.CommandGroup(replacing: .toolbar) { BarMenu { $0.view() } }

        CommandMenu("Insert") { BarMenu { $0.insert() } }
        CommandMenu("Arrange") { BarMenu { $0.arrange() } }
        CommandMenu("Tools") { BarMenu { $0.tools() } }

        SwiftUI.CommandGroup(replacing: .help) { HelpItems() }
    }
}

private struct HelpItems: View {
    @Environment(\.openSettings) private var openSettings

    var body: some View {
        BarMenu { bar in
            bar.help {
                SettingsTab.show(.shortcuts)
                openSettings()
            }
        }
    }
}

/// The items of one menu; it follows what they depend on.
struct BarMenu: View {
    let items: @MainActor (MenuBar) -> [BarItem]
    var body: some View { BarItems(items: items(MenuBar.current)) }
}

struct BarItems: View {
    let items: [BarItem]

    var body: some View {
        ForEach(items) { item in
            switch item.kind {
            case .separator: Divider()
            case .submenu(let entries): Menu(item.title) { AnyView(BarItems(items: entries)) }
            case .toggle(let on):
                Toggle(item.title, isOn: Binding { on } set: { _ in item.run() }).modifier(BarLook(item: item))
            case .action:
                Button(item.title) { item.run() }.modifier(BarLook(item: item))
            }
        }
    }
}

private struct BarLook: ViewModifier {
    let item: BarItem

    func body(content: Content) -> some View {
        let known = content.keyboardShortcut(item.shortcut).disabled(!item.enabled)
        if let help = item.help { known.help(help) } else { known }
    }
}

extension BarItem {
    var shortcut: KeyboardShortcut? {
        guard let binding, let (key, flags) = KeyText.menuShortcut(binding), flags.contains(.command), let c = key.first else { return nil }
        var modifiers: SwiftUI.EventModifiers = .command
        if flags.contains(.shift) { modifiers.insert(.shift) }
        if flags.contains(.option) { modifiers.insert(.option) }
        if control { modifiers.insert(.control) }
        return KeyboardShortcut(KeyEquivalent(c), modifiers: modifiers, localization: .custom)
    }
}
