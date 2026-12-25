import { useCallback, useEffect, useMemo, useState } from 'react';
import type { SessionStatus, SubagentSummary } from '../../../src/shared/index.js';
import { api } from '../lib/app.js';
import { ApiError } from '../lib/api.js';
import { navigate } from '../lib/router.js';
import type { StoreState } from '../lib/store.js';
import { useStore } from '../lib/useStore.js';
import { Button, ChevronRightIcon, EmptyState, ErrorBanner, Sheet, Spinner } from './primitives.js';
import { StatusBadge } from './StatusBadge.js';
import './Subagents.css';

function errorText(err: unknown): string {
  if (err instanceof ApiError) return err.code === 'network' ? 'Can’t reach your computer.' : err.message;
  return 'Something went wrong.';
}

function without<T>(map: Record<string, T>, key: string): Record<string, T> {
  if (!(key in map)) return map;
  const next = { ...map };
  delete next[key];
  return next;
}

const selectSessions = (s: StoreState) => s.sessions;

type Row = {
  id: string;
  title: string;
  description: string;
  modelLabel: string | null;
  status: SessionStatus;
  /** Still working (or waiting on you): show the running indicator and Stop. */
  active: boolean;
  isBackground: boolean;
};

/**
 * Merge the fetched children with the parent's tracked list and live child summaries.
 * Status: live summary first, then the tracked entry, then the fetched one.
 * isRunning/isBackground: the tracked entry is authoritative, unless a live summary says otherwise.
 */
function mergeRows(
  fetched: SubagentSummary[] | null,
  tracked: SubagentSummary[],
  sessions: StoreState['sessions']
): Row[] {
  const trackedById = new Map(tracked.map((t) => [t.id, t]));
  const fetchedById = new Map((fetched ?? []).map((f) => [f.id, f]));
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const f of fetched ?? []) {
    if (!seen.has(f.id)) {
      seen.add(f.id);
      ids.push(f.id);
    }
  }
  for (const t of tracked) {
    if (!seen.has(t.id)) {
      seen.add(t.id);
      ids.push(t.id);
    }
  }

  return ids.map((id) => {
    const t = trackedById.get(id);
    const f = fetchedById.get(id);
    const live = sessions[id];
    const base = (t ?? f)!;
    const status = live?.status ?? t?.status ?? f?.status ?? 'unknown';
    const active = live
      ? live.status === 'running' || live.status === 'suspended'
      : (t?.isRunning ?? f?.isRunning ?? false) || status === 'running';
    return {
      id,
      title: live?.title ?? '',
      description: base.description || f?.description || '',
      modelLabel: live?.modelLabel ?? t?.modelLabel ?? f?.modelLabel ?? null,
      status,
      active,
      isBackground: t?.isBackground ?? f?.isBackground ?? false
    };
  });
}

/** Inline roster and details sheet retain the existing child open and interrupt paths. */
export function Subagents({ sessionId, active }: { sessionId: string; active: boolean }) {
  const selectDetail = useCallback((s: StoreState) => s.details[sessionId], [sessionId]);
  const detail = useStore(selectDetail);
  const sessions = useStore(selectSessions);

  const [chosen, setChosen] = useState<string | null>(null);
  const [fetched, setFetched] = useState<SubagentSummary[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [stopping, setStopping] = useState<Record<string, boolean>>({});
  const [stopErrors, setStopErrors] = useState<Record<string, string>>({});

  // A different parent session: drop the old list.
  useEffect(() => {
    setFetched(null);
    setStopping({});
    setStopErrors({});
  }, [sessionId]);

  // Reload when the Agents tab opens (or on retry).
  useEffect(() => {
    if (!active) { setChosen(null); return; }
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setStopErrors({});
    api
      .getChildren(sessionId)
      .then((children) => {
        if (cancelled) return;
        setFetched(children);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setLoadError(errorText(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [active, sessionId, reloadKey]);

  const tracked = detail?.subagents;
  const rows = useMemo(() => mergeRows(fetched, tracked ?? [], sessions), [fetched, tracked, sessions]);

  const selected = rows.find(row => row.id === chosen);
  const close = () => setChosen(null);

  function openChild(id: string) {
    close();
    navigate(`/s/${encodeURIComponent(id)}`);
  }

  const stop = useCallback(async (id: string) => {
    setStopping((s) => ({ ...s, [id]: true }));
    setStopErrors((e) => without(e, id));
    try {
      await api.interrupt(id);
    } catch (err) {
      setStopErrors((e) => ({ ...e, [id]: errorText(err) }));
    } finally {
      setStopping((s) => without(s, id));
    }
  }, []);

  const retry = useCallback(() => setReloadKey((n) => n + 1), []);

  let body;
  if (rows.length === 0) {
    if (loadError) {
      body = (
        <EmptyState
          title="Couldn’t load subagents"
          message={loadError}
          action={
            <Button variant="primary" onClick={retry}>
              Try again
            </Button>
          }
        />
      );
    } else if (loading || fetched === null) {
      body = <Spinner size="lg" label="Loading subagents" className="subagents__loading" />;
    } else {
      body = <EmptyState title="No subagents" message="Subagents this session starts show up here." />;
    }
  } else {
    body = (
      <>
        {loadError && (
          <ErrorBanner message={loadError} onRetry={retry} onDismiss={() => setLoadError(null)} className="subagents__error" />
        )}
        {loading && (
          <div className="subagents__refreshing" aria-hidden="true">
            <Spinner size="sm" label="Updating" />
          </div>
        )}
        <ul className="subagents" aria-busy={loading || undefined}>
          {rows.map((row) => (
            <li className="subagent" key={row.id}>
              <button type="button" className="subagent__open" aria-haspopup="dialog" onClick={e => {
                e.currentTarget.focus({ preventScroll: true });
                setChosen(row.id);
              }}>
                <span className="subagent__body">
                  <span className="subagent__title">{rowName(row)}</span>
                  {secondary(row) && <span className="subagent__meta">{secondary(row)}</span>}
                </span>
                <StatusBadge status={row.status} />
                <ChevronRightIcon size={15} className="subagent__chevron" />
              </button>
            </li>
          ))}
        </ul>
      </>
    );
  }

  if (!active) return null;
  return (
    <div className="subagents-view" aria-label="Agents">
      {body}
      <Sheet open={!!selected} onClose={close} title={selected ? (
        <span className="agent-detail-sheet__head">
          <span>{rowName(selected)}</span><span aria-hidden="true"><StatusBadge status={selected.status} /></span>
        </span>
      ) : 'Agent'}
        className="agent-detail-sheet" footer={selected && (
          <div className="agent-detail-sheet__actions">
            {selected.active && <Button block variant="secondary" loading={stopping[selected.id] ?? false}
              onClick={() => void stop(selected.id)} aria-label={`Stop ${rowName(selected)}`}>Stop</Button>}
            <Button block variant="primary" onClick={() => openChild(selected.id)}>Open agent</Button>
          </div>
        )}>
        {selected && (
          <div className="agent-detail-sheet__body">
            <div className="agent-detail-sheet__meta">
              <span className="visually-hidden"><StatusBadge status={selected.status} /></span>
              {selected.modelLabel && <span>{selected.modelLabel}</span>}
              {selected.isBackground && <span>Background</span>}
            </div>
            {selected.description && selected.description !== rowName(selected) && <p>{selected.description}</p>}
            {stopErrors[selected.id] && <ErrorBanner message={stopErrors[selected.id]} />}
          </div>
        )}
      </Sheet>
    </div>
  );
}

function rowName(row: Row): string {
  return row.title.trim() || row.description.trim() || 'Agent';
}

function secondary(row: Row): string {
  if (row.title.trim() && row.description !== row.title) return row.description.trim() || row.modelLabel || '';
  return [row.modelLabel, row.isBackground ? 'Background' : ''].filter(Boolean).join(' · ');
}
