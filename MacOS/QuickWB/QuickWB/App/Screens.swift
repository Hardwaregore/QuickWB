import SwiftUI

/// The screen of each route.
@MainActor enum Screens {
    @ViewBuilder static func view(_ window: WindowModel, _ visit: Visit) -> some View {
        switch window.route {
        case .home: HomeScreen(window: window)
        case .account(let section): AccountScreen(window: window, section: section)
        case .board, .share: BoardScreen(window: window)
        }
    }
}
