// QR decoding for the camera and for screenshots, entirely in this browser.
// BarcodeDetector first (Chrome on Android and macOS, recent Safari); where it is missing or
// cannot read QR codes (Chrome on Linux/Windows, Firefox, older iOS) jsQR is loaded on demand,
// so the ~130 KB decoder never ships to people who do not scan.

type Detector = { detect(source: ImageBitmapSource): Promise<{ rawValue: string }[]> };
type DetectorClass = {
  new (options: { formats: string[] }): Detector;
  getSupportedFormats?: () => Promise<string[]>;
};

export type QrSource = HTMLVideoElement | HTMLImageElement | ImageBitmap | HTMLCanvasElement;

export interface QrDecoder {
  /** The text of a QR code in the frame, or null. Never logs what it read. */
  decode(source: QrSource, width: number, height: number, thorough?: boolean): Promise<string | null>;
}

let nativeDetector: Promise<Detector | null> | null = null;
function native(): Promise<Detector | null> {
  nativeDetector ??= (async () => {
    const Native = (globalThis as { BarcodeDetector?: DetectorClass }).BarcodeDetector;
    if (!Native) return null;
    try {
      const formats = await Native.getSupportedFormats?.();
      if (formats && !formats.includes('qr_code')) return null;
      return new Native({ formats: ['qr_code'] });
    } catch { return null; }
  })();
  return nativeDetector;
}

// Live frames are decoded at this size; jsQR's cost grows with pixels and phone cameras send 1080p+.
const LIVE_EDGE = 960;
// Screenshots keep more detail: a QR code can be a small part of a full-page capture.
const FILE_EDGE = 2400;

let canvas: HTMLCanvasElement | null = null;
async function jsqrDecode(source: QrSource, width: number, height: number, thorough: boolean): Promise<string | null> {
  const { default: jsQR } = await import('jsqr');
  const scale = Math.min(1, (thorough ? FILE_EDGE : LIVE_EDGE) / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
  canvas ??= document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) return null;
  context.drawImage(source, 0, 0, w, h);
  const pixels = context.getImageData(0, 0, w, h);
  const found = jsQR(pixels.data, w, h, { inversionAttempts: thorough ? 'attemptBoth' : 'dontInvert' });
  // Do not leave the last frame (it may show the secret's QR code) in a reused canvas.
  context.clearRect(0, 0, w, h);
  return found?.data || null;
}

export function createQrDecoder(): QrDecoder {
  return {
    async decode(source, width, height, thorough = false) {
      if (!width || !height) return null;
      const detector = await native();
      if (detector) {
        try {
          const codes = await detector.detect(source);
          const text = codes.find(code => code.rawValue)?.rawValue;
          if (text) return text;
          // Some platforms' detectors miss inverted or tiny codes in screenshots; try jsQR too.
          if (!thorough) return null;
        } catch { /* fall through to jsQR */ }
      }
      return jsqrDecode(source, width, height, thorough);
    },
  };
}

/** Load a picked or pasted image (never uploaded) for decoding. */
export async function loadImage(file: Blob): Promise<{ image: HTMLImageElement; width: number; height: number; release: () => void }> {
  const url = URL.createObjectURL(file);
  const image = new Image();
  image.decoding = 'async';
  try {
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error('image unreadable'));
      image.src = url;
    });
  } catch (error) { URL.revokeObjectURL(url); throw error; }
  return { image, width: image.naturalWidth, height: image.naturalHeight, release: () => URL.revokeObjectURL(url) };
}

/** The QR text in an image file, or null when the image has none. */
export async function decodeQrImage(file: Blob, decoder = createQrDecoder()): Promise<string | null> {
  const { image, width, height, release } = await loadImage(file);
  try { return await decoder.decode(image, width, height, true); }
  finally { release(); }
}
