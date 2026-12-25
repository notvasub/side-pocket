import { Spinner } from './primitives.js';
import './ToolCallView.css';

export type ToolStatus = 'running' | 'done' | 'error' | 'unknown';

const STATUS_LABEL: Record<ToolStatus, string> = {
  running: 'Running',
  done: 'Done',
  error: 'Failed',
  unknown: ''
};

export type ToolCallViewProps = {
  name: string;
  status: ToolStatus;
  /** Short preview of the call's input. */
  args?: string;
  /** Short preview of the call's output. */
  result?: string;
};

function WrenchIcon() {
  return (
    <svg
      width={16}
      height={16}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
    </svg>
  );
}

/** One tool call, collapsed by default: name + status, expands to input and output previews. */
export function ToolCallView({ name, status, args, result }: ToolCallViewProps) {
  const hasArgs = Boolean(args && args.trim());
  const hasResult = Boolean(result && result.trim());
  const label = STATUS_LABEL[status];

  return (
    <details className={`tool tool--${status}`}>
      <summary className="tool__summary">
        <span className="tool__icon">
          <WrenchIcon />
        </span>
        <span className="tool__name">{name || 'Tool'}</span>
        {status === 'running' ? (
          <span className="tool__status">
            <Spinner size="sm" label="Running" />
          </span>
        ) : (
          label && <span className="tool__status">{label}</span>
        )}
        <span className="tool__chevron" aria-hidden="true" />
      </summary>
      <div className="tool__body">
        {hasArgs && (
          <div className="tool__section">
            <div className="tool__section-label">Input</div>
            <pre className="tool__pre">{args}</pre>
          </div>
        )}
        {hasResult && (
          <div className="tool__section">
            <div className="tool__section-label">{status === 'error' ? 'Error' : 'Output'}</div>
            <pre className="tool__pre">{result}</pre>
          </div>
        )}
        {!hasArgs && !hasResult && (
          <div className="tool__empty">{status === 'running' ? 'Waiting for output' : 'No details'}</div>
        )}
      </div>
    </details>
  );
}
