import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { TranscriptMessage, TurnSummary } from '../../../src/shared/index.js';
import { ApiError } from '../lib/api.js';
import { api, store } from '../lib/app.js';
import type { LiveRunState, StoreState } from '../lib/store.js';
import { useStore } from '../lib/useStore.js';
import { quietEase, reducedMotion, type SendCue } from '../lib/quietMotion.js';
import { MessageList, Markdown, ThinkingView } from './MessageView.js';
import { ErrorBanner, Spinner } from './primitives.js';
import { ToolCallView } from './ToolCallView.js';
import './Transcript.css';

/** Newest turns whose messages load without a tap. */
const AUTO_LOAD = 3;
/** Safety cap when following a turn's message cursor. */
const MAX_MESSAGE_PAGES = 20;
/** Within this many px of the bottom counts as "at the bottom". */
const PIN_THRESHOLD = 80;
/** Within this many px of the top loads older turns. */
const TOP_THRESHOLD = 300;
/** A scroll this soon after touch/wheel/key input is the user's, not layout. */
const USER_SCROLL_WINDOW_MS = 1500;

function errorText(err: unknown): string {
  if (err instanceof ApiError) return err.code === 'network' ? 'Can’t reach your computer.' : err.message;
  return 'Something went wrong.';
}

/** Turns in time order (oldest first); turns with no start time go last. */
function sortTurns(turns: TurnSummary[]): TurnSummary[] {
  return turns
    .map((turn, index) => ({ turn, index }))
    .sort((a, b) => {
      const as = a.turn.startedAt;
      const bs = b.turn.startedAt;
      if (as === null && bs === null) return a.index - b.index;
      if (as === null) return 1;
      if (bs === null) return -1;
      return as - bs || a.index - b.index;
    })
    .map((x) => x.turn);
}

/** All of a turn's messages, following the page cursor. */
async function fetchTurnMessages(sessionId: string, turn: TurnSummary): Promise<TranscriptMessage[]> {
  const out: TranscriptMessage[] = [];
  const seen = new Set<string>();
  let cursor: number | null | undefined;
  for (let i = 0; i < MAX_MESSAGE_PAGES; i++) {
    const page = await api.getTurnMessages(sessionId, turn.id, turn.revision, cursor);
    for (const message of page.messages) {
      if (seen.has(message.id)) continue;
      seen.add(message.id);
      out.push(message);
    }
    if (page.nextCursor === null || page.nextCursor === cursor) break;
    cursor = page.nextCursor;
  }
  return out;
}

function distanceFromBottom(): number {
  const el = document.documentElement;
  return el.scrollHeight - (window.scrollY + el.clientHeight);
}

function scrollToBottom(): void {
  // Do not ask Safari to pan a focused input when already at the document end.
  if (distanceFromBottom() > 1) window.scrollTo(0, document.documentElement.scrollHeight);
}

// --- Time labels -------------------------------------------------------------------

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const dayTimeFmt = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit'
});

function turnTime(ts: number | null): string {
  if (ts === null) return '';
  const d = new Date(ts);
  return d.toDateString() === new Date().toDateString() ? timeFmt.format(d) : dayTimeFmt.format(d);
}

// --- Pieces --------------------------------------------------------------------------

type TurnLoad = 'loading' | 'error';

const TurnView = memo(function TurnView({
  turn,
  messages,
  load,
  liveTools,
  onShow
}: {
  turn: TurnSummary;
  messages: TranscriptMessage[] | undefined;
  load: TurnLoad | undefined;
  liveTools: LiveRunState['tools'] | undefined;
  onShow: (turn: TurnSummary) => void;
}) {
  const when = turnTime(turn.startedAt);
  return (
    <section className="turn" aria-label={when ? `Turn at ${when}` : 'Turn'}>
      {when && !messages && (
        <div className="turn__time">
          <time dateTime={new Date(turn.startedAt ?? 0).toISOString()}>{when}</time>
        </div>
      )}
      {messages ? (
        messages.length > 0 ? (
          <div className="turn__messages">
            <MessageList messages={messages} liveTools={liveTools} />
          </div>
        ) : (
          <p className="turn__empty">{turn.preview || 'No messages'}</p>
        )
      ) : (
        <button
          type="button"
          className={`turn__collapsed${load === 'error' ? ' turn__collapsed--error' : ''}`}
          onClick={() => onShow(turn)}
          disabled={load === 'loading'}
          aria-busy={load === 'loading' || undefined}
        >
          <span className="turn__preview">{turn.preview || 'Earlier turn'}</span>
          <span className="turn__action">
            {load === 'loading' ? (
              <Spinner size="sm" label="Loading turn" />
            ) : load === 'error' ? (
              'Couldn’t load. Try again'
            ) : (
              'Show'
            )}
          </span>
        </button>
      )}
    </section>
  );
});

function WorkingIndicator() {
  return (
    <div className="live__working" role="status">
      <span className="live__dots" aria-hidden="true">
        <span />
        <span />
        <span />
      </span>
      <span className="visually-hidden">Working</span>
    </div>
  );
}

function LiveRun({
  live,
  knownIds,
  shownCallIds,
  running
}: {
  live: LiveRunState | null;
  knownIds: Set<string>;
  shownCallIds: Set<string>;
  running: boolean;
}) {
  const completed = useMemo(
    () => (live ? live.completed.filter((m) => !knownIds.has(m.id)) : []),
    [live, knownIds]
  );

  // Tool calls not already shown with their message (usually the one running right now).
  const completedCallIds = useMemo(() => {
    const ids = new Set<string>();
    for (const m of completed) for (const p of m.parts) if (p.type === 'toolCall') ids.add(p.toolCallId);
    return ids;
  }, [completed]);
  const orphanTools = live
    ? Object.entries(live.tools).filter(([id]) => !shownCallIds.has(id) && !completedCallIds.has(id))
    : [];

  const parts = live?.parts.filter((p) => (p.type === 'text' || p.type === 'thinking') && p.text !== '') ?? [];
  const isRunning = (live?.running ?? false) || running;
  const toolRunning = orphanTools.some(([, t]) => t.status === 'running');
  const streamingText = parts.some((p) => p.type === 'text');

  if (!live && !running) return null;

  return (
    <section className="live" aria-live="polite" aria-busy={isRunning || undefined}>
      {completed.length > 0 && <MessageList messages={completed} liveTools={live?.tools} />}
      {orphanTools.map(([id, tool]) => (
        <ToolCallView key={id} name={tool.name} status={tool.status} args={tool.argsPreview} result={tool.textPreview} />
      ))}
      {parts.length > 0 && (
        <div className="msg msg--assistant">
          <div className="msg__body">
            {parts.map((part, i) =>
              part.type === 'thinking' ? (
                <ThinkingView key={i} text={part.text} streaming={live?.running} />
              ) : part.type === 'text' ? (
                <Markdown key={i} text={part.text} />
              ) : null
            )}
          </div>
        </div>
      )}
      {isRunning && !streamingText && !toolRunning && <WorkingIndicator />}
      {live?.error && (
        <div className="live__error" role="alert">
          <strong>Run failed.</strong> {live.error}
        </div>
      )}
    </section>
  );
}

// --- Transcript ----------------------------------------------------------------------

export type TranscriptProps = {
  sessionId: string;
  /** Session status says a run is in progress (shows a working indicator before live events arrive). */
  running: boolean;
  /** Bump to jump to the bottom and re-pin (e.g. after sending). */
  pinSignal: number;
  sendCue?: SendCue;
  /** Called when the view pins to / unpins from the bottom. */
  onPinnedChange?: (pinned: boolean) => void;
  /** The parent will restore this Files position on the current layout pass. */
  resumePosition?: { top: number } | null;
  visible?: boolean;
};

/**
 * Paged transcript for one session. Uses window scrolling (TopBar and the composer dock are sticky).
 * Loads the newest turns' messages automatically, older turns on tap, and older pages near the top.
 */
export function Transcript({ sessionId, running, pinSignal, sendCue, onPinnedChange, resumePosition, visible = true }: TranscriptProps) {
  const selectTranscript = useCallback((s: StoreState) => s.transcripts[sessionId], [sessionId]);
  const transcript = useStore(selectTranscript);
  const connected = useStore(s => s.connection === 'open');

  const rawTurns = transcript?.turns;
  const messagesByTurn = transcript?.messagesByTurn;
  const nextCursor = transcript?.nextCursor ?? null;
  const live = transcript?.live ?? null;
  const stale = transcript?.stale ?? false;

  const turns = useMemo(() => sortTurns(rawTurns ?? []), [rawTurns]);

  // --- Turn messages --------------------------------------------------------------
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [turnLoad, setTurnLoad] = useState<Record<string, TurnLoad>>({});
  const inflight = useRef(new Set<string>());

  const loadTurn = useCallback(
    (turn: TurnSummary) => {
      if (inflight.current.has(turn.id)) return;
      inflight.current.add(turn.id);
      setTurnLoad((prev) => ({ ...prev, [turn.id]: 'loading' }));
      fetchTurnMessages(sessionId, turn).then(
        (messages) => {
          inflight.current.delete(turn.id);
          const current = store.getState().transcripts[sessionId]?.turns.find((t) => t.id === turn.id);
          if (current && current.revision === turn.revision) {
            store.setTurnMessages(sessionId, turn.id, messages);
          }
          setTurnLoad((prev) => {
            const next = { ...prev };
            delete next[turn.id];
            return next;
          });
        },
        () => {
          inflight.current.delete(turn.id);
          setTurnLoad((prev) => ({ ...prev, [turn.id]: 'error' }));
        }
      );
    },
    [sessionId]
  );

  const wanted = useMemo(() => {
    const ids = new Set(turns.slice(-AUTO_LOAD).map((t) => t.id));
    for (const id of expanded) ids.add(id);
    return ids;
  }, [turns, expanded]);

  useEffect(() => {
    if (!messagesByTurn) return;
    for (const turn of turns) {
      if (!wanted.has(turn.id) || messagesByTurn[turn.id] || turnLoad[turn.id] === 'error') continue;
      loadTurn(turn);
    }
  }, [turns, wanted, messagesByTurn, turnLoad, loadTurn]);

  const showTurn = useCallback(
    (turn: TurnSummary) => {
      setExpanded((prev) => {
        if (prev.has(turn.id)) return prev;
        const next = new Set(prev);
        next.add(turn.id);
        return next;
      });
      // Clearing an error lets the effect above retry.
      setTurnLoad((prev) => {
        if (prev[turn.id] !== 'error') return prev;
        const next = { ...prev };
        delete next[turn.id];
        return next;
      });
    },
    []
  );

  // Ids already shown from loaded turns: live messages and tools skip these.
  const { knownIds, shownCallIds } = useMemo(() => {
    const known = new Set<string>();
    const calls = new Set<string>();
    for (const list of Object.values(messagesByTurn ?? {})) {
      for (const m of list) {
        known.add(m.id);
        for (const p of m.parts) if (p.type === 'toolCall') calls.add(p.toolCallId);
      }
    }
    return { knownIds: known, shownCallIds: calls };
  }, [messagesByTurn]);

  // --- Refresh turns when a live run ends -------------------------------------------
  // Merges the newest page in (keeping older pages and the live view), so the finished run
  // stays visible after the next run starts.
  const refreshAfterRun = useCallback(async () => {
    try {
      const page = await api.getTurns(sessionId);
      const latest = sortTurns(page.turns).slice(-AUTO_LOAD);
      const loaded = await Promise.all(latest.map((t) => fetchTurnMessages(sessionId, t).catch(() => null)));
      const current = store.getState().transcripts[sessionId];
      if (!current || current.stale) return;
      const cursor = current.turns.length === 0 ? page.nextCursor : current.nextCursor;
      store.setTurns(sessionId, { turns: page.turns, nextCursor: cursor }, 'prependOlder');
      latest.forEach((turn, i) => {
        const messages = loaded[i];
        if (messages) store.setTurnMessages(sessionId, turn.id, messages);
      });
    } catch {
      // The live view keeps showing the run; the next resync fixes the list.
    }
  }, [sessionId]);

  const prevRun = useRef<{ runId: string; running: boolean } | null>(null);
  const liveRunId = live?.runId ?? null;
  const liveRunning = live?.running ?? false;
  useEffect(() => {
    const prev = prevRun.current;
    prevRun.current = liveRunId === null ? null : { runId: liveRunId, running: liveRunning };
    if (!prev || !prev.running) return;
    const ended = liveRunId === prev.runId ? !liveRunning : liveRunId !== null;
    if (ended) void refreshAfterRun();
  }, [liveRunId, liveRunning, refreshAfterRun]);

  // --- Older pages ------------------------------------------------------------------
  const [older, setOlder] = useState<{ loading: boolean; error: string | null }>({ loading: false, error: null });
  const olderBusy = useRef(false);
  const stuckCursor = useRef<number | null>(null);
  const anchorFromBottom = useRef<number | null>(null);

  const loadOlder = useCallback(async () => {
    const cursor = store.getState().transcripts[sessionId]?.nextCursor ?? null;
    if (cursor === null || olderBusy.current || cursor === stuckCursor.current) return;
    olderBusy.current = true;
    setOlder({ loading: true, error: null });
    try {
      const page = await api.getTurns(sessionId, cursor);
      const before = store.getState().transcripts[sessionId];
      if (!before || before.nextCursor !== cursor || before.stale) return;
      anchorFromBottom.current = document.documentElement.scrollHeight - window.scrollY;
      store.setTurns(sessionId, page, 'prependOlder');
      const after = store.getState().transcripts[sessionId];
      if (after === before) {
        // Nothing new: don't keep asking for the same page.
        anchorFromBottom.current = null;
        stuckCursor.current = cursor;
      } else if (after?.turns === before.turns) {
        anchorFromBottom.current = null;
      }
    } catch (err) {
      setOlder({ loading: false, error: errorText(err) });
    } finally {
      olderBusy.current = false;
      setOlder((prev) => (prev.loading ? { loading: false, error: prev.error } : prev));
    }
  }, [sessionId]);

  // Older turns were prepended: keep the same content under the user's finger.
  useLayoutEffect(() => {
    const fromBottom = anchorFromBottom.current;
    if (fromBottom === null) return;
    anchorFromBottom.current = null;
    if (!visible) return;
    window.scrollTo(0, document.documentElement.scrollHeight - fromBottom);
  }, [rawTurns, visible]);

  // --- Scroll pinning ---------------------------------------------------------------
  const rootRef = useRef<HTMLDivElement>(null);
  const animatedSend = useRef<SendCue | undefined>(undefined);
  useLayoutEffect(() => {
    if (!sendCue || animatedSend.current === sendCue) return;
    if (!connected || stale || !visible || reducedMotion()) {
      animatedSend.current = sendCue;
      return;
    }
    if (Date.now() - sendCue.at > 6000) return;
    // Never animate a saved/transcript-history match, even if text and timestamps match a cue.
    const next = live?.completed.find(message => message.role === 'user' && message.at !== null &&
      message.at >= sendCue.at && message.parts.filter(part => part.type === 'text')
        .map(part => part.text).join('\n').trim() === sendCue.text);
    if (!next) return;
    const node = Array.from(rootRef.current?.querySelectorAll<HTMLElement>('[data-own-message]') ?? [])
      .find(element => element.dataset.ownMessage === next.id)?.querySelector<HTMLElement>('.msg__body');
    if (!node || typeof node.animate !== 'function') return;
    animatedSend.current = sendCue;
    node.animate(
      [{ opacity: .8, transform: 'translateY(3px)' }, { opacity: 1, transform: 'none' }],
      { duration: 150, easing: quietEase }
    );
  }, [connected, live, sendCue, stale, visible]);
  const pinned = useRef(true);
  const lastInput = useRef(0);
  const loadOlderRef = useRef(loadOlder);
  loadOlderRef.current = loadOlder;
  const onPinnedChangeRef = useRef(onPinnedChange);
  onPinnedChangeRef.current = onPinnedChange;

  const setPinned = useCallback((value: boolean) => {
    if (pinned.current === value) return;
    pinned.current = value;
    onPinnedChangeRef.current?.(value);
  }, []);

  useEffect(() => {
    if (!visible) return;
    const markInput = () => {
      lastInput.current = Date.now();
    };
    const onScroll = () => {
      const byUser = Date.now() - lastInput.current < USER_SCROLL_WINDOW_MS;
      if (distanceFromBottom() < PIN_THRESHOLD) setPinned(true);
      else if (byUser) setPinned(false);
      if (byUser && window.scrollY < TOP_THRESHOLD) void loadOlderRef.current();
    };
    const opts = { passive: true } as const;
    window.addEventListener('scroll', onScroll, opts);
    window.addEventListener('touchstart', markInput, opts);
    window.addEventListener('touchmove', markInput, opts);
    window.addEventListener('wheel', markInput, opts);
    window.addEventListener('mousedown', markInput, opts);
    window.addEventListener('keydown', markInput);
    return () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('touchstart', markInput);
      window.removeEventListener('touchmove', markInput);
      window.removeEventListener('wheel', markInput);
      window.removeEventListener('mousedown', markInput);
      window.removeEventListener('keydown', markInput);
    };
  }, [setPinned, visible]);

  // Whenever the page grows (streaming text, loaded turns, composer), follow it if pinned.
  useEffect(() => {
    if (!visible || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (pinned.current) scrollToBottom();
    });
    ro.observe(document.body);
    if (rootRef.current) ro.observe(rootRef.current);
    return () => ro.disconnect();
  }, [visible]);

  const consumedResume = useRef<typeof resumePosition>(null);
  useLayoutEffect(() => {
    if (!visible) return;
    if (resumePosition && consumedResume.current !== resumePosition) {
      // Let the parent restore the saved line first. Treat this as one shot so
      // a later stream update cannot re-interpret the old absolute position.
      consumedResume.current = resumePosition;
      const el = document.documentElement;
      setPinned(el.scrollHeight - el.clientHeight - resumePosition.top <= 1);
      return;
    }
    if (pinned.current) scrollToBottom();
  });

  const firstSignal = useRef(pinSignal);
  useEffect(() => {
    if (!visible || pinSignal === firstSignal.current) return;
    firstSignal.current = pinSignal;
    setPinned(true);
    scrollToBottom();
  }, [pinSignal, setPinned, visible]);

  // Short transcript: keep loading older pages until the screen is filled.
  const anyTurnLoading = Object.values(turnLoad).includes('loading');
  useEffect(() => {
    if (!visible || stale || nextCursor === null || older.loading || older.error || anyTurnLoading) return;
    if (document.documentElement.scrollHeight <= window.innerHeight + 40) void loadOlder();
  }, [stale, nextCursor, older.loading, older.error, anyTurnLoading, rawTurns, messagesByTurn, loadOlder, visible]);

  // --- Render -------------------------------------------------------------------------
  const isEmpty = turns.length === 0 && !live && !running;

  return (
    <div className="transcript" ref={rootRef}>
      {nextCursor !== null && (
        <div className="transcript__older">
          {older.error ? (
            <ErrorBanner
              message={older.error}
              title="Couldn’t load earlier turns"
              onRetry={() => {
                stuckCursor.current = null;
                void loadOlder();
              }}
            />
          ) : (
            <button
              type="button"
              className="transcript__older-btn"
              onClick={() => {
                stuckCursor.current = null;
                void loadOlder();
              }}
              disabled={older.loading}
            >
              {older.loading ? <Spinner size="sm" label="Loading earlier turns" /> : 'Load earlier'}
            </button>
          )}
        </div>
      )}

      {isEmpty && !stale && <p className="transcript__empty">No messages yet.</p>}

      {turns.map((turn) => (
        <TurnView
          key={turn.id}
          turn={turn}
          messages={messagesByTurn?.[turn.id]}
          load={turnLoad[turn.id]}
          liveTools={live?.tools}
          onShow={showTurn}
        />
      ))}

      <LiveRun live={live} knownIds={knownIds} shownCallIds={shownCallIds} running={running} />
    </div>
  );
}
