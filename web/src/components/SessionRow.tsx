import { useSyncExternalStore } from 'react';
import type { SessionSummary } from '../../../src/shared/index.js';
import { Link } from './Link.js';
import { StatusBadge } from './StatusBadge.js';
import './SessionRow.css';

// --- Shared clock: one interval for every row, only while rows are mounted ----

const TICK_MS = 30_000;
const clockListeners = new Set<() => void>();
let clockNow = Date.now();
let clockTimer: ReturnType<typeof setInterval> | null = null;

function subscribeClock(cb: () => void): () => void {
  clockListeners.add(cb);
  if (clockTimer === null) {
    clockNow = Date.now();
    clockTimer = setInterval(() => {
      clockNow = Date.now();
      for (const listener of [...clockListeners]) listener();
    }, TICK_MS);
  }
  return () => {
    clockListeners.delete(cb);
    if (clockListeners.size === 0 && clockTimer !== null) {
      clearInterval(clockTimer);
      clockTimer = null;
    }
  };
}

function getClock(): number {
  return clockNow;
}

function useNow(): number {
  return useSyncExternalStore(subscribeClock, getClock, getClock);
}

// --- Relative time -------------------------------------------------------------

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const longDate = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function relativeTime(ts: number, now: number): string {
  if (!ts) return '';
  const diff = Math.max(0, now - ts);
  if (diff < MINUTE) return 'now';
  if (diff < HOUR) return `${Math.floor(diff / MINUTE)}m`;
  if (diff < DAY) return `${Math.floor(diff / HOUR)}h`;
  if (diff < 7 * DAY) return `${Math.floor(diff / DAY)}d`;
  const date = new Date(ts);
  return date.getFullYear() === new Date(now).getFullYear() ? shortDate.format(date) : longDate.format(date);
}

// --- Row -------------------------------------------------------------------------

/** One session in the list. The whole row links to /s/:id. */
export function SessionRow({ session, selected = false }: { session: SessionSummary; selected?: boolean }) {
  const now = useNow();
  const { id, title, status, modelLabel, updatedAt, unread, subagentCount } = session;
  const when = relativeTime(updatedAt, now);

  return (
    <Link to={`/s/${encodeURIComponent(id)}`} aria-current={selected ? 'page' : undefined}
      className={`session-row${unread ? ' session-row--unread' : ''}`} data-run-state={status}>
      <span className="session-row__dot" aria-hidden="true" />
      {unread && <span className="visually-hidden">Unread. </span>}
      <span className="session-row__body">
        <span className="session-row__title">{title || 'Untitled'}</span>
        <span className="session-row__meta">
          <StatusBadge status={status} />
          {subagentCount > 0 && (
            <span className="session-row__subagents">{subagentCount} {subagentCount === 1 ? 'agent' : 'agents'}</span>
          )}
          {modelLabel && <span className="session-row__model">{modelLabel}</span>}
        </span>
      </span>
      {when && (
        <time className="session-row__time" dateTime={new Date(updatedAt).toISOString()} title={fullDate.format(updatedAt)}>
          {when}
        </time>
      )}
    </Link>
  );
}
