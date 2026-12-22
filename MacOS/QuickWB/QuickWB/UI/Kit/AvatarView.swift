import AppKit
import SwiftUI

/// A person's picture: their profile picture when they have one, else their initial on a colour derived from
/// their id, so it is the same everywhere (src/ui/avatar.ts).
struct AvatarView: View {
    let id: String
    let name: String
    /// Api.avatarUrl(user); nil shows the initial.
    var url: URL?
    var size: CGFloat = 32
    /// Ring colour (live presence).
    var ring: SwiftUI.Color?
    /// Hide it from VoiceOver: the person's name is written right beside it.
    var decorative = false

    @Environment(\.colorScheme) private var scheme
    @State private var picture: NSImage?

    init(_ user: some UserIdentity, url: URL? = nil, size: CGFloat = 32, ring: SwiftUI.Color? = nil, decorative: Bool = false) {
        self.init(id: user.id.isEmpty ? user.username : user.id, name: Self.displayNameOf(user), url: user.avatar > 0 ? url : nil, size: size, ring: ring, decorative: decorative)
    }

    init(id: String, name: String, url: URL? = nil, size: CGFloat = 32, ring: SwiftUI.Color? = nil, decorative: Bool = false) {
        self.id = id
        self.name = name
        self.url = url
        self.size = size
        self.ring = ring
        self.decorative = decorative
    }

    /// What to call someone: their display name, else their username.
    static func displayNameOf(_ user: some UserIdentity) -> String {
        let shown = user.displayName.trimmingCharacters(in: .whitespacesAndNewlines)
        return shown.isEmpty ? user.username : shown
    }

    private static let hues = [4, 28, 48, 95, 150, 175, 200, 220, 255, 285, 320, 345]

    /// A stable hue for an id.
    static func avatarHue(_ id: String) -> Int {
        var hash: Int32 = 0
        for unit in id.utf16 { hash = hash &* 31 &+ Int32(unit) }
        return hues[Int(hash.magnitude) % hues.count]
    }

    static func initialOf(_ name: String) -> String {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.first.map { String($0).localizedUppercase } ?? "?"
    }

    /// Dark enough for white text at every hue; yellows are darker still.
    static func fill(_ id: String, dark: Bool) -> SwiftUI.Color {
        let hue = avatarHue(id)
        let dim = (40...110).contains(hue) ? 1.0 : 0
        let s = dark ? 0.42 : 0.52
        let l = dark ? 0.44 - dim * 0.1 : 0.40 - dim * 0.08
        // HSL to HSB.
        let v = l + s * min(l, 1 - l)
        return SwiftUI.Color(hue: Double(hue) / 360, saturation: v == 0 ? 0 : 2 * (1 - l / v), brightness: v)
    }

    var body: some View {
        ZStack {
            Self.fill(id, dark: scheme == .dark)
            if let picture = picture ?? url.flatMap(AvatarCache.shared.ready) {
                Image(nsImage: picture).resizable().interpolation(.high).scaledToFill()
            } else {
                Text(Self.initialOf(name)).font(.system(size: size * 0.42, weight: .semibold)).foregroundStyle(.white)
            }
        }
        .frame(width: size, height: size)
        .clipShape(.circle)
        // A hairline keeps a pale picture from bleeding into a pale page.
        .overlay { Circle().strokeBorder(scheme == .dark ? .white.opacity(0.1) : .black.opacity(0.08)).allowsHitTesting(false) }
        .background {
            if let ring {
                Circle().fill(ring).padding(-4)
                Circle().fill(Theme.surface).padding(-2)
            }
        }
        .task(id: url) {
            guard let url else { return picture = nil }
            picture = await AvatarCache.shared.load(url)
        }
        .accessibilityElement()
        .accessibilityLabel(name)
        .accessibilityAddTraits(.isImage)
        .accessibilityHidden(decorative)
        .help(decorative ? "" : name)
    }
}

/// Profile pictures, each asked for once. The address changes with the picture.
@MainActor final class AvatarCache {
    static let shared = AvatarCache()
    private let images = NSCache<NSURL, NSImage>()
    private var loading: [URL: Task<NSImage?, Never>] = [:]

    /// The picture if it is here already, so that lists do not flash initials.
    func ready(_ url: URL) -> NSImage? { images.object(forKey: url as NSURL) }

    /// nil when it cannot be loaded: the initial stays.
    func load(_ url: URL) async -> NSImage? {
        if let done = ready(url) { return done }
        if let task = loading[url] { return await task.value }
        let task = Task { () -> NSImage? in
            guard let (data, answer) = try? await AppModel.shared.api.wire.transport.data(for: URLRequest(url: url, timeoutInterval: 20)),
                  answer.statusCode == 200 else { return nil }
            return NSImage(data: data)
        }
        loading[url] = task
        let image = await task.value
        loading[url] = nil
        if let image { images.setObject(image, forKey: url as NSURL) }
        return image
    }
}
