import SwiftUI

/// The window's toasts, newest at the bottom (src/ui/dialogs.ts). A click dismisses one.
struct ToastStack: View {
    let window: WindowModel
    @Environment(\.accessibilityReduceMotion) private var still

    var body: some View {
        VStack(spacing: 8) {
            ForEach(window.toasts) { toast in
                ToastView(toast: toast) { window.dismissToast(toast.id) }
                    .transition(still ? .opacity : .opacity.combined(with: .offset(y: 8)).combined(with: .scale(scale: 0.98)))
            }
        }
        .padding(.horizontal, 24)
        .padding(.bottom, 24)
        .animation(.easeOut(duration: 0.18), value: window.toasts)
    }
}

struct ToastView: View {
    let toast: Toast
    let dismiss: () -> Void

    private var error: Bool { toast.kind == .error }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            if error { IconView(.warning, size: 12, weight: .semibold) }
            Text(toast.message).font(.kitLabel).fixedSize(horizontal: false, vertical: true)
        }
        .foregroundStyle(error ? Theme.dangerInk : Theme.surface)
        .padding(.horizontal, 16)
        .padding(.vertical, 9)
        .background(error ? Theme.danger : Theme.ink, in: .rect(cornerRadius: 18))
        .shadow(color: .black.opacity(0.18), radius: 10, y: 4)
        .frame(maxWidth: 420)
        .contentShape(.rect)
        .onTapGesture(perform: dismiss)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isButton)
        .accessibilityHint("Dismisses this message")
    }
}
