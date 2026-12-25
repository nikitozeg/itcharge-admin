// Растровый шрифт для графиков бота: в Cloudflare Worker рисовать текст нечем, поэтому буквы — готовыми картинками.
// Запуск на Mac: xcrun swift tools/make-chart-font.swift > notifier/chart-font.mjs
import CoreGraphics
import CoreText
import Foundation

let chars = Array("0123456789:.,% Мощностькаредняяабарякв кВт").reduce(into: [Character]()) { if !$0.contains($1) { $0.append($1) } }

func glyphs(_ font: String, _ size: CGFloat) -> String {
  let f = CTFontCreateWithName(font as CFString, size, nil)
  var out: [String] = []
  for ch in chars {
    var u = Array(String(ch).utf16), g = [CGGlyph](repeating: 0, count: 1)
    guard CTFontGetGlyphsForCharacters(f, &u, &g, 1) else { fatalError("нет буквы \(ch)") }
    var adv = CGSize.zero, box = CGRect.zero
    CTFontGetAdvancesForGlyphs(f, .horizontal, g, &adv, 1)
    CTFontGetBoundingRectsForGlyphs(f, .horizontal, g, &box, 1)
    let x0 = Int(floor(box.minX)) - 1, y0 = Int(floor(box.minY)) - 1
    let w = box.isEmpty ? 0 : Int(ceil(box.maxX)) + 1 - x0, h = box.isEmpty ? 0 : Int(ceil(box.maxY)) + 1 - y0
    var bytes = [UInt8]()
    if w > 0 {
      var px = [UInt8](repeating: 0, count: w * h)
      let ctx = CGContext(data: &px, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue)!
      ctx.setFillColor(gray: 1, alpha: 1)
      ctx.setShouldSmoothFonts(false)
      var pos = CGPoint(x: -x0, y: -y0)
      CTFontDrawGlyphs(f, &g, &pos, 1, ctx)
      // прозрачность 0…15, по два пикселя в байте, строки сверху вниз
      let a = px.map { Int((Double($0) / 17).rounded()) }
      for i in stride(from: 0, to: a.count, by: 2) { bytes.append(UInt8(a[i] << 4 | (i + 1 < a.count ? a[i + 1] : 0))) }
    }
    out.append("  [\(String(reflecting: String(ch))), \(Int(adv.width.rounded())), \(w), \(h), \(x0), \(y0 + h), '\(Data(bytes).base64EncodedString())'],")
  }
  return "[\n" + out.joined(separator: "\n") + "\n]"
}

print("""
// Создано tools/make-chart-font.swift — руками не править. Шрифт PT Sans © ParaType, лицензия SIL OFL 1.1.
// Буква: [символ, шаг, ширина, высота, отступ слева, высота верха над базовой линией, прозрачность 0–15 в base64 по 2 пикселя в байте].
export const REGULAR = \(glyphs("PTSans-Regular", 30));
export const BOLD = \(glyphs("PTSans-Bold", 34));
""")
