import Cocoa

/// Draws the KerfL icon at every size macOS asks for into the `.iconset` folder given as the first argument.
let folder = URL(fileURLWithPath: CommandLine.arguments[1])
try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)

func color(_ hex: Int) -> NSColor {
    NSColor(srgbRed: CGFloat((hex >> 16) & 0xff) / 255, green: CGFloat((hex >> 8) & 0xff) / 255, blue: CGFloat(hex & 0xff) / 255, alpha: 1)
}

/// The golden trefoil, drawn on a 140-point square with y running down: three leaves around one hub, each
/// turned by the golden angle (137.5°) from the last and smaller than it, the way leaves grow on a stem.
let hub = NSPoint(x: 70, y: 76)
let leaves: [(degrees: CGFloat, scale: CGFloat, color: Int)] = [(0, 1, 0x34d399), (137.5, 0.8, 0x6ee7b7), (275, 0.64, 0xd1fae5)]

/// The leaves' bounding box is centred on this point, and they are drawn a little larger than on the 140 grid so
/// the mark fills the tile the way Mac icons do.
let markCenter = NSPoint(x: 70, y: 67)
let markScale: CGFloat = 1.12

func leafPath() -> NSBezierPath {
    let path = NSBezierPath()
    path.move(to: hub)
    path.curve(to: NSPoint(x: 70, y: 26), controlPoint1: NSPoint(x: 50, y: 62), controlPoint2: NSPoint(x: 50, y: 38))
    path.curve(to: hub, controlPoint1: NSPoint(x: 90, y: 38), controlPoint2: NSPoint(x: 90, y: 62))
    path.close()
    return path
}

func render(_ pixels: Int) -> Data {
    let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels, bitsPerSample: 8, samplesPerPixel: 4,
                               hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
    let size = CGFloat(pixels)
    let body = NSRect(x: size * 0.1, y: size * 0.1, width: size * 0.8, height: size * 0.8)
    let tile = NSBezierPath(roundedRect: body, xRadius: body.width * 0.225, yRadius: body.width * 0.225)

    let shadow = NSShadow()
    shadow.shadowColor = NSColor.black.withAlphaComponent(0.3)
    shadow.shadowOffset = NSSize(width: 0, height: -size * 0.01)
    shadow.shadowBlurRadius = size * 0.02
    NSGraphicsContext.saveGraphicsState()
    shadow.set()
    color(0x052e16).setFill()
    tile.fill()
    NSGraphicsContext.restoreGraphicsState()

    let grid = NSAffineTransform()
    grid.translateX(by: body.minX, yBy: body.maxY)
    grid.scaleX(by: body.width / 140, yBy: -body.width / 140)
    grid.translateX(by: 70, yBy: 70)
    grid.scale(by: markScale)
    grid.translateX(by: -markCenter.x, yBy: -markCenter.y)
    grid.concat()
    for leaf in leaves {
        NSGraphicsContext.saveGraphicsState()
        let turn = NSAffineTransform()
        turn.translateX(by: hub.x, yBy: hub.y)
        turn.rotate(byDegrees: leaf.degrees)
        turn.scale(by: leaf.scale)
        turn.translateX(by: -hub.x, yBy: -hub.y)
        turn.concat()
        color(leaf.color).setFill()
        leafPath().fill()
        NSGraphicsContext.restoreGraphicsState()
    }

    NSGraphicsContext.restoreGraphicsState()
    return rep.representation(using: .png, properties: [:])!
}

for points in [16, 32, 128, 256, 512] {
    try render(points).write(to: folder.appendingPathComponent("icon_\(points)x\(points).png"))
    try render(points * 2).write(to: folder.appendingPathComponent("icon_\(points)x\(points)@2x.png"))
}
