import type { PDFDocumentLoadingTask, PDFPageProxy, RenderTask } from 'pdfjs-dist';

/** PDF.js, loaded with the first PDF on the screen. Its worker, fonts and character maps come from AWB itself (scripts/copy-pdf-assets.mjs). */
let library: Promise<typeof import('pdfjs-dist')> | null = null;
function pdfjs() {
  library ??= Promise.all([import('pdfjs-dist/legacy/build/pdf.mjs'), import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url')])
    .then(([pdf, worker]) => { pdf.GlobalWorkerOptions.workerSrc = worker.default; return pdf; })
    .catch(error => { library = null; throw error; });
  return library;
}

/** The size in which the server keeps the parts of a file. */
const PART_BYTES = 2 * 1024 * 1024;

/** The caller ends it with `destroy()`. */
export async function openPdf(url: string): Promise<PDFDocumentLoadingTask> {
  const { getDocument } = await pdfjs();
  return getDocument({
    url, cMapUrl: '/pdfjs/cmaps/', standardFontDataUrl: '/pdfjs/standard_fonts/', wasmUrl: '/pdfjs/wasm/', iccUrl: '/pdfjs/iccs/',
    // Only the parts that the shown pages need.
    rangeChunkSize: PART_BYTES, disableAutoFetch: true, disableStream: true,
  });
}

/** A larger canvas is refused by some phones; it is drawn less sharp instead. */
const CANVAS_MAX_PIXELS = 12_000_000;

/** Draws a page `width` CSS pixels wide. */
export function drawPage(page: PDFPageProxy, canvas: HTMLCanvasElement, width: number, density = window.devicePixelRatio || 1): RenderTask {
  const size = page.getViewport({ scale: 1 });
  const wanted = (width / size.width) * density;
  const scale = Math.min(wanted, Math.sqrt(CANVAS_MAX_PIXELS / (size.width * size.height)));
  const viewport = page.getViewport({ scale });
  canvas.width = Math.max(1, Math.round(viewport.width));
  canvas.height = Math.max(1, Math.round(viewport.height));
  return page.render({ canvas, viewport });
}
