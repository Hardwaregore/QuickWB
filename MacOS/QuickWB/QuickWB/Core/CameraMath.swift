import Foundation

/// src/core/camera.ts: screen = (world - camera.xy) * camera.z
enum CameraMath {
    /// Clamp to [minZoom, maxZoom]; non-finite / non-positive input returns 1.
    static func clampZoom(_ z: Double) -> Double {
        if !z.isFinite || z <= 0 { return 1 }
        return min(Constants.maxZoom, max(Constants.minZoom, z))
    }

    static func worldToScreen(_ camera: Camera, _ p: Point) -> Point {
        Point((p.x - camera.x) * camera.z, (p.y - camera.y) * camera.z)
    }

    static func screenToWorld(_ camera: Camera, _ p: Point) -> Point {
        Point(p.x / camera.z + camera.x, p.y / camera.z + camera.y)
    }

    static func worldRectToScreen(_ camera: Camera, _ r: Rect) -> Rect {
        Rect(x: (r.x - camera.x) * camera.z, y: (r.y - camera.y) * camera.z, w: r.w * camera.z, h: r.h * camera.z)
    }

    /// World rect currently visible in the viewport.
    static func visibleWorldRect(_ camera: Camera, _ viewport: Viewport) -> Rect {
        Rect(x: camera.x, y: camera.y, w: viewport.w / camera.z, h: viewport.h / camera.z)
    }

    /// Pan by a screen-space delta (dx > 0 moves the content right).
    static func panBy(_ camera: Camera, _ dxScreen: Double, _ dyScreen: Double) -> Camera {
        let dx = dxScreen.isFinite ? dxScreen : 0
        let dy = dyScreen.isFinite ? dyScreen : 0
        return Camera(x: camera.x - dx / camera.z, y: camera.y - dy / camera.z, z: camera.z)
    }

    /// Set zoom to `zoom` (clamped) keeping the world point under `screenAnchor` fixed on screen.
    static func zoomAt(_ camera: Camera, _ screenAnchor: Point, _ zoom: Double) -> Camera {
        let z = clampZoom(zoom)
        if !screenAnchor.x.isFinite || !screenAnchor.y.isFinite { return Camera(x: camera.x, y: camera.y, z: z) }
        let world = screenToWorld(camera, screenAnchor)
        return Camera(x: world.x - screenAnchor.x / z, y: world.y - screenAnchor.y / z, z: z)
    }

    /// Camera that centres `rect` in the viewport with `paddingPx` screen points of
    /// margin on every side. Zoom is clamped to [minZoom, min(maxZoom, `maxZoom`)].
    /// Degenerate rects (w = h = 0) keep `fallbackZoom` (default 1) and are centred.
    static func fitRect(
        _ rect: Rect, _ viewport: Viewport, _ paddingPx: Double, maxZoom: Double? = nil, fallbackZoom: Double? = nil
    ) -> Camera {
        let pad = paddingPx.isFinite ? max(0, paddingPx) : 0
        // Never let padding eat the whole viewport.
        let availW = max(1, viewport.w - 2 * pad)
        let availH = max(1, viewport.h - 2 * pad)
        let w = rect.w.isFinite ? max(0, rect.w) : 0
        let h = rect.h.isFinite ? max(0, rect.h) : 0
        var z: Double
        if w > 0 && h > 0 {
            z = min(availW / w, availH / h)
        } else if w > 0 {
            z = availW / w
        } else if h > 0 {
            z = availH / h
        } else {
            z = clampZoom(fallbackZoom ?? 1)
        }
        let maxZ = min(Constants.maxZoom, maxZoom.map { $0 > 0 ? $0 : Constants.maxZoom } ?? Constants.maxZoom)
        z = min(maxZ, max(Constants.minZoom, clampZoom(z)))
        let cx = rect.x + w / 2
        let cy = rect.y + h / 2
        return Camera(x: cx - viewport.w / (2 * z), y: cy - viewport.h / (2 * z), z: z)
    }

    private static let zoomStep = 1.25
    private static let logStep = log(zoomStep)

    /// Next "nice" zoom step when pressing +/- : multiplies/divides by ~1.25 and
    /// snaps to exactly 1 when crossing or landing close to 100%. `direction`: 1 or -1.
    static func stepZoom(_ z: Double, _ direction: Int) -> Double {
        let cur = clampZoom(z)
        // Zoom levels form the grid 1.25^k, which contains exactly 1 (k = 0): stepping is
        // then monotonic, reversible, and lands on 100% when crossing it. Off-grid zooms
        // go to the next grid level in the requested direction.
        let k = log(cur) / logStep
        let nearest = Geometry.jsRound(k)
        let onGrid = abs(k - nearest) < 1e-6
        let next = direction > 0 ? (onGrid ? nearest + 1 : k.rounded(.up)) : onGrid ? nearest - 1 : k.rounded(.down)
        if next == 0 { return 1 }
        return clampZoom(pow(zoomStep, next))
    }

    /// Two significant digits as JavaScript rounds them (halves up): "d.d" and the exponent.
    private static func twoDigits(_ v: Double) -> (digits: Int, exponent: Int)? {
        let parts = String(format: "%.40e", v).split(separator: "e")
        guard parts.count == 2, var exponent = Int(parts[1]) else { return nil }
        let all = parts[0].utf8.compactMap { $0 >= 0x30 && $0 <= 0x39 ? Int($0 - 0x30) : nil }
        guard all.count > 2 else { return nil }
        var digits = all[0] * 10 + all[1] + (all[2] >= 5 ? 1 : 0)
        if digits == 100 {
            digits = 10
            exponent += 1
        }
        return (digits, exponent)
    }

    /// Number(v.toPrecision(2)).
    private static func precision2(_ v: Double) -> Double {
        guard let d = twoDigits(v) else { return v }
        return Double("\(d.digits)e\(d.exponent - 1)") ?? v
    }

    /// v.toExponential(1), with "1.0e-7" -> "1e-7" and "1.5e+15" -> "1.5e15".
    private static func exponential1(_ v: Double) -> String {
        guard let d = twoDigits(v) else { return JSONValue.number(v).jsonString() }
        return (d.digits % 10 == 0 ? "\(d.digits / 10)" : "\(d.digits / 10).\(d.digits % 10)") + "e\(d.exponent)"
    }

    /// Human label for a zoom level: '100%', '25%', '1,250%'; beyond 6 digits (or
    /// below 1%) use a compact form such as '3.2M%', '0.004%', '1.5e-7%'.
    static func formatZoom(_ z: Double) -> String {
        if !z.isFinite || z <= 0 { return "100%" }
        let pct = z * 100
        if !pct.isFinite { return "Infinity%" }
        if pct >= 1 && Geometry.jsRound(pct) < 1e6 {
            let n = Int(Geometry.jsRound(pct))
            if n < 1000 { return "\(n)%" }
            let rest = String(n % 1000)
            return "\(n / 1000)," + String(repeating: "0", count: 3 - rest.count) + rest + "%"
        }
        if pct >= 1e6 {
            for (v, suffix) in [(1e6, "M"), (1e9, "B"), (1e12, "T")] {
                let n = precision2(pct / v)
                if n < 1000 { return "\(JSONValue.number(n).jsonString())\(suffix)%" }
            }
            return "\(exponential1(pct))%"
        }
        if pct >= 1e-3 { return "\(JSONValue.number(precision2(pct)).jsonString())%" }
        return "\(exponential1(pct))%"
    }
}
