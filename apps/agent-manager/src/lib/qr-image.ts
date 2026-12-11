// Reads the QR code in a picture on this host: a screenshot (PNG) or a photo (JPEG).
// Decoding is local and in memory; nothing about the picture or its text is logged.

export type QrImageProblem =
  /** Not a PNG or JPEG, or damaged. */
  | 'unreadable'
  /** A readable picture with no QR code the decoder could find. */
  | 'no_qr';

export class QrImageError extends Error {
  constructor(readonly problem: QrImageProblem) { super('QR image ' + problem); this.name = 'QrImageError'; }
}

interface Pixels { data: Uint8ClampedArray; width: number; height: number }

// Phone photos are far larger than a QR code needs; jsQR's cost grows with the pixel count.
const MAX_EDGES = [2400, 1600, 1100, 800];
const MAX_FILE_BYTES = 40 * 1024 * 1024;

function isPng(bytes: Uint8Array) { return bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47; }
function isJpeg(bytes: Uint8Array) { return bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff; }

async function decodePixels(bytes: Uint8Array): Promise<Pixels> {
  if (bytes.length > MAX_FILE_BYTES) throw new QrImageError('unreadable');
  try {
    if (isPng(bytes)) {
      const { PNG } = await import('pngjs');
      const image = PNG.sync.read(Buffer.from(bytes));
      return { data: new Uint8ClampedArray(image.data.buffer, image.data.byteOffset, image.data.length), width: image.width, height: image.height };
    }
    if (isJpeg(bytes)) {
      const jpeg: any = await import('jpeg-js');
      const image = (jpeg.decode ?? jpeg.default.decode)(bytes, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: 120, maxMemoryUsageInMB: 1024 });
      return { data: new Uint8ClampedArray(image.data.buffer, image.data.byteOffset, image.data.length), width: image.width, height: image.height };
    }
  } catch { /* a damaged file; the decoder's message may quote its bytes */ }
  throw new QrImageError('unreadable');
}

/** Area-averaged shrink so the longest edge is at most `edge` (the original when it already is). */
function shrink(source: Pixels, edge: number): Pixels {
  const scale = Math.min(1, edge / Math.max(source.width, source.height));
  if (scale === 1) return source;
  const width = Math.max(1, Math.round(source.width * scale)), height = Math.max(1, Math.round(source.height * scale));
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const y0 = Math.floor(y / scale), y1 = Math.min(source.height, Math.max(y0 + 1, Math.floor((y + 1) / scale)));
    for (let x = 0; x < width; x += 1) {
      const x0 = Math.floor(x / scale), x1 = Math.min(source.width, Math.max(x0 + 1, Math.floor((x + 1) / scale)));
      let r = 0, g = 0, b = 0, count = 0;
      for (let sy = y0; sy < y1; sy += 1) {
        for (let sx = x0; sx < x1; sx += 1) {
          const at = (sy * source.width + sx) * 4;
          // Transparent pixels count as white paper.
          const alpha = source.data[at + 3] / 255;
          r += source.data[at] * alpha + 255 * (1 - alpha);
          g += source.data[at + 1] * alpha + 255 * (1 - alpha);
          b += source.data[at + 2] * alpha + 255 * (1 - alpha);
          count += 1;
        }
      }
      const out = (y * width + x) * 4;
      data[out] = r / count; data[out + 1] = g / count; data[out + 2] = b / count; data[out + 3] = 255;
    }
  }
  return { data, width, height };
}

/** The text of the QR code in a PNG or JPEG. Throws QrImageError; never includes what it read. */
export async function decodeQrImage(bytes: Uint8Array): Promise<string> {
  const pixels = await decodePixels(bytes);
  const module: any = await import('jsqr');
  const jsQR = typeof module.default === 'function' ? module.default : module.default.default;
  const tried = new Set<number>();
  for (const edge of MAX_EDGES) {
    const sized = shrink(pixels, edge);
    if (tried.has(sized.width)) continue;
    tried.add(sized.width);
    const found = jsQR(sized.data, sized.width, sized.height, { inversionAttempts: 'attemptBoth' });
    if (found?.data) return String(found.data);
  }
  throw new QrImageError('no_qr');
}
