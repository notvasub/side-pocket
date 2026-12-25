import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ModelOption } from '../../../src/shared/index.js';
import { Composer } from '../components/Composer.js';
import { ArtifactLinks } from '../components/MessageView.js';
import { SessionFiles, useSessionFiles } from '../components/SessionFiles.js';
import { shortLabel } from '../components/ModelControls.js';
import { useThreadViewport } from '../lib/useThreadViewport.js';
import { SessionModelPicker } from '../components/SessionModelPicker.js';
import {
  Button,
  EmptyState,
  IconButton,
  LinkButton,
  Sheet,
  Spinner,
  TopBar
} from '../components/primitives.js';
import { StatusBadge } from '../components/StatusBadge.js';
import { Subagents } from '../components/Subagents.js';
import { SuspensionCard } from '../components/SuspensionCard.js';
import { Transcript } from '../components/Transcript.js';
import { api, store, sync } from '../lib/app.js';
import type { StoreState } from '../lib/store.js';
import { useStore } from '../lib/useStore.js';
import { ComputerStatus, OverflowIcon, SessionTabs } from '../components/SessionChrome.js';
import { goBackToSessions, useSearch } from '../lib/router.js';
import type { SendCue } from '../lib/quietMotion.js';
import './Session.css';

const selectConnection = (s: StoreState) => s.connection;

function ArrowDownIcon() {
  return (
    <svg width={18} height={18} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M12 5v14M5 12l7 7 7-7" />
    </svg>
  );
}

/** Refetch the session detail (queue, suspension, subagents); at most one request in flight. */
function useDetailRefresh(id: string): () => void {
  const state = useRef({ running: false, again: false });
  return useCallback(() => {
    const st = state.current;
    if (st.running) {
      st.again = true;
      return;
    }
    st.running = true;
    void (async () => {
      try {
        do {
          st.again = false;
          try {
            const epoch = store.modelEpoch(id);
            store.setDetail(await api.getSession(id), epoch);
          } catch {
            // Keep what we have; the next change or resync retries.
          }
        } while (st.again);
      } finally {
        st.running = false;
      }
    })();
  }, [id]);
}

export function Session({ id }: { id: string }) {
  const selectDetail = useCallback((s: StoreState) => s.details[id], [id]);
  const selectSummary = useCallback((s: StoreState) => s.sessions[id], [id]);
  const selectSyncing = useCallback((s: StoreState) => s.syncing[id] ?? false, [id]);
  const detail = useStore(selectDetail);
  const summary = useStore(selectSummary);
  const syncing = useStore(selectSyncing);
  const connection = useStore(selectConnection);

  const [opened, setOpened] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  const search = useSearch();
  const agentsView = new URLSearchParams(search).get('view') === 'agents';
  const threadScroll = useRef(0);
  const screenRef = useRef<HTMLElement>(null);
  useThreadViewport(screenRef, !agentsView);
  const [modelCatalogue, setModelCatalogue] = useState<ModelOption[]>([]);
  const detailLoaded = !!detail;
  useEffect(() => {
    if (!detailLoaded || agentsView) return;
    let cancelled = false;
    api.getSessionModels(id).then(options => {
      if (!cancelled) setModelCatalogue(options.models);
    }).catch(() => {}); // Retain the real ID if the catalogue isn't available.
    return () => { cancelled = true; };
  }, [detailLoaded, agentsView, id, connection]);
  const threadVisible = useRef(!agentsView);
  threadVisible.current = !agentsView;

  useLayoutEffect(() => {
    if (agentsView) window.scrollTo(0, 0);
    else if (threadScroll.current) window.scrollTo(0, threadScroll.current);
  }, [agentsView]);

  useEffect(() => {
    if (agentsView) return;
    const remember = () => {
      if (threadVisible.current) threadScroll.current = window.scrollY;
    };
    window.addEventListener('scroll', remember, { passive: true });
    return () => window.removeEventListener('scroll', remember);
  }, [agentsView]);
  const [pinSignal, setPinSignal] = useState(0);
  const [pinned, setPinned] = useState(true);

  useEffect(() => {
    const close = sync.openSession(id);
    setOpened(true);
    return close;
  }, [id]);

  useEffect(() => {
    api.markRead(id).catch(() => {});
  }, [id]);

  const refreshDetail = useDetailRefresh(id);
  const status = detail?.status ?? summary?.status ?? 'unknown';
  const updatedAt = summary?.updatedAt;

  // The live feed only carries summaries; refetch the detail when the session changes.
  const firstChange = useRef(true);
  useEffect(() => {
    if (firstChange.current) {
      firstChange.current = false;
      return;
    }
    refreshDetail();
  }, [status, updatedAt, refreshDetail]);

  const [sendCue, setSendCue] = useState<SendCue>();
  const onSent = useCallback((cue?: SendCue) => {
    setSendCue(cue);
    setPinSignal((n) => n + 1);
  }, []);
  const jumpToLatest = useCallback(() => setPinSignal((n) => n + 1), []);

  const title = detail?.title || summary?.title || 'Session';
  const parentId = detail?.parentId ?? summary?.parentId ?? null;
  const isChild = parentId !== null;
  const modelOption = modelCatalogue.find(model => model.id === detail?.modelKey);
  const modelLabel = modelOption ? shortLabel(modelOption) : detail?.modelLabel ?? summary?.modelLabel ?? null;
  const subagentCount = detail?.subagents.length ?? summary?.subagentCount ?? 0;
  const showInput = !isChild || status === 'suspended';
  const running = status === 'running';
  const [filesOpen, setFilesOpen] = useState(false);
  const [artifactId, setArtifactId] = useState<string | null>(null);
  const openedFromFiles = useRef(false);
  const beforeFiles = useRef<{ top: number } | null>(null);
  const detailsButton = useRef<HTMLButtonElement>(null);
  const fromDetails = useRef(false);
  useLayoutEffect(() => {
    if (filesOpen || beforeFiles.current === null) return;
    window.scrollTo(0, beforeFiles.current.top);
    beforeFiles.current = null;
  }, [filesOpen]);
  const files = useSessionFiles(id, detailLoaded, status, connection);
  const openArtifact = useCallback((id: string) => {
    openedFromFiles.current = false;
    beforeFiles.current = { top: window.scrollY };
    setArtifactId(id);
    setFilesOpen(true);
  }, []);
  const artifactLinks = useMemo(() => ({ files: files.items, open: openArtifact }), [files.items, openArtifact]);
  const modelBusy = running || status === 'suspended' || !!(detail?.queued.length || detail?.steering.length);

  const back = isChild
    ? { to: `/s/${encodeURIComponent(parentId)}`, label: 'Back' }
    : { to: '/', label: 'Sessions', onNavigate: goBackToSessions };

  const banner = connection !== 'open' ? 'Reconnecting…' : syncing ? 'Syncing…' : null;

  let body;
  if (!detail) {
    body =
      syncing || !opened ? (
        <Spinner size="lg" label="Loading session" className="session__loading" />
      ) : (
        <EmptyState
          title="Couldn’t load this session"
          message={connection === 'open' ? 'Something went wrong.' : 'Can’t reach your computer right now.'}
          action={
            <Button variant="primary" onClick={() => void sync.resync(id)}>
              Try again
            </Button>
          }
        />
      );
  }

  return (
    <main className="screen session" ref={screenRef}>
      <div className="session__head">
        <TopBar
          title={title}
          back={back}
          right={
            <>
              <ComputerStatus state={connection} compact />
              <IconButton ref={detailsButton} aria-label="Session details" aria-haspopup="dialog" onClick={e => {
                e.currentTarget.focus({ preventScroll: true });
                setInfoOpen(true);
              }}><OverflowIcon /></IconButton>
            </>
          }
        />
        <SessionTabs id={id} active={agentsView ? 'agents' : 'thread'} count={subagentCount}
          onLeaveThread={() => { if (!agentsView) threadScroll.current = window.scrollY; }} />

        {banner && (
          <div className="session__banner" role="status" aria-live="polite">
            <Spinner size="sm" label={banner} />
            <span aria-hidden="true">{banner}</span>
          </div>
        )}
      </div>

      {body ?? (
        <>
          <div className="session__body" hidden={agentsView}>
            <ArtifactLinks.Provider value={artifactLinks}>
              <Transcript sessionId={id} running={running} pinSignal={pinSignal} sendCue={sendCue} onPinnedChange={setPinned}
                resumePosition={filesOpen || agentsView ? null : beforeFiles.current} visible={!agentsView && !filesOpen} />
            </ArtifactLinks.Provider>
            {running && <div className="session__run-state"><StatusBadge status={status} /></div>}
          </div>

          <div className="session__dock" hidden={agentsView}>
            {!pinned && (
              <button type="button" className="session__jump" onClick={jumpToLatest}>
                <ArrowDownIcon />
                <span>Latest</span>
              </button>
            )}
            <div className="session__dock-inner">
              {detail?.suspension && <SuspensionCard sessionId={id} suspension={detail.suspension} />}
              <Composer
                sessionId={id}
                status={status}
                modelLabel={modelLabel}
                modelPickerOpen={modelOpen}
                onChangeModel={!isChild && !detail?.archived ? () => setModelOpen(true) : undefined}
                queued={detail?.queued ?? []}
                steering={detail?.steering ?? []}
                showInput={showInput}
                onSent={onSent}
                onChanged={refreshDetail}
              />
            </div>
          </div>
        </>
      )}

      <Subagents sessionId={id} active={agentsView} />
      {modelOpen && <SessionModelPicker sessionId={id} modelLabel={modelLabel} sessionBusy={modelBusy}
        onClose={() => setModelOpen(false)} onSaved={(next, models) => {
          setModelCatalogue(models);
          store.confirmSessionModel(next);
          refreshDetail();
          setModelOpen(false);
        }} />}
      {filesOpen && <SessionFiles sessionId={id} files={files} id={artifactId}
        fromList={openedFromFiles.current} onSelect={id => {
          openedFromFiles.current = true;
          setArtifactId(id);
        }} onList={() => setArtifactId(null)} onClose={() => {
          setArtifactId(null);
          setFilesOpen(false);
          if (fromDetails.current) {
            fromDetails.current = false;
            requestAnimationFrame(() => detailsButton.current?.focus({ preventScroll: true }));
          }
        }} />}
      <Sheet title="Session details" open={infoOpen} onClose={() => setInfoOpen(false)}
        footer={<div className="session-info__actions">
          <Button block onClick={() => {
            openedFromFiles.current = true;
            beforeFiles.current = { top: window.scrollY };
            fromDetails.current = true;
            files.reload();
            setInfoOpen(false);
            setFilesOpen(true);
          }}>Files{files.items.length > 0 ? ` (${files.items.length})` : ''}</Button>
          <LinkButton to="/settings" block>Settings</LinkButton>
        </div>}>
        <dl className="session-info">
          <div><dt>Status</dt><dd><StatusBadge status={status} /></dd></div>
          {modelLabel && <div><dt>Model</dt><dd>{modelLabel}</dd></div>}
        </dl>
      </Sheet>
    </main>
  );
}
