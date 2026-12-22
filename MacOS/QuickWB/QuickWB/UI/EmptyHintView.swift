import SwiftUI

/// One quiet line in the middle of an empty board (src/ui/emptyhint.ts).
struct EmptyHintView: View {
    let app: BoardApp
    static let text = "Pick a tool to draw, or drop files here"

    var body: some View {
        if app.state.showsEmptyHint {
            Text(Self.text)
                .font(.system(size: 14))
                .foregroundStyle(Theme.ink2)
                .multilineTextAlignment(.center)
                .padding(24)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .allowsHitTesting(false)
        }
    }
}
