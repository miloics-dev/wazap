/**
 * The source of the macOS visual feature helper for search_by_image
 * (WAZAP_VISUAL_INDEX=local): Apple Vision's FeaturePrint of the whole image
 * and of the most prominent animal it finds, and a 64-bit dHash with its seven
 * rotations and mirrors. visual.ts compiles it once into `<dataDir>/bin/`, as
 * ocr.ts does its own helper, so the feature needs only the Xcode Command
 * Line Tools. Kept verbatim: String.raw leaves Swift's backslashes alone.
 *
 * CLI: `info` prints the backend as JSON; `extract [--rotations] -- <path>`
 * and `extract --stdin0` (NUL-separated paths) print one JSON line per image.
 */
export const VISION_EMBED_SWIFT = String.raw`import CoreGraphics
import Darwin
import Foundation
import ImageIO
import Vision

let toolVersion = "1.0.1"
let maxDecodePixels = 1024
let maxFileBytes: Int64 = 50 * 1024 * 1024
let maxImagePixels: Int64 = 100_000_000
let maxImageSide = 25_000

struct InfoResponse: Encodable {
    let version: String
    let backend: String
    let model: String
    let dims: Int
    let quant: String
    let phash: String
    let animals: Bool
}

struct ExtractResponse: Encodable {
    let path: String
    let ok: Bool
    let error: String?
    let width: Int?
    let height: Int?
    let dhash: String?
    let dhash_rot: [String]?
    let model: String?
    let dims: Int?
    let vec: String?
    let animal_vec: String?
    let animal_label: String?
    let animal_conf: Double?
}

struct LoadedImage {
    let cgImage: CGImage
    let origWidth: Int
    let origHeight: Int
}

func stderrLine(_ msg: String) {
    try? FileHandle.standardError.write(contentsOf: Data((msg + "\n").utf8))
}

func emitJSON<T: Encodable>(_ value: T) {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.withoutEscapingSlashes]
    guard let data = try? encoder.encode(value) else { return }
    do {
        try FileHandle.standardOutput.write(contentsOf: data)
        try FileHandle.standardOutput.write(contentsOf: Data([0x0A]))
    } catch {
        // Parent closed stdout (e.g. cancelled batch): stop cleanly.
        exit(0)
    }
}

func featurePrintModelName() -> (model: String, dims: Int) {
    if #available(macOS 14.0, *) {
        return ("apple-vision-fp2", 768)
    }
    return ("apple-vision-fp1", 2048)
}

func makeFeaturePrintRequest() -> VNGenerateImageFeaturePrintRequest {
    let req = VNGenerateImageFeaturePrintRequest()
    if #available(macOS 14.0, *) {
        req.revision = VNGenerateImageFeaturePrintRequestRevision2
    }
    return req
}

struct ExtractError: Error {
    let message: String
}

/// Loads an image with EXIF orientation applied and bounded pixel dimensions so
/// multi-megapixel photos stay fast and low-memory in batch mode.
func loadOrientedImage(path: String) -> Result<LoadedImage, ExtractError> {
    let resolved = URL(fileURLWithPath: path).resolvingSymlinksInPath()
    guard FileManager.default.isReadableFile(atPath: resolved.path) else {
        return .failure(ExtractError(message: "file not readable"))
    }
    guard let attrs = try? FileManager.default.attributesOfItem(atPath: resolved.path) else {
        return .failure(ExtractError(message: "cannot stat image"))
    }
    if let ftype = attrs[.type] as? FileAttributeType, ftype != .typeRegular {
        return .failure(ExtractError(message: "not a regular file"))
    }
    let fileSize = (attrs[.size] as? NSNumber)?.int64Value ?? 0
    if fileSize <= 0 {
        return .failure(ExtractError(message: "empty file"))
    }
    if fileSize > maxFileBytes {
        return .failure(ExtractError(message: "file exceeds size limit"))
    }
    guard let src = CGImageSourceCreateWithURL(resolved as CFURL, nil) else {
        return .failure(ExtractError(message: "cannot open image source"))
    }
    guard CGImageSourceGetCount(src) > 0 else {
        return .failure(ExtractError(message: "empty image source"))
    }

    var origW = 0
    var origH = 0
    if let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any] {
        var pw = (props[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue ?? 0
        var ph = (props[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue ?? 0
        if pw > maxImageSide || ph > maxImageSide || Int64(pw) * Int64(ph) > maxImagePixels {
            return .failure(ExtractError(message: "image dimensions exceed safety limit"))
        }
        let orient = (props[kCGImagePropertyOrientation] as? NSNumber)?.intValue ?? 1
        if orient >= 5 && orient <= 8 {
            swap(&pw, &ph)
        }
        origW = pw
        origH = ph
    }

    let thumbOpts: [CFString: Any] = [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceShouldCacheImmediately: false,
        kCGImageSourceThumbnailMaxPixelSize: maxDecodePixels,
    ]
    if let cg = CGImageSourceCreateThumbnailAtIndex(src, 0, thumbOpts as CFDictionary) {
        if origW == 0 || origH == 0 {
            origW = cg.width
            origH = cg.height
        }
        return .success(LoadedImage(cgImage: cg, origWidth: origW, origHeight: origH))
    }

    return .failure(ExtractError(message: "cannot decode image"))
}

/// Renders a CGImage into a top-left row-major grayscale byte buffer of size w x h.
/// Composites onto a white background first so transparent PNGs with dark content
/// do not collapse to solid black.
func renderGrayscale(_ cg: CGImage, width w: Int, height h: Int) -> [UInt8]? {
    var pixels = [UInt8](repeating: 255, count: w * h)
    let colorSpace = CGColorSpaceCreateDeviceGray()
    guard let ctx = CGContext(
        data: &pixels,
        width: w,
        height: h,
        bitsPerComponent: 8,
        bytesPerRow: w,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.none.rawValue
    ) else {
        return nil
    }
    ctx.setFillColor(gray: 1.0, alpha: 1.0)
    ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
    ctx.interpolationQuality = .medium
    ctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
    return pixels
}

/// Computes a 64-bit horizontal difference hash from a 9x8 row-major grayscale grid.
func dhashFromGrid9x8(_ pixels: [UInt8]) -> String {
    var hash: UInt64 = 0
    for y in 0..<8 {
        let rowOffset = y * 9
        for x in 0..<8 {
            hash <<= 1
            if pixels[rowOffset + x] > pixels[rowOffset + x + 1] {
                hash |= 1
            }
        }
    }
    return String(format: "%016llx", hash)
}

func computeDHash(_ cg: CGImage) -> String? {
    guard let pixels = renderGrayscale(cg, width: 9, height: 8) else { return nil }
    return dhashFromGrid9x8(pixels)
}

/// Computes all 8 dihedral (D4) symmetry dHashes using exact grid reflections/transpositions
/// of one 9x8 sample and one 8x9 sample, avoiding CGContext rotation resampling phase shift.
func computeDihedralDHashes(_ cg: CGImage) -> [String] {
    var out: [String] = []
    out.reserveCapacity(8)
    func add(_ grid9x8: [UInt8]) {
        let h = dhashFromGrid9x8(grid9x8)
        if !out.contains(h) { out.append(h) }
    }

    if let g = renderGrayscale(cg, width: 9, height: 8) {
        // Identity (0 deg)
        add(g)
        // Flip horizontal
        var fh = [UInt8](repeating: 0, count: 72)
        // Flip vertical
        var fv = [UInt8](repeating: 0, count: 72)
        // Rotate 180 (flip both)
        var r180 = [UInt8](repeating: 0, count: 72)
        for y in 0..<8 {
            for x in 0..<9 {
                let v = g[y * 9 + x]
                fh[y * 9 + (8 - x)] = v
                fv[(7 - y) * 9 + x] = v
                r180[(7 - y) * 9 + (8 - x)] = v
            }
        }
        add(fh)
        add(fv)
        add(r180)
    }

    if let t = renderGrayscale(cg, width: 8, height: 9) {
        // Transpose (x', y') <- (y, x) maps 8x9 to 9x8, plus horizontal/vertical flips
        // covering rot90, rot270, and both diagonal reflections.
        var tr = [UInt8](repeating: 0, count: 72)
        var r90 = [UInt8](repeating: 0, count: 72)
        var r270 = [UInt8](repeating: 0, count: 72)
        var anti = [UInt8](repeating: 0, count: 72)
        for y in 0..<9 {
            for x in 0..<8 {
                let v = t[y * 8 + x]
                // Destination grid has width 9 (col = y or 8-y) and height 8 (row = x or 7-x)
                tr[x * 9 + y] = v
                r90[x * 9 + (8 - y)] = v
                r270[(7 - x) * 9 + y] = v
                anti[(7 - x) * 9 + (8 - y)] = v
            }
        }
        add(tr)
        add(r90)
        add(r270)
        add(anti)
    }
    return out
}

func extractFloats(from obs: VNFeaturePrintObservation) -> [Float]? {
    let count = obs.elementCount
    guard count > 0, obs.elementType == .float else { return nil }
    var values = [Float](repeating: 0, count: count)
    obs.data.withUnsafeBytes { raw in
        guard let src = raw.bindMemory(to: Float.self).baseAddress else { return }
        for i in 0..<count {
            values[i] = src[i]
        }
    }
    return values
}

/// Quantizes a float vector to peak-scaled signed int8 bytes [-127, 127].
/// Peak scaling preserves ~5x more dynamic range than clamping unit vectors directly,
/// and cosine similarity is scale-invariant when computed from int8 vectors.
func quantizeInt8PeakScaled(_ vec: [Float]) -> Data {
    var maxAbs: Float = 0
    for v in vec {
        let a = abs(v)
        if a > maxAbs { maxAbs = a }
    }
    var out = [UInt8](repeating: 0, count: vec.count)
    if maxAbs > 1e-12 {
        let scale: Float = 127.0 / maxAbs
        for i in 0..<vec.count {
            let scaled = (vec[i] * scale).rounded()
            let clamped = max(-127.0, min(127.0, scaled))
            out[i] = UInt8(bitPattern: Int8(Int(clamped)))
        }
    }
    return Data(out)
}

func cropNormalizedBox(_ cg: CGImage, box: CGRect, padFraction: CGFloat = 0.12) -> CGImage? {
    let w = CGFloat(cg.width)
    let h = CGFloat(cg.height)
    let padX = box.width * padFraction
    let padY = box.height * padFraction
    let minX = max(0.0, box.minX - padX)
    let maxX = min(1.0, box.maxX + padX)
    let minY = max(0.0, box.minY - padY)
    let maxY = min(1.0, box.maxY + padY)
    // Vision uses bottom-left origin; CGImage.cropping uses top-left origin.
    let rect = CGRect(
        x: floor(minX * w),
        y: floor((1.0 - maxY) * h),
        width: ceil((maxX - minX) * w),
        height: ceil((maxY - minY) * h)
    ).intersection(CGRect(x: 0, y: 0, width: w, height: h))
    guard rect.width >= 24, rect.height >= 24 else { return nil }
    return cg.cropping(to: rect)
}

func extractOne(path: String, withRotations: Bool, withAnimals: Bool) -> ExtractResponse {
    switch loadOrientedImage(path: path) {
    case .failure(let err):
        return ExtractResponse(
            path: path, ok: false, error: err.message,
            width: nil, height: nil, dhash: nil, dhash_rot: nil,
            model: nil, dims: nil, vec: nil,
            animal_vec: nil, animal_label: nil, animal_conf: nil
        )
    case .success(let loaded):
        let cg = loaded.cgImage
        guard let dhash = computeDHash(cg) else {
            return ExtractResponse(
                path: path, ok: false, error: "failed to compute dhash",
                width: loaded.origWidth, height: loaded.origHeight, dhash: nil, dhash_rot: nil,
                model: nil, dims: nil, vec: nil,
                animal_vec: nil, animal_label: nil, animal_conf: nil
            )
        }
        let dhashRot = withRotations ? computeDihedralDHashes(cg) : nil

        let fpReq = makeFeaturePrintRequest()
        var requests: [VNRequest] = [fpReq]
        var animalReq: VNRecognizeAnimalsRequest?
        if withAnimals {
            let req = VNRecognizeAnimalsRequest()
            animalReq = req
            requests.append(req)
        }

        let handler = VNImageRequestHandler(cgImage: cg, options: [:])
        do {
            try handler.perform(requests)
        } catch {
            return ExtractResponse(
                path: path, ok: false, error: "vision request failed: \(error.localizedDescription)",
                width: loaded.origWidth, height: loaded.origHeight, dhash: dhash, dhash_rot: dhashRot,
                model: nil, dims: nil, vec: nil,
                animal_vec: nil, animal_label: nil, animal_conf: nil
            )
        }

        guard let fpObs = fpReq.results?.first as? VNFeaturePrintObservation,
              let fullFloats = extractFloats(from: fpObs) else {
            return ExtractResponse(
                path: path, ok: false, error: "empty feature print",
                width: loaded.origWidth, height: loaded.origHeight, dhash: dhash, dhash_rot: dhashRot,
                model: nil, dims: nil, vec: nil,
                animal_vec: nil, animal_label: nil, animal_conf: nil
            )
        }
        let fullB64 = quantizeInt8PeakScaled(fullFloats).base64EncodedString()
        let (modelName, _) = featurePrintModelName()

        var animalB64: String?
        var animalLabel: String?
        var animalConf: Double?

        if let obsList = animalReq?.results as? [VNRecognizedObjectObservation], !obsList.isEmpty {
            // Prefer prominent, high-confidence foreground animals over tiny background detections.
            var bestObs: VNRecognizedObjectObservation?
            var bestScore: Double = 0
            for obs in obsList {
                let area = Double(obs.boundingBox.width * obs.boundingBox.height)
                guard area >= 0.02, let top = obs.labels.first, top.confidence >= 0.5 else { continue }
                let rank = Double(top.confidence) * sqrt(area)
                if rank > bestScore {
                    bestScore = rank
                    bestObs = obs
                }
            }
            if let obs = bestObs, let top = obs.labels.first,
               let crop = cropNormalizedBox(cg, box: obs.boundingBox) {
                let cropReq = makeFeaturePrintRequest()
                let cropHandler = VNImageRequestHandler(cgImage: crop, options: [:])
                if (try? cropHandler.perform([cropReq])) != nil,
                   let cropObs = cropReq.results?.first as? VNFeaturePrintObservation,
                   let cropFloats = extractFloats(from: cropObs) {
                    animalB64 = quantizeInt8PeakScaled(cropFloats).base64EncodedString()
                    animalLabel = top.identifier
                    animalConf = (Double(top.confidence) * 1000.0).rounded() / 1000.0
                }
            }
        }

        return ExtractResponse(
            path: path,
            ok: true,
            error: nil,
            width: loaded.origWidth,
            height: loaded.origHeight,
            dhash: dhash,
            dhash_rot: dhashRot,
            model: modelName,
            dims: fullFloats.count,
            vec: fullB64,
            animal_vec: animalB64,
            animal_label: animalLabel,
            animal_conf: animalConf
        )
    }
}

func printUsage() {
    stderrLine("""
    vision-embed \(toolVersion) - local Apple Vision visual extractor

    Usage:
      vision-embed info
      vision-embed extract [--rotations] [--no-animals] [--] <image_path>...
      vision-embed extract [--rotations] [--no-animals] --stdin
      vision-embed extract [--rotations] [--no-animals] --stdin0
    """)
}

signal(SIGPIPE, SIG_IGN)

let args = Array(CommandLine.arguments.dropFirst())
guard let cmd = args.first else {
    printUsage()
    exit(2)
}

switch cmd {
case "-h", "--help", "help":
    printUsage()
    exit(0)

case "info":
    let (model, dims) = featurePrintModelName()
    emitJSON(InfoResponse(
        version: toolVersion,
        backend: "apple-vision",
        model: model,
        dims: dims,
        quant: "int8",
        phash: "dhash64",
        animals: true
    ))
    exit(0)

case "extract":
    var withRotations = false
    var withAnimals = true
    var fromStdin = false
    var fromStdinNul = false
    var paths: [String] = []
    var i = 1
    while i < args.count {
        let arg = args[i]
        switch arg {
        case "--rotations":
            withRotations = true
        case "--no-animals":
            withAnimals = false
        case "--stdin":
            fromStdin = true
        case "--stdin0":
            fromStdinNul = true
        case "--":
            paths.append(contentsOf: args[(i + 1)...])
            i = args.count
            continue
        default:
            if arg.hasPrefix("-") {
                stderrLine("unknown option: \(arg)")
                exit(2)
            }
            paths.append(arg)
        }
        i += 1
    }

    if fromStdin && fromStdinNul {
        stderrLine("cannot combine --stdin and --stdin0")
        exit(2)
    }
    if !fromStdin && !fromStdinNul && paths.isEmpty {
        stderrLine("extract requires at least one path, --stdin, or --stdin0")
        exit(2)
    }

    for p in paths {
        autoreleasepool {
            emitJSON(extractOne(path: p, withRotations: withRotations, withAnimals: withAnimals))
        }
    }

    if fromStdin {
        while let line = readLine(strippingNewline: true) {
            let cleaned = line.hasSuffix("\r") ? String(line.dropLast()) : line
            if cleaned.isEmpty { continue }
            autoreleasepool {
                emitJSON(extractOne(path: cleaned, withRotations: withRotations, withAnimals: withAnimals))
            }
        }
    }

    if fromStdinNul {
        let raw = FileHandle.standardInput.readDataToEndOfFile()
        var start = raw.startIndex
        for idx in raw.indices where raw[idx] == 0 {
            if idx > start, let p = String(data: raw[start..<idx], encoding: .utf8), !p.isEmpty {
                autoreleasepool {
                    emitJSON(extractOne(path: p, withRotations: withRotations, withAnimals: withAnimals))
                }
            }
            start = raw.index(after: idx)
        }
        if start < raw.endIndex, let p = String(data: raw[start..<raw.endIndex], encoding: .utf8), !p.isEmpty {
            autoreleasepool {
                emitJSON(extractOne(path: p, withRotations: withRotations, withAnimals: withAnimals))
            }
        }
    }
    exit(0)

default:
    stderrLine("unknown command: \(cmd)")
    printUsage()
    exit(2)
}
`;
