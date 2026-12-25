import { Component, lazy, Suspense, type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { SessionArtifact, SessionArtifactPreview, SessionStatus } from '../../../src/shared/index.js';
import { ApiError } from '../lib/api.js';
import { api } from '../lib/app.js';
import { useQuietExit } from '../lib/quietMotion.js';
import type { ConnectionState } from '../lib/store.js';
import { Markdown } from './MessageView.js';
import { Button, ErrorBanner, Sheet, Spinner } from './primitives.js';
import './SessionFiles.css';

const EMPTY: SessionArtifact[] = [];
const PdfPreview = lazy(() => import('./PdfPreview.js'));

class PdfViewerBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() { return { failed: true }; }

  render() {
    return this.state.failed ? <ErrorBanner message="The PDF viewer couldn’t load. Reload Pocket and try again." /> :
      this.props.children;
  }
}

export function useSessionFiles(id: string, ready: boolean, status: SessionStatus, connection: ConnectionState) {
  const [items, setItems] = useState<SessionArtifact[]>(EMPTY);
  const [state, setState] = useState<'loading' | 'loaded' | 'error'>('loading');
  const [attempt, setAttempt] = useState(0);
  const reload = useCallback(() => setAttempt(value => value + 1), []);

  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    setState('loading');
    api.listArtifacts(id).then(
      files => { if (!cancelled) { setItems(files); setState('loaded'); } },
      () => { if (!cancelled) setState('error'); }
    );
    return () => { cancelled = true; };
  }, [id, ready, status, connection, attempt]);

  return { items, state, reload };
}

function errorMessage(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 404) return 'This file is no longer available.';
    if (error.status === 415 || error.status === 409) return error.message;
  }
  return 'Couldn’t open the file. Check your Mac connection and try again.';
}

function DocIcon() {
  return <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M13.5 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9.5L13.5 3Z" />
    <path d="M13 3v7h7M8.5 14h7M8.5 17h7" />
  </svg>;
}

export function SessionFiles({ sessionId, id, files, fromList, onSelect, onList, onClose }: {
  sessionId: string;
  id: string | null;
  files: ReturnType<typeof useSessionFiles>;
  fromList: boolean;
  onSelect: (id: string) => void;
  onList: () => void;
  onClose: () => void;
}) {
  const [result, setResult] = useState<{ id: string; file?: SessionArtifactPreview; error?: string }>();
  const [attempt, setAttempt] = useState(0);
  const selected = files.items.find(file => file.id === id);
  const isPdf = selected?.kind === 'pdf';
  const contentRef = useRef<HTMLDivElement>(null);
  const motion = useQuietExit();
  const listPosition = useRef(0);
  const returning = useRef<string | null>(null);
  useLayoutEffect(() => {
    const body = contentRef.current?.parentElement;
    if (!body) return;
    body.scrollTop = id ? 0 : listPosition.current;
    if (id && returning.current) contentRef.current?.focus({ preventScroll: true });
    if (!id && returning.current) {
      const focusId = returning.current;
      returning.current = null;
      contentRef.current?.querySelector<HTMLButtonElement>(`[data-file-id="${focusId}"]`)?.focus({ preventScroll: true });
    }
  }, [id]);
  useEffect(() => {
    setResult(undefined);
    if (!id || isPdf) return;
    let cancelled = false;
    api.getArtifact(sessionId, id).then(file => {
      if (!cancelled && file.id === id) setResult({ id, file });
      else if (!cancelled) setResult({ id, error: 'Couldn’t verify this file.' });
    }, error => {
      if (!cancelled) setResult({ id, error: errorMessage(error) });
    });
    return () => { cancelled = true; };
  }, [sessionId, id, isPdf, attempt]);

  const current = result?.id === id ? result : undefined;
  const name = current?.file?.name ?? selected?.name;
  return (
    <Sheet title={id ? name ?? 'File preview' : 'Files'} open quietClosing={motion.closing} quietRootRef={motion.rootRef} onClose={() => motion.exit(onClose)}
      className={id ? 'session-files session-files--preview' : 'session-files'}
      footer={id ? <Button block onClick={() => {
        if (fromList) { setResult(undefined); onList(); } else motion.exit(onClose);
      }}>
        {fromList ? 'Back to files' : 'Back to thread'}
      </Button> : undefined}>
      <div ref={contentRef} tabIndex={-1}>
      {id ? isPdf ? (
        <PdfViewerBoundary key={id}>
          <Suspense fallback={<Spinner label="Opening PDF" />}>
            <PdfPreview sessionId={sessionId} id={id} />
          </Suspense>
        </PdfViewerBoundary>
      ) : current?.file ? (
        <article className="session-file-content" aria-label={current.file.name}>
          {current.file.kind === 'markdown' ? <Markdown text={current.file.text} preview /> : <pre>{current.file.text}</pre>}
        </article>
      ) : current?.error ? <ErrorBanner message={current.error} onRetry={() => setAttempt(n => n + 1)} />
        : <Spinner label="Opening file" /> : files.items.length ? (
        <ul className="session-file-list" aria-label="Session files">
          {files.items.map(file => (
            <li key={file.id}>
              <button type="button" data-file-id={file.id} onClick={() => {
                listPosition.current = contentRef.current?.parentElement?.scrollTop ?? 0;
                returning.current = file.id;
                onSelect(file.id);
              }}>
                <DocIcon />
                <span>{file.name}</span>
                <small>{file.kind === 'pdf' ? 'PDF · ' : ''}{file.size < 1024 ? `${file.size} B` :
                  file.size < 1024 * 1024 ? `${Math.ceil(file.size / 1024)} KB` :
                  `${(file.size / 1024 / 1024).toFixed(1)} MB`}</small>
              </button>
            </li>
          ))}
        </ul>
      ) : files.state === 'loading' ? <Spinner label="Looking for session files" />
        : files.state === 'error' ? <ErrorBanner message="Couldn’t load files from your Mac." onRetry={files.reload} />
          : <p className="session-file-empty">No PDF, Markdown, or text files to preview in this session.</p>}
      </div>
    </Sheet>
  );
}
