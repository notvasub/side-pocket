import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { ControlAction, ControlKey, SessionStatus, TabSummary } from '../../../src/shared/index.js';
import { FrameView, type FramePointer, type FrameScroll } from '../components/FrameView.js';
import {
  Button,
  ChevronLeftIcon,
  ChevronRightIcon,
  EmptyState,
  ErrorBanner,
  IconButton,
  Spinner,
  TopBar
} from '../components/primitives.js';
import { StatusBadge } from '../components/StatusBadge.js';
import { ApiError } from '../lib/api.js';
import { api, store, sync } from '../lib/app.js';
import type { StoreState } from '../lib/store.js';
import { useStore } from '../lib/useStore.js';
import { ComputerStatus, SessionTabs } from '../components/SessionChrome.js';
import './Browser.css';

const MAX_TYPE = 2000;
const MAX_URL = 2048;
/** Errors that mean this device no longer drives the tab. */
// stale_frame is not a lost grab: the bridge keeps it, the user just waits for a fresh frame.
const LOST_CODES = new Set(['no_grab', 'agent_driving']);

function ReloadIcon() {
  return (
    <svg width={22} height={22} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7" />
    </svg>
  );
}

function GlobeIcon() {
  return (
    <svg width={40} height={40} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" />
    </svg>
  );
}

function errorText(err: unknown): string {
  if (err instanceof ApiError) return err.code === 'network' ? 'Can’t reach your computer.' : err.message;
  return 'Something went wrong.';
}

function lostText(code: string): string {
  switch (code) {
    case 'stale_frame':
      return 'The page changed size.';
    case 'agent_driving':
      return 'The agent is using the browser again.';
    case 'no_grab':
      return 'This device no longer has control.';
    default:
      return 'Control was taken back.';
  }
}

/** Accept http(s) links; a bare host gets https://. Returns null for anything else. */
function normalizeUrl(raw: string): string | null {
  let s = raw.trim();
  if (!s) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    if (/^(javascript|data|file|about|blob|mailto|vbscript|chrome|view-source):/i.test(s)) return null;
    s = `https://${s}`;
  }
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (!u.hostname) return null;
  return u.href.length <= MAX_URL ? u.href : null;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

function sortTabs(tabs: TabSummary[]): TabSummary[] {
  return tabs.slice().sort((a, b) => Number(b.isActive) - Number(a.isActive));
}

// --- Tab list ------------------------------------------------------------------

function TabList({
  tabs,
  selected,
  onSelect,
  rootId
}: {
  tabs: TabSummary[];
  selected: string | null;
  onSelect: (targetId: string) => void;
  rootId: string;
}) {
  return (
    <ul className="browser__tabs" aria-label="Tabs">
      {tabs.map((tab) => {
        const current = tab.targetId === selected;
        return (
          <li key={tab.targetId}>
            <button
              type="button"
              className="browser__tab"
              aria-current={current || undefined}
              onClick={() => onSelect(tab.targetId)}
            >
              <span className="browser__tab-title">{tab.title || hostOf(tab.url) || 'Untitled'}</span>
              <span className="browser__tab-meta">
                {tab.isActive && <span className="browser__tag">Active</span>}
                {tab.sessionId !== rootId && <span className="browser__tag">Subagent</span>}
                <span className="browser__tab-url">{hostOf(tab.url)}</span>
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

// --- Screen --------------------------------------------------------------------

export function Browser({ id }: { id: string }) {
  const selectDetail = useCallback((s: StoreState) => s.details[id], [id]);
  const selectSummary = useCallback((s: StoreState) => s.sessions[id], [id]);
  // Subagent tabs are listed with the parent's tabs, but the daemon reports their changes under
  // the subagent's id, so refresh on any of them.
  const selectTabsVersion = useCallback((s: StoreState) => {
    // Children from the detail snapshot plus any spawned since (they arrive as live session upserts).
    const childIds = new Set(s.details[id]?.subagents.map((c) => c.id) ?? []);
    for (const summary of Object.values(s.sessions)) if (summary.parentId === id) childIds.add(summary.id);
    const ids = [...childIds].sort();
    return [s.tabsVersion[id] ?? 0, ...ids.map((c) => `${c}=${s.tabsVersion[c] ?? 0}`)].join(':');
  }, [id]);
  const selectConnection = useCallback((s: StoreState) => s.connection, []);
  const detail = useStore(selectDetail);
  const summary = useStore(selectSummary);
  const tabsVersion = useStore(selectTabsVersion);
  const connection = useStore(selectConnection);

  useEffect(() => sync.openSession(id), [id]);

  // --- Tabs ---
  const [tabs, setTabs] = useState<TabSummary[] | null>(null);
  const [tabsError, setTabsError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [reloadTabs, setReloadTabs] = useState(0);

  useEffect(() => {
    let stale = false;
    api
      .getTabs(id)
      .then((list) => {
        if (stale) return;
        setTabs(sortTabs(list));
        setTabsError(null);
      })
      .catch((err: unknown) => {
        if (stale) return;
        setTabsError(errorText(err));
      });
    return () => {
      stale = true;
    };
  }, [id, tabsVersion, reloadTabs]);

  const tab = tabs?.find((t) => t.targetId === selected) ?? null;

  // The selected tab closed.
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    if (tabs && selected && !tabs.some((t) => t.targetId === selected)) {
      setSelected(null);
      setNotice('That tab was closed.');
    }
  }, [tabs, selected]);

  const parentStatus: SessionStatus = detail?.status ?? summary?.status ?? 'unknown';
  const ownerId = tab?.sessionId ?? id;
  const selectOwner = useCallback((s: StoreState) => (ownerId === id ? undefined : s.sessions[ownerId]), [ownerId, id]);
  const ownerSummary = useStore(selectOwner);
  const ownerSub = ownerId === id ? undefined : detail?.subagents.find((sa) => sa.id === ownerId);
  const ownerRunning =
    ownerId !== id && (ownerSummary ? ownerSummary.status === 'running' : (ownerSub?.isRunning ?? ownerSub?.status === 'running'));
  const parentRunning = parentStatus === 'running';
  const agentDriving = parentRunning || ownerRunning;

  return (
    <main className="screen browser">
      <div className="session__head browser__head">
        <TopBar
          title={tab ? tab.title || hostOf(tab.url) || 'Browser' : detail?.title || summary?.title || 'Browser'}
          back={{ to: `/s/${encodeURIComponent(id)}`, label: 'Session' }}
          right={<ComputerStatus state={connection} compact />}
          subtitle={<StatusBadge status={parentStatus} />}
        />
        <SessionTabs id={id} active="browser" count={detail?.subagents.length ?? summary?.subagentCount ?? 0} />
        {connection !== 'open' && (
          <div className="browser__banner" role="status" aria-live="polite">Reconnecting…</div>
        )}
      </div>

      <div className="browser__body">
        {tabsError && (
          <ErrorBanner message={tabsError} onRetry={() => setReloadTabs((n) => n + 1)} onDismiss={() => setTabsError(null)} />
        )}
        {notice && <ErrorBanner title="Tab closed" message={notice} onDismiss={() => setNotice(null)} />}

        {tabs === null ? (
          !tabsError && <Spinner size="lg" label="Loading tabs" className="browser__loading" />
        ) : tabs.length === 0 ? (
          <EmptyState icon={<GlobeIcon />} title="No open tabs" message="Tabs the agent opens show up here." />
        ) : tab ? (
          <>
            {tabs.length > 1 && (
              <div className="browser__strip">
                <TabList tabs={tabs} selected={selected} onSelect={setSelected} rootId={id} />
              </div>
            )}
            <TabPanel
              key={tab.targetId}
              sessionId={id}
              tab={tab}
              agentDriving={agentDriving}
              pauseTarget={parentRunning ? id : ownerRunning ? ownerId : id}
              onClose={() => setSelected(null)}
            />
          </>
        ) : (
          <>
            <p className="browser__hint">Pick a tab to watch it live.</p>
            <TabList tabs={tabs} selected={null} onSelect={(t) => { setNotice(null); setSelected(t); }} rootId={id} />
          </>
        )}
      </div>
    </main>
  );
}

// --- One tab: frames + control handshake -------------------------------------------

type Busy = 'grab' | 'release' | 'pause' | null;

function TabPanel({
  sessionId,
  tab,
  agentDriving,
  pauseTarget,
  onClose
}: {
  sessionId: string;
  tab: TabSummary;
  agentDriving: boolean;
  pauseTarget: string;
  onClose: () => void;
}) {
  const targetId = tab.targetId;
  const selectHeld = useCallback(
    (s: StoreState) => s.grabs[targetId]?.heldByThisDevice === true && s.grabs[targetId]?.sessionId === sessionId,
    [targetId, sessionId]
  );
  const storeHeld = useStore(selectHeld);

  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<string | null>(null);
  const [lost, setLost] = useState<string | null>(null);
  const [frame, setFrame] = useState<{ w: number; h: number } | null>(null);

  // What this device means to hold; guards against our own release reading as a loss.
  const wantHeld = useRef(false);
  const releasing = useRef(false);

  const held = storeHeld && lost === null;

  // grab.changed took control away.
  const prevStoreHeld = useRef(storeHeld);
  useEffect(() => {
    const was = prevStoreHeld.current;
    prevStoreHeld.current = storeHeld;
    if (was && !storeHeld && wantHeld.current && !releasing.current) {
      wantHeld.current = false;
      setLost('Control was taken back.');
    }
  }, [storeHeld]);

  // Release on leave (unmount or a different tab).
  useEffect(() => {
    return () => {
      if (wantHeld.current) {
        wantHeld.current = false;
        releasing.current = true;
        store.setGrab(sessionId, targetId, false);
        api.release(sessionId, targetId).catch(() => {});
      }
    };
  }, [sessionId, targetId]);

  // Geometry of the frame currently drawn; every control carries it.
  const geom = useRef<{ w: number; h: number } | null>(null);
  const onFrameSize = useCallback((s: { w: number; h: number }) => {
    geom.current = s;
    setFrame(s);
  }, []);

  // Controls go out in order; a lost grab drops the rest.
  const chain = useRef<Promise<void>>(Promise.resolve());
  const epoch = useRef(0);
  const heldRef = useRef(held);
  heldRef.current = held;

  const loseControl = useCallback(
    (code: string) => {
      wantHeld.current = false;
      epoch.current += 1;
      setLost(lostText(code));
      store.setGrab(sessionId, targetId, false);
    },
    [sessionId, targetId]
  );

  const send = useCallback(
    (action: ControlAction, size?: { w: number; h: number }) => {
      if (!heldRef.current) return;
      const g = size ?? geom.current;
      if (!g) return;
      const myEpoch = epoch.current;
      chain.current = chain.current.then(async () => {
        if (myEpoch !== epoch.current || !heldRef.current) return;
        try {
          await api.control({ sessionId, targetId, frameW: g.w, frameH: g.h, ...action });
        } catch (err) {
          if (myEpoch !== epoch.current) return;
          if (err instanceof ApiError && LOST_CODES.has(err.code)) loseControl(err.code);
          else if (err instanceof ApiError && err.code === 'stale_frame')
            setError('The page changed. Wait for the next frame, then try again.');
          else setError(errorText(err));
        }
      });
    },
    [sessionId, targetId, loseControl]
  );

  const onPointer = useCallback(
    (p: FramePointer) => send({ action: 'click', x: p.x, y: p.y }, { w: p.frameW, h: p.frameH }),
    [send]
  );
  const onScroll = useCallback(
    (s: FrameScroll) => send({ action: 'scroll', x: s.x, y: s.y, dx: s.dx, dy: s.dy }, { w: s.frameW, h: s.frameH }),
    [send]
  );

  async function takeControl() {
    setBusy('grab');
    setError(null);
    try {
      await api.grab(sessionId, targetId);
      wantHeld.current = true;
      releasing.current = false;
      epoch.current += 1;
      setLost(null);
      store.setGrab(sessionId, targetId, true);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'agent_driving') {
        setError('The agent is using this tab. Pause the session first.');
        void sync.resync(sessionId);
      } else if (err instanceof ApiError && err.code === 'grab_held') {
        setError('Another device has control of this tab.');
      } else {
        setError(errorText(err));
      }
    } finally {
      setBusy(null);
    }
  }

  async function releaseControl() {
    setBusy('release');
    setError(null);
    wantHeld.current = false;
    releasing.current = true;
    epoch.current += 1;
    try {
      await api.release(sessionId, targetId);
    } catch (err) {
      if (!(err instanceof ApiError && err.code === 'no_grab')) setError(errorText(err));
    } finally {
      store.setGrab(sessionId, targetId, false);
      releasing.current = false;
      setLost(null);
      setBusy(null);
    }
  }

  async function pause() {
    setBusy('pause');
    setError(null);
    try {
      await api.interrupt(pauseTarget);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  }

  // --- URL bar ---
  const [url, setUrl] = useState(tab.url);
  const [urlFocused, setUrlFocused] = useState(false);
  const [urlError, setUrlError] = useState<string | null>(null);
  useEffect(() => {
    if (!urlFocused) setUrl(tab.url);
  }, [tab.url, urlFocused]);

  function submitUrl(e: FormEvent) {
    e.preventDefault();
    const next = normalizeUrl(url);
    if (!next) {
      setUrlError('Use an http or https link.');
      return;
    }
    setUrlError(null);
    setUrl(next);
    send({ action: 'navigate', url: next });
    (document.activeElement as HTMLElement | null)?.blur?.();
  }

  // --- Keyboard field ---
  const [text, setText] = useState('');

  function typeText() {
    if (!text) return;
    for (let i = 0; i < text.length; i += MAX_TYPE) send({ action: 'type', text: text.slice(i, i + MAX_TYPE) });
    setText('');
  }

  function submitText(e: FormEvent) {
    e.preventDefault();
    typeText();
  }

  function onTextKey(e: KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Backspace' && text === '') {
      e.preventDefault();
      send({ action: 'key', key: 'Backspace' });
    } else if (e.key === 'Tab' && !e.shiftKey) {
      e.preventDefault();
      typeText();
      send({ action: 'key', key: 'Tab' });
    }
  }

  const keys: Array<{ key: ControlKey; label: string; aria: string }> = [
    { key: 'Enter', label: 'Enter', aria: 'Enter' },
    { key: 'Backspace', label: '⌫', aria: 'Backspace' },
    { key: 'Tab', label: 'Tab', aria: 'Tab' },
    { key: 'Escape', label: 'Esc', aria: 'Escape' },
    { key: 'ArrowUp', label: '↑', aria: 'Arrow up' },
    { key: 'ArrowDown', label: '↓', aria: 'Arrow down' }
  ];

  const canSend = held && frame !== null;

  return (
    <section className="browser__panel" aria-label="Tab">
      <div className="browser__nav">
        <IconButton aria-label="All tabs" onClick={onClose} className="browser__all">
          <TabsIcon />
        </IconButton>
        <IconButton aria-label="Back" disabled={!canSend} onClick={() => send({ action: 'back' })}>
          <ChevronLeftIcon size={22} />
        </IconButton>
        <IconButton aria-label="Forward" disabled={!canSend} onClick={() => send({ action: 'forward' })}>
          <ChevronRightIcon size={22} />
        </IconButton>
        <IconButton aria-label="Reload" disabled={!canSend} onClick={() => send({ action: 'reload' })}>
          <ReloadIcon />
        </IconButton>
      </div>

      <form className="browser__url" onSubmit={submitUrl} noValidate>
        <input
          className="browser__url-input"
          type="url"
          inputMode="url"
          enterKeyHint="go"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          autoComplete="off"
          aria-label="Address"
          value={url}
          maxLength={MAX_URL}
          readOnly={!canSend}
          onFocus={(e) => {
            setUrlFocused(true);
            if (canSend) e.currentTarget.select();
          }}
          onBlur={() => setUrlFocused(false)}
          onChange={(e) => {
            setUrl(e.target.value);
            setUrlError(null);
          }}
        />
      </form>
      {urlError && <p className="browser__field-error" role="alert">{urlError}</p>}

      <FrameView
        targetId={targetId}
        sessionId={sessionId}
        onPointer={onPointer}
        onScroll={onScroll}
        onFrameSize={onFrameSize}
      />

      {error && <ErrorBanner message={error} onDismiss={() => setError(null)} />}

      <div className="browser__control" aria-live="polite">
        {held ? (
          <>
            <div className="browser__state browser__state--held">
              <span className="browser__dot" aria-hidden="true" />
              <span>You’re in control. Tap to click, two fingers to scroll, pinch to zoom.</span>
            </div>

            <form className="browser__type" onSubmit={submitText}>
              <input
                className="browser__type-input"
                type="text"
                enterKeyHint="send"
                autoCapitalize="off"
                autoCorrect="off"
                autoComplete="off"
                spellCheck={false}
                aria-label="Type into the page"
                placeholder="Type into the page"
                value={text}
                maxLength={MAX_TYPE * 4}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={onTextKey}
              />
              <Button type="submit" variant="primary" disabled={!text || !canSend}>
                Type
              </Button>
            </form>

            <div className="browser__keys" role="group" aria-label="Keys">
              {keys.map((k) => (
                <button
                  key={k.key}
                  type="button"
                  className="browser__key"
                  aria-label={k.aria}
                  disabled={!canSend}
                  onClick={() => send({ action: 'key', key: k.key })}
                >
                  {k.label}
                </button>
              ))}
            </div>

            <Button variant="secondary" block loading={busy === 'release'} onClick={releaseControl}>
              Release control
            </Button>
          </>
        ) : (
          <>
            {lost ? (
              <div className="browser__state browser__state--lost" role="alert">
                <strong>Control lost</strong>
                <span>{lost} Take control again to keep going.</span>
              </div>
            ) : agentDriving ? (
              <div className="browser__state">
                <span>The agent is using the browser. Pause the session to take control.</span>
              </div>
            ) : (
              <div className="browser__state">
                <span>Watching. Take control to use this tab from your phone.</span>
              </div>
            )}

            <div className="browser__actions">
              {agentDriving && (
                <Button variant="secondary" loading={busy === 'pause'} disabled={busy !== null && busy !== 'pause'} onClick={pause}>
                  Pause session
                </Button>
              )}
              <Button
                variant="primary"
                disabled={agentDriving || (busy !== null && busy !== 'grab')}
                loading={busy === 'grab'}
                onClick={takeControl}
              >
                Take control
              </Button>
            </div>
          </>
        )}
      </div>
    </section>
  );
}

function TabsIcon() {
  return (
    <svg width={22} height={22} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <rect x="3" y="7" width="14" height="13" rx="2.5" />
      <path d="M7 4h11.5A2.5 2.5 0 0 1 21 6.5V16" />
    </svg>
  );
}
