// Camera frames and phone photos are 12–50 MP; an agent needs far less. Shrink the long edge and
// re-encode as JPEG until the result fits the attachment limit.

export const PHOTO_LONG_EDGE = 2048;

function blobFrom(canvas: HTMLCanvasElement, quality: number): Promise<Blob | null> {
  return new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
}

export async function toJpeg(source: CanvasImageSource, width: number, height: number, maxBytes: number, longEdge = PHOTO_LONG_EDGE): Promise<Blob> {
  if (!width || !height) throw new Error('empty image');
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  if (!context) throw new Error('canvas unavailable');
  let edge = Math.min(longEdge, Math.max(width, height));
  try {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const scale = edge / Math.max(width, height);
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      // JPEG has no transparency; without paper under it, a transparent picture turns black.
      context.fillStyle = '#fff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(source, 0, 0, canvas.width, canvas.height);
      for (const quality of [0.85, 0.7]) {
        const blob = await blobFrom(canvas, quality);
        if (blob && blob.size <= maxBytes) return blob;
      }
      edge = Math.round(edge * 0.75);
    }
    throw new Error('photo too large');
  } finally {
    canvas.width = 0; canvas.height = 0;
  }
}

export function photoFileName(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `camera-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.jpg`;
}
