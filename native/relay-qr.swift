import Foundation
import CoreImage

// Read the one-time URL from stdin so it never appears in process arguments.
let filter = CIFilter(name: "CIQRCodeGenerator")!
filter.setValue(FileHandle.standardInput.readDataToEndOfFile(), forKey: "inputMessage")
filter.setValue("L", forKey: "inputCorrectionLevel")
let image = filter.outputImage!
let n = Int(image.extent.width)
var pixels = [UInt8](repeating: 0, count: n * n)
CIContext().render(image, toBitmap: &pixels, rowBytes: n, bounds: image.extent,
                   format: .L8, colorSpace: CGColorSpaceCreateDeviceGray())
func white(_ x: Int, _ y: Int) -> Bool {
    x < 0 || y < 0 || x >= n || y >= n || pixels[y * n + x] > 127
}
for y in stride(from: -4, to: n + 4, by: 2) {
    var row = ""
    for x in -4..<(n + 4) {
        row += white(x, y) ? (white(x, y + 1) ? "█" : "▀") : (white(x, y + 1) ? "▄" : " ")
    }
    print(row)
}
