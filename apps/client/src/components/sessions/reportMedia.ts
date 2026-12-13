/** A report stays in a scriptless, opaque srcDoc. Only explicitly referenced media
 * can reach the short-lived view, never arbitrary URLs on the AWB origin. */
export type OpenReportMedia = (report: string, assets: string[], signal: AbortSignal) =>
  Promise<{ base: string; files: string[] }>;

const image = /\.(?:png|jpe?g|gif|webp|bmp|avif)$/i;
const video = /\.(?:mp4|m4v|mov|webm|mkv|ogv)$/i;

export function reportAsset(raw: string, isVideo: boolean): string | null {
  let path: string;
  try {
    path = decodeURIComponent(raw.trim().split(/[?#]/, 1)[0]).replace(/\\/g, '/');
  } catch { return null; }
  if (!path || path.length > 2048 || /[:?#%\x00-\x1f\x7f]/.test(path) || !(isVideo ? video : image).test(path)) return null;
  const parts = path.split('/').filter(part => part !== '.');
  if (parts.some(part => !part || part.startsWith('.') || /[. ]$/.test(part))) return null;
  return parts.join('/');
}

function header(base = '') {
  const sources = base ? 'data: ' + base : 'data:';
  return '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="'
    + "default-src 'none'; style-src 'unsafe-inline'; img-src " + sources + '; media-src ' + sources
    + "; font-src data:; base-uri 'none'; form-action 'none'" + '">';
}

export async function reportPreview(text: string, path: string, open: OpenReportMedia | undefined, signal: AbortSignal) {
  if (!open) return header() + text;
  // A detached document has no browsing context. Do not parse untrusted markup
  // into the active page, where even a temporary <img> could make a request.
  const doc = document.implementation.createHTMLDocument('');
  doc.documentElement.innerHTML = text;
  doc.querySelectorAll('base,meta[http-equiv],script,iframe,object,embed,link').forEach(node => node.remove());
  const paths = new Map<string, number>();
  const updates: Array<() => void> = [];
  let urls: string[] = [];
  function media(value: string, isVideo = false) {
    const asset = reportAsset(value, isVideo);
    if (!asset) return value;
    if (!paths.has(asset) && paths.size < 256) paths.set(asset, paths.size);
    const index = paths.get(asset);
    if (index === undefined || !urls.length) return value;
    const fragment = value.match(/#t=[\d.,]+$/)?.[0] ?? '';
    return urls[index] + fragment;
  }
  function rewrite(value: string, transform: (s: string) => string, set: (s: string) => void) {
    transform(value); // First pass collects and deduplicates paths.
    updates.push(() => set(transform(value)));
  }
  function css(value: string) {
    return value.replace(/url\((?:\s*"([^"]*)"\s*|\s*'([^']*)'\s*|([^'")]*))\)/gi, (match, double, single, bare) => {
      const name = double ?? single ?? bare;
      const url = media(name);
      return url === name ? match : 'url("' + url + '")';
    });
  }
  for (const node of doc.querySelectorAll('img,source,video,[style],style')) {
    const attr = (name: string, transform: (s: string) => string) => {
      const value = node.getAttribute(name);
      if (value) rewrite(value, transform, next => node.setAttribute(name, next));
    };
    const clip = node.matches('video, video > source');
    if (node.matches('img, picture > source') || clip) {
      attr('src', s => media(s, clip));
      attr('srcset', s => s.replace(/(^|,\s*)([^\s,]+)/g, (_, separator, url) => separator + media(url)));
    }
    if (node.matches('video')) {
      attr('poster', media);
      node.setAttribute('controls', '');
      node.setAttribute('playsinline', '');
      node.removeAttribute('autoplay');
      if (!node.hasAttribute('preload')) node.setAttribute('preload', 'metadata');
    }
    attr('style', css);
    if (node.matches('style')) rewrite(node.textContent || '', css, next => { node.textContent = next; });
  }
  if (!paths.size) return header() + text;
  const { base, files } = await open(path, [...paths.keys()], signal);
  if (files.length !== paths.size || !files.every(key => /^[a-f0-9]{48}$/.test(key))
    || !/^https?:\/\/[^\s"'<>;]+\/report-media\/[a-f0-9]{48}\/$/.test(base)) throw new Error('Invalid media view');
  urls = files.map(key => base + key);
  for (const update of updates) update();
  return header(base) + doc.documentElement.outerHTML;
}
