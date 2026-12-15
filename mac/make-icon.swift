import Cocoa

/// Draws the KerfL icon at every size macOS asks for into the `.iconset` folder given as the first argument.
let folder = URL(fileURLWithPath: CommandLine.arguments[1])
try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)

func color(_ hex: Int) -> NSColor {
    NSColor(srgbRed: CGFloat((hex >> 16) & 0xff) / 255, green: CGFloat((hex >> 8) & 0xff) / 255, blue: CGFloat(hex & 0xff) / 255, alpha: 1)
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
    color(0x1b1a18).setFill()
    tile.fill()
    NSGraphicsContext.restoreGraphicsState()
    NSGradient(starting: color(0x34322e), ending: color(0x181716))!.draw(in: tile, angle: -90)

    let font = NSFont.systemFont(ofSize: body.height * 0.6, weight: .black)
    let letter = NSAttributedString(string: "K", attributes: [.font: font, .foregroundColor: color(0xedece7)])
    let bounds = letter.boundingRect(with: body.size, options: [.usesLineFragmentOrigin, .usesFontLeading])
    let glyphBox = font.boundingRectForFont
    _ = glyphBox
    let origin = NSPoint(x: body.midX - bounds.width / 2 - body.width * 0.02, y: body.midY - bounds.height / 2 - font.descender / 2)
    letter.draw(at: origin)

    let cut = NSBezierPath()
    cut.lineWidth = body.width * 0.05
    cut.lineCapStyle = .round
    cut.move(to: NSPoint(x: body.minX + body.width * 0.24, y: body.minY + body.height * 0.2))
    cut.line(to: NSPoint(x: body.maxX - body.width * 0.2, y: body.minY + body.height * 0.2))
    color(0xe69b2b).setStroke()
    cut.stroke()

    NSGraphicsContext.restoreGraphicsState()
    return rep.representation(using: .png, properties: [:])!
}

for points in [16, 32, 128, 256, 512] {
    try render(points).write(to: folder.appendingPathComponent("icon_\(points)x\(points).png"))
    try render(points * 2).write(to: folder.appendingPathComponent("icon_\(points)x\(points)@2x.png"))
}
