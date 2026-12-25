import type { SessionStatus } from '../../../src/shared/index.js';
import './StatusBadge.css';

const LABELS: Record<SessionStatus, string> = {
  idle: 'Idle',
  running: 'Running',
  suspended: 'Needs you',
  errored: 'Failed',
  interrupted: 'Stopped',
  aborted: 'Stopped',
  unknown: 'Unknown'
};

/** Label shown for a session status. */
export function statusLabel(status: SessionStatus): string {
  return LABELS[status] ?? LABELS.unknown;
}

/** Coloured dot + label for a session status. Colours come from the --status-* tokens. */
export function StatusBadge({ status }: { status: SessionStatus }) {
  const known = status in LABELS ? status : 'unknown';
  return (
    <span className={`status-badge status-badge--${known}`}>
      <span className="status-badge__dot" aria-hidden="true" />
      <span className="status-badge__label">{statusLabel(known)}</span>
    </span>
  );
}
