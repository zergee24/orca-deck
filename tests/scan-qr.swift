import CoreImage
import Foundation

// Decode only the QR glyphs emitted by the terminal, without reading the printed URL.
let input = String(data: FileHandle.standardInput.readDataToEndOfFile(), encoding: .utf8)!
let rows = input.split(separator: "\n")
let w = rows[0].count
var pixels: [UInt8] = []
for row in rows {
    pixels += row.map { $0 == "█" || $0 == "▀" ? 255 : 0 }
    pixels += row.map { $0 == "█" || $0 == "▄" ? 255 : 0 }
}
let image = CIImage(bitmapData: Data(pixels), bytesPerRow: w,
                    size: CGSize(width: w, height: rows.count * 2),
                    format: .L8, colorSpace: CGColorSpaceCreateDeviceGray())
let detector = CIDetector(ofType: CIDetectorTypeQRCode, context: nil,
                          options: [CIDetectorAccuracy: CIDetectorAccuracyHigh])!
let codes = detector.features(in: image.transformed(by: CGAffineTransform(scaleX: 8, y: 8)))
guard let result = codes.first as? CIQRCodeFeature, let text = result.messageString else { exit(1) }
print(text)
