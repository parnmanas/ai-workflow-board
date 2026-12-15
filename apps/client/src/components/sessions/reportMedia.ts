/** Static reports use a file manifest. An empty manifest opens a scoped base
 * for media names created by inline scripts after the report has loaded. */
export type OpenReportMedia = (report: string, assets: string[], signal: AbortSignal) =>
  Promise<{ base: string; files: string[] }>;

const image = /\.(?:png|jpe?g|gif|webp|bmp|avif)$/i;
const video = /\.(?:mp4|m4v|mov|webm|mkv|ogv)$/i;

const viewBase = /^https?:\/\/[^\s"'<>;]+\/report-media\/[a-f0-9]{48}\/$/;

function localPath(raw: string) {
  const path = decodeURIComponent(raw.trim().split(/[?#]/, 1)[0]).replace(/\\/g, '/');
  return path.replace(/^file:\/\/(?:localhost)?(?=\/)/i, '').replace(/^\/(?=[a-z]:\/)/i, '');
}

function reportDirectory(report: string) {
  let path: string;
  try { path = localPath(report); } catch { return ''; }
  return /^(?:[a-z]:\/|\/(?!\/))/i.test(path) ? path.slice(0, path.lastIndexOf('/') + 1) : '';
}

export function reportAsset(raw: string, isVideo: boolean, report = ''): string | null {
  let path: string;
  try {
    path = localPath(raw);
    if (/^(?:[a-z]:\/|\/)/i.test(path)) {
      const dir = reportDirectory(report);
      const prefix = path.slice(0, dir.length);
      if (!dir || (dir.startsWith('/') ? prefix !== dir : prefix.toLowerCase() !== dir.toLowerCase())) return null;
      path = path.slice(dir.length);
    }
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

export interface ReportPreview {
  html: string;
  /** Defined only when the dedicated script sandbox is required. */
  mediaBase?: string;
}

// Relative URLs, including URLs constructed by JS or CSS, resolve natively via
// <base>. An absolute local path added by JS needs the same directory mapping
// as a static image. This runs inside the untrusted frame, never in AWB.
function addReportControls(doc: Document, base: string, report: string) {
  if (!base) return;
  const root = doc.createElement('base');
  root.href = base;
  const script = doc.createElement('script');
  const dir = JSON.stringify(reportDirectory(report)).replace(/</g, '\\u003c');
  script.textContent = String.raw`(function () {
    const dir = ${dir};
    function local(node) {
      for (const attr of ['src', 'poster', 'href']) {
        const raw = node.getAttribute(attr);
        if (!raw || !dir || !/^(?:file:|[a-z]:[\\/]|\/)/i.test(raw)) continue;
        let path;
        try {
          path = decodeURIComponent(raw.split(/[?#]/, 1)[0]).replace(/\\/g, '/')
            .replace(/^file:\/\/(?:localhost)?(?=\/)/i, '').replace(/^\/(?=[a-z]:\/)/i, '');
        } catch { continue; }
        const prefix = path.slice(0, dir.length);
        if (dir.startsWith('/') ? prefix !== dir : prefix.toLowerCase() !== dir.toLowerCase()) continue;
        const parts = path.slice(dir.length).split('/');
        if (parts.every(p => p && !p.startsWith('.') && !/[:?#%]/.test(p))) {
          node.setAttribute(attr, parts.map(encodeURIComponent).join('/'));
        }
      }
    }
    const selector = 'img,video,source,a';
    if (dir) new MutationObserver(changes => {
      for (const change of changes) {
        if (change.type === 'attributes') local(change.target);
        for (const node of change.addedNodes) {
          if (node.nodeType !== 1) continue;
          if (node.matches(selector)) local(node);
          node.querySelectorAll(selector).forEach(local);
        }
      }
    }).observe(document, {subtree:true, childList:true, attributeFilter:['src','poster','href']});
    // A linked original normally opens in another tab. Keep it inside the
    // sandbox. Leave custom click handlers and dialogs to the report.
    window.addEventListener('click', event => {
      const link = event.target.closest('a[href]');
      if (!link || event.defaultPrevented) return;
      event.preventDefault();
      const href = link.getAttribute('href');
      if (href.startsWith('#')) return document.getElementById(href.slice(1))?.scrollIntoView();
      if (!link.href.startsWith(document.baseURI) || !/\.(png|jpe?g|webp|avif|bmp|gif)([?#]|$)/i.test(href)) return;
      const dialog = document.createElement('dialog'), img = new Image();
      dialog.style.cssText = 'padding:0;border:0;max-width:96vw;max-height:96vh;overflow:auto';
      const thumb = link.querySelector('img');
      const rect = thumb?.getBoundingClientRect();
      const point = event.detail && rect && rect.width && rect.height
        ? [(event.clientX - rect.left) / rect.width, (event.clientY - rect.top) / rect.height] : [.5, .5];
      img.onload = () => {
        dialog.scrollLeft = point[0] * img.width - dialog.clientWidth / 2;
        dialog.scrollTop = point[1] * img.height - dialog.clientHeight / 2;
      };
      img.alt = thumb?.alt || '';
      img.src = link.href;
      img.style.cssText = 'display:block;width:auto;height:auto;max-width:none;max-height:none;cursor:zoom-out';
      dialog.append(img);
      dialog.onclick = () => dialog.close();
      dialog.onclose = () => dialog.remove();
      document.body.append(dialog);
      dialog.showModal();
    });
  })()`;
  doc.head.prepend(root, script);
}

export async function reportPreview(text: string, path: string, open: OpenReportMedia | undefined, signal: AbortSignal): Promise<ReportPreview> {
  // A detached document has no browsing context. Do not parse untrusted markup
  // into the active page, where even a temporary <img> could make a request.
  const doc = document.implementation.createHTMLDocument('');
  doc.documentElement.innerHTML = text;
  doc.querySelectorAll('base,meta[http-equiv],script[src],iframe,object,embed,link').forEach(node => node.remove());
  const interactive = !!doc.querySelector('script') ||
    [...doc.querySelectorAll('a[href]')].some(link => reportAsset(link.getAttribute('href')!, false, path)) ||
    [...doc.querySelectorAll('*')].some(node => node.getAttributeNames().some(name => name.startsWith('on')));
  let mediaBase = '';
  if (interactive && open) {
    const { base } = await open(path, [], signal);
    if (!viewBase.test(base)) throw new Error('Invalid media view');
    mediaBase = base + 'assets/';
  }
  const paths = new Map<string, number>();
  const updates: Array<() => void> = [];
  let urls: string[] = [];
  function media(value: string, isVideo = false) {
    const asset = reportAsset(value, isVideo, path);
    if (!asset) return value;
    const fragment = value.match(/#t=[\d.,]+$/)?.[0] ?? '';
    if (interactive) return asset.split('/').map(encodeURIComponent).join('/') + fragment;
    if (!paths.has(asset) && paths.size < 256) paths.set(asset, paths.size);
    const index = paths.get(asset);
    if (index === undefined || !urls.length) return value;
    return urls[index] + fragment;
  }
  function rewrite(value: string, transform: (s: string) => string, set: (s: string) => void) {
    if (interactive) return set(transform(value));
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
  if (interactive) {
    addReportControls(doc, mediaBase, path);
    return { html: '<!doctype html>' + doc.documentElement.outerHTML, mediaBase };
  }
  if (!open || !paths.size) return { html: header() + doc.documentElement.outerHTML };
  const { base, files } = await open(path, [...paths.keys()], signal);
  if (files.length !== paths.size || !files.every(key => /^[a-f0-9]{48}$/.test(key))
    || !viewBase.test(base)) throw new Error('Invalid media view');
  urls = files.map(key => base + key);
  for (const update of updates) update();
  return { html: header(base) + doc.documentElement.outerHTML };
}
