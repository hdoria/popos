import UIKit

/// A photo as a person's picture, as the page makes it (src/renderer/src/picture-file.ts): its
/// middle, a small square under what the server takes.
enum ProfilePicture {
    private static let side: CGFloat = 128
    private static let maxChars = 40_000

    /// A data URL, or nil when it can't be made one.
    nonisolated static func square(_ data: Data) async -> String? {
        guard let photo = UIImage(data: data), photo.size.width > 0, photo.size.height > 0 else { return nil }
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        let scale = side / min(photo.size.width, photo.size.height)
        let size = CGSize(width: photo.size.width * scale, height: photo.size.height * scale)
        let small = UIGraphicsImageRenderer(size: CGSize(width: side, height: side), format: format).image { context in
            UIColor.white.setFill()
            context.fill(CGRect(x: 0, y: 0, width: side, height: side))
            photo.draw(in: CGRect(x: (side - size.width) / 2, y: (side - size.height) / 2, width: size.width, height: size.height))
        }
        for quality in [0.85, 0.7, 0.5, 0.3] as [CGFloat] {
            guard let jpeg = small.jpegData(compressionQuality: quality) else { return nil }
            let picture = "data:image/jpeg;base64," + jpeg.base64EncodedString()
            if picture.count <= maxChars { return picture }
        }
        return nil
    }
}
