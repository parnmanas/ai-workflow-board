import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import { t } from '../../i18n/core';
import { useCloseOnBack } from '../common/useCloseOnBack';
import { useDialogFocus } from '../useDialogFocus';
import { memoApi, type MemoFile } from './memoApi';
import { drawPage, openPdf } from './pdf';
import { useWidth } from './useWidth';

const ZOOMS = [0.75, 1, 1.25, 1.5, 2, 3];
const PAGE_MAX_WIDTH = 900;

function usePdf(file: MemoFile): { pdf: PDFDocumentProxy | null; problem: string } {
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [problem, setProblem] = useState('');
  useEffect(() => {
    let task: PDFDocumentLoadingTask | undefined, ended = false;
    void (async () => {
      try {
        task = await openPdf(memoApi.fileUrl(file.id));
        if (ended) return void task.destroy();
        const opened = await task.promise;
        if (!ended) setPdf(opened);
      } catch (error) {
        if (!ended) setProblem((error as Error).name === 'PasswordException' ? t('This PDF asks for a password. Download it to open it.') : t('This PDF cannot be shown here. Download it to open it.'));
      }
    })();
    return () => { ended = true; setPdf(null); setProblem(''); void task?.destroy(); };
  }, [file.id]);
  return { pdf, problem };
}

/** One page. The old one stays until the new one is drawn. */
function PdfPage({ pdf, page, width, onRatio }: { pdf: PDFDocumentProxy; page: number; width: number; onRatio?: (ratio: number) => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (!width) return;
    let task: RenderTask | undefined, ended = false;
    void (async () => {
      const sheet = await pdf.getPage(page);
      if (ended) return;
      const next = document.createElement('canvas');
      task = drawPage(sheet, next, width);
      await task.promise;
      const shown = canvas.current;
      if (ended || !shown) return;
      shown.width = next.width;
      shown.height = next.height;
      shown.getContext('2d')?.drawImage(next, 0, 0);
      next.width = 0;
      onRatio?.(shown.width / shown.height);
    })().catch(() => { /* Cancelled, or a page that cannot be drawn stays white. */ });
    return () => { ended = true; task?.cancel(); };
  }, [pdf, page, width]);
  return <canvas ref={canvas} className="memo-pdf-page" role="img" aria-label={t('Page {page} of {total}', { page, total: pdf.numPages })} />;
}

/** A PDF in a memo: its pages can be turned in place, and it opens to the whole screen for reading. */
export function MemoPdf({ file, menu }: { file: MemoFile; menu: React.ReactNode }) {
  const { pdf, problem } = usePdf(file);
  const [page, setPage] = useState(1);
  const [reading, setReading] = useState(false);
  const [ratio, setRatio] = useState(file.width && file.height ? file.width / file.height : 1 / Math.SQRT2);
  const box = useRef<HTMLDivElement>(null);
  const width = useWidth(box, 8);
  const total = pdf?.numPages ?? file.pages ?? 1;
  return <div className="memo-pdf">
    <div ref={box} className="memo-pdf-paper" style={{ aspectRatio: ratio, '--memo-ratio': ratio } as React.CSSProperties}>
      {pdf ? <button type="button" className="memo-pdf-open" aria-label={t('Read {name} on the whole screen', { name: file.name })} onClick={() => setReading(true)}>
        <PdfPage pdf={pdf} page={page} width={width} onRatio={setRatio} />
      </button>
        : problem ? <p role="alert">{problem}</p>
          : file.has_thumb ? <img className="memo-pdf-page" src={memoApi.thumbUrl(file.id)} alt="" /> : <p>{t('Loading…')}</p>}
    </div>
    <div className="memo-file-bar">
      <span className="memo-file-name" title={file.name}>{file.name}</span>
      {total > 1 && <span className="memo-pdf-turn">
        <button type="button" className="memo-tool" aria-label={t('Previous page')} disabled={!pdf || page <= 1} onClick={() => setPage(page - 1)}>‹</button>
        <span className="memo-pdf-count">{page} / {total}</span>
        <button type="button" className="memo-tool" aria-label={t('Next page')} disabled={!pdf || page >= total} onClick={() => setPage(page + 1)}>›</button>
      </span>}
      {menu}
    </div>
    {reading && pdf && <PdfReader pdf={pdf} file={file} start={page} onClose={at => { setPage(at); setReading(false); }} />}
  </div>;
}

/** The whole document below each other. Pages far from the screen are not drawn, or a long one would fill the memory. */
function PdfReader({ pdf, file, start, onClose }: { pdf: PDFDocumentProxy; file: MemoFile; start: number; onClose: (page: number) => void }) {
  const list = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(1);
  const [page, setPage] = useState(start);
  const [near, setNear] = useState<ReadonlySet<number>>(new Set([start]));
  const [ratios, setRatios] = useState<Record<number, number>>({});
  const room = useWidth(list, 8);
  const width = Math.min(room - 16, PAGE_MAX_WIDTH) * zoom;
  const close = () => onClose(page);
  useCloseOnBack(close);
  useDialogFocus({ active: true, trap: true, containerRef: dialog });

  useEffect(() => {
    const root = list.current;
    if (!root || typeof IntersectionObserver === 'undefined') return;
    const watch = new IntersectionObserver(entries => setNear(before => {
      const next = new Set(before);
      for (const entry of entries) next[entry.isIntersecting ? 'add' : 'delete'](Number((entry.target as HTMLElement).dataset.page));
      return next;
    }), { root, rootMargin: '100% 0px' });
    for (const sheet of root.children) watch.observe(sheet);
    root.children[start - 1]?.scrollIntoView();
    return () => watch.disconnect();
  }, [pdf]);

  function onScroll() {
    const root = list.current;
    if (!root) return;
    const middle = root.scrollTop + root.clientHeight / 3;
    const at = ([...root.children] as HTMLElement[]).findIndex(sheet => sheet.offsetTop + sheet.offsetHeight > middle);
    setPage(at < 0 ? pdf.numPages : at + 1);
  }

  const step = (by: number) => setZoom(ZOOMS[ZOOMS.indexOf(zoom) + by] ?? zoom);
  // Outside the memo in the page, whose own Tab order and shortcuts would take the keys.
  return createPortal(<div ref={dialog} className="memo-reader" role="dialog" aria-modal="true" aria-label={file.name} onKeyDown={event => {
    if (event.key === 'Escape') { event.stopPropagation(); close(); }
  }}>
    <div className="memo-reader-bar">
      <button type="button" className="memo-tool" aria-label={t('Close')} onClick={close}>✕</button>
      <span className="memo-file-name" title={file.name}>{file.name}</span>
      <span className="memo-pdf-count">{page} / {pdf.numPages}</span>
      <button type="button" className="memo-tool" aria-label={t('Zoom out')} disabled={zoom === ZOOMS[0]} onClick={() => step(-1)}>−</button>
      <button type="button" className="memo-tool" aria-label={t('Zoom in')} disabled={zoom === ZOOMS[ZOOMS.length - 1]} onClick={() => step(1)}>+</button>
    </div>
    <div ref={list} className="memo-reader-pages" tabIndex={0} onScroll={onScroll}>
      {Array.from({ length: pdf.numPages }, (_, index) => index + 1).map(number =>
        <div key={number} data-page={number} className="memo-reader-page" style={{ width: Math.max(0, width), aspectRatio: ratios[number] ?? ratios[start] ?? 1 / Math.SQRT2 }}>
          {near.has(number) && <PdfPage pdf={pdf} page={number} width={Math.max(0, width)} onRatio={ratio => setRatios(all => all[number] === ratio ? all : { ...all, [number]: ratio })} />}
        </div>)}
    </div>
  </div>, document.body);
}
