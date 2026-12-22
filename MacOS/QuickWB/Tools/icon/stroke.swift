// The stroke of public/icon.svg as an outline, which is what an Icon Composer file wants (a stroked path is cut at its
// box). Run after the web icon changes:
//   swift Tools/icon/stroke.swift > QuickWB/AppIcon.icon/Assets/stroke.svg
import CoreGraphics
import Foundation

let line = CGMutablePath()
line.move(to: CGPoint(x: 8, y: 21))
line.addCurve(to: CGPoint(x: 16, y: 17), control1: CGPoint(x: 12, y: 12), control2: CGPoint(x: 15, y: 12))
line.addCurve(to: CGPoint(x: 24, y: 11), control1: CGPoint(x: 17, y: 21), control2: CGPoint(x: 20, y: 22))

// Up to 1024 points, in the middle, and a little larger than on the web, where the icon has no margin around it.
let box = line.boundingBoxOfPath, scale = 1024.0 / 32 * 1.12
var place = CGAffineTransform(translationX: 512, y: 512).scaledBy(x: scale, y: scale).translatedBy(x: -box.midX, y: -box.midY)
let outline = line.copy(using: &place)!
    .copy(strokingWithWidth: 2.6 * scale, lineCap: .round, lineJoin: .round, miterLimit: 10).normalized(using: .winding)

func n(_ p: CGPoint) -> String { String(format: "%.2f %.2f", p.x, p.y) }
var d = ""
outline.applyWithBlock { e in
    let p = e.pointee.points
    switch e.pointee.type {
    case .moveToPoint: d += "M\(n(p[0]))"
    case .addLineToPoint: d += "L\(n(p[0]))"
    case .addQuadCurveToPoint: d += "Q\(n(p[0])) \(n(p[1]))"
    case .addCurveToPoint: d += "C\(n(p[0])) \(n(p[1])) \(n(p[2]))"
    case .closeSubpath: d += "Z"
    @unknown default: break
    }
}
print("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"1024\" height=\"1024\" viewBox=\"0 0 1024 1024\"><path fill=\"#fff\" d=\"\(d)\"/></svg>")
