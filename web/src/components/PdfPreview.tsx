import { useEffect, useRef, useState } from 'react';
import {
  AnnotationMode, getDocument, GlobalWorkerOptions, version,
  type PDFDocumentLoadingTask, type PDFDocumentProxy, type PDFPageProxy, type RenderTask
} from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import { MAX_PDF_ARTIFACT_PAGES } from '../../../src/shared/artifactLimits.js';
import { ApiError } from '../lib/api.js';
import { api } from '../lib/app.js';
import { Button, ErrorBanner, Spinner } from './primitives.js';
import './PdfPreview.css';

GlobalWorkerOptions.workerSrc = workerUrl;

const PDF_ASSETS = `/assets/pdfjs-${version}/`;
const MAX_CANVAS_PIXELS = 4_500_000;
const MAX_CANVAS_SIDE = 4096;
const MAX_PAGE_TEXT = 48_000;
const ZOOM_LEVELS = [1, 1.25, 1.5, 2] as const;

class PdfPreviewError extends Error {}

function pdfError(error: unknown, opening: boolean) {
  if (error instanceof PdfPreviewError) return error.message;
  if (error instanceof ApiError) {
    if (error.status === 404) return 'This PDF is no longer available.';
    if (error.status === 415 || error.status === 409) return error.message;
    return 'Couldn’t open this PDF. Check your Mac connection and try again.';
  }
  if (error instanceof Error && error.name === 'PasswordException') {
    return 'Password-protected PDFs can’t be previewed.';
  }
  return opening ? 'This PDF couldn’t be read.' : 'This PDF page couldn’t be displayed.';
}

export default function PdfPreview({ sessionId, id }: { sessionId: string; id: string }) {
  const [result, setResult] = useState<{ pdf: PDFDocumentProxy; stop: () => void } | string>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let loading: PDFDocumentLoadingTask | undefined;
    setResult(undefined);
    const deadline = window.setTimeout(() => {
      controller.abort();
      void loading?.destroy().catch(() => {});
      setResult('Opening this PDF took too long. Try again.');
    }, 25_000);
    void (async () => {
      try {
        const data = await api.getArtifactPdf(sessionId, id, controller.signal);
        if (controller.signal.aborted) return;
        loading = getDocument({
          data,
          cMapUrl: PDF_ASSETS + 'cmaps/',
          standardFontDataUrl: PDF_ASSETS + 'standard_fonts/',
          iccUrl: PDF_ASSETS + 'iccs/',
          useWorkerFetch: true,
          useWasm: false,
          isOffscreenCanvasSupported: false,
          enableXfa: false,
          maxImageSize: 12_000_000,
          canvasMaxAreaInBytes: 24 * 1024 * 1024,
          stopAtErrors: true
        });
        const pdf = await loading.promise;
        if (pdf.numPages < 1 || pdf.numPages > MAX_PDF_ARTIFACT_PAGES) {
          throw new PdfPreviewError(`Pocket previews PDFs with 1 to ${MAX_PDF_ARTIFACT_PAGES} pages.`);
        }
        if (pdf.isPureXfa || (await pdf.getJSActions())?.size || await pdf.hasJSActions()) {
          throw new PdfPreviewError('This PDF contains interactive scripts or forms that Pocket can’t preview.');
        }
        if (!controller.signal.aborted) setResult({
          pdf, stop: () => {
            void loading?.destroy().catch(() => {});
            setResult('This PDF page took too long to render. Reopen it to try again.');
          }
        });
      } catch (error) {
        if (!controller.signal.aborted) {
          setResult(pdfError(error, true));
          void loading?.destroy().catch(() => {});
        }
      } finally {
        window.clearTimeout(deadline);
      }
    })();
    return () => {
      window.clearTimeout(deadline);
      controller.abort();
      void loading?.destroy().catch(() => {});
    };
  }, [sessionId, id, attempt]);

  if (typeof result === 'string') return <ErrorBanner message={result} onRetry={() => setAttempt(n => n + 1)} />;
  if (!result) return <Spinner label="Opening PDF" />;
  return <PdfPages pdf={result.pdf} stop={result.stop} />;
}

function PdfPages({ pdf, stop }: { pdf: PDFDocumentProxy; stop: () => void }) {
  const [pageNumber, setPage] = useState(1);
  const [zoomIndex, setZoom] = useState(0);
  const [width, setWidth] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const zoom = ZOOM_LEVELS[zoomIndex]!;
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const measure = () => setWidth(viewport.clientWidth);
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    measure();
    return () => observer.disconnect();
  }, []);

  function go(page: number) {
    if (page === pageNumber || page < 1 || page > pdf.numPages) return;
    setPage(page);
    if (viewportRef.current) viewportRef.current.scrollLeft = 0;
    const root = scrollRef.current?.closest<HTMLElement>('.sheet__body');
    if (root) root.scrollTop = 0;
  }

  return (
    <div className="session-pdf" ref={scrollRef}>
      <div className="session-pdf__toolbar" role="group" aria-label="PDF controls">
        <Button aria-label="Previous page" disabled={pageNumber === 1} onClick={() => go(pageNumber - 1)}>‹</Button>
        <select aria-label="PDF page" value={pageNumber} onChange={event => go(Number(event.target.value))}>
          {Array.from({ length: pdf.numPages }, (_, i) => <option key={i + 1} value={i + 1}>{i + 1} of {pdf.numPages}</option>)}
        </select>
        <Button aria-label="Next page" disabled={pageNumber === pdf.numPages} onClick={() => go(pageNumber + 1)}>›</Button>
        <span className="session-pdf__spacer" />
        <Button aria-label="Zoom out" disabled={zoomIndex === 0} onClick={() => setZoom(i => Math.max(0, i - 1))}>−</Button>
        <Button aria-label="Zoom in" disabled={zoomIndex === ZOOM_LEVELS.length - 1}
          onClick={() => setZoom(i => Math.min(ZOOM_LEVELS.length - 1, i + 1))}>+</Button>
      </div>
      <div className="session-pdf__viewport" ref={viewportRef} data-zoom={zoom}>
        {!!width && <PdfPage key={`${pageNumber}:${width}:${zoom}`} pdf={pdf} number={pageNumber}
          cssWidth={Math.floor(width * zoom)} stop={stop} />}
      </div>
    </div>
  );
}

function PdfPage({ pdf, number, cssWidth, stop }: { pdf: PDFDocumentProxy; number: number; cssWidth: number; stop: () => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [result, setResult] = useState<{ text: string } | string>();
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let cancelled = false;
    let task: RenderTask | undefined;
    let page: PDFPageProxy | undefined;
    const deadline = window.setTimeout(() => {
      cancelled = true;
      task?.cancel();
      stop();
    }, 15_000);
    void (async () => {
      try {
        page = await pdf.getPage(number);
        if (cancelled) return;
        if ((await page.getJSActions())?.size) {
          throw new PdfPreviewError('This PDF page contains active scripts and can’t be previewed.');
        }
        if (cancelled) return;
        const natural = page.getViewport({ scale: 1 });
        if (!Number.isFinite(natural.width) || !Number.isFinite(natural.height) || natural.width <= 0 || natural.height <= 0) {
          throw new PdfPreviewError('This PDF page has an unsupported size.');
        }
        const width = Math.min(cssWidth, 9000 * natural.width / natural.height);
        const height = width * natural.height / natural.width;
        if (width < 1 || height < 1) throw new PdfPreviewError('This PDF page has an unsupported size.');
        const density = Math.min(window.devicePixelRatio || 1, 2, MAX_CANVAS_SIDE / Math.max(width, height),
          Math.sqrt(MAX_CANVAS_PIXELS / (width * height)));
        const viewport = page.getViewport({ scale: width * density / natural.width });
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        canvas.style.width = width + 'px';
        canvas.style.height = height + 'px';
        // Deliberately no annotation, HTML, scripting or text layers. Text for
        // assistive tech is extracted as a bounded plain string, never as markup.
        task = page.render({ canvas, viewport, annotationMode: AnnotationMode.DISABLE, background: '#fff' });
        await task.promise;
        window.clearTimeout(deadline);
        if (cancelled) return;
        setResult({ text: '' });
        const reader = page.streamTextContent().getReader();
        let text = '';
        try {
          while (!cancelled && text.length < MAX_PAGE_TEXT) {
            const next = await reader.read();
            if (next.done) break;
            for (const item of next.value.items) {
              if ('str' in item) text += item.str.slice(0, MAX_PAGE_TEXT - text.length) + ' ';
              if (text.length >= MAX_PAGE_TEXT) break;
            }
          }
        } catch { /* Rendering already succeeded. */ }
        finally { void reader.cancel().catch(() => {}); }
        if (!cancelled) setResult({ text });
      } catch (error) {
        if (!cancelled) setResult(pdfError(error, false));
      } finally {
        window.clearTimeout(deadline);
        page?.cleanup();
      }
    })();
    return () => {
      cancelled = true;
      window.clearTimeout(deadline);
      task?.cancel();
      canvas.width = 0;
      canvas.height = 0;
    };
  }, [pdf, number, cssWidth, stop]);

  return (
    <>
      <canvas ref={canvasRef} className="session-pdf__page" aria-hidden="true" hidden={!result || typeof result === 'string'} />
      {!result ? <Spinner label={`Rendering PDF page ${number}`} /> :
        typeof result === 'string' ? <ErrorBanner message={result} /> : (
          <p className="visually-hidden">{`PDF page ${number} of ${pdf.numPages}. ${result.text || 'No selectable text on this page.'}`}</p>
        )}
    </>
  );
}
