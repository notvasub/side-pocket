import { useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent, type RefObject } from 'react';
import type { QueuedMessage, SessionStatus } from '../../../src/shared/index.js';
import { ApiError } from '../lib/api.js';
import { api } from '../lib/app.js';
import type { SendCue } from '../lib/quietMotion.js';
import { Button, ErrorBanner, IconButton } from './primitives.js';
import './Composer.css';

type Mode = 'queue' | 'steer';

const MAX_LEN = 100000;

function errorText(err: unknown): string {
  if (err instanceof ApiError) return err.code === 'network' ? 'Can’t reach your computer.' : err.message;
  return 'Something went wrong.';
}

function SendIcon() {
  return (
    <svg width={20} height={20} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path strokeWidth="1.7" d="m21 3-6.8 18-3.2-8L3 9.8 21 3ZM21 3 11 13" />
    </svg>
  );
}

function StopIcon() {
  return (
    <svg width={16} height={16} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <rect x="5" y="5" width="14" height="14" rx="2.5" fill="currentColor" />
    </svg>
  );
}

/** Grow a textarea with its content; CSS max-height caps it and it scrolls beyond that. */
function useAutosize(ref: RefObject<HTMLTextAreaElement | null>, value: string) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight + 2}px`;
  }, [ref, value]);
}

function QueuedItem({
  item,
  busy,
  disabled,
  onRemove,
  onSave
}: {
  item: QueuedMessage;
  busy: 'remove' | 'save' | null;
  disabled: boolean;
  onRemove: () => void;
  onSave: (text: string) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const editRef = useRef<HTMLTextAreaElement>(null);
  useAutosize(editRef, draft ?? '');

  if (draft !== null) {
    const trimmed = draft.trim();
    return (
      <li className="queued queued--editing">
        <textarea
          ref={editRef}
          className="composer__input composer__input--edit"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          aria-label="Edit queued message"
          rows={1}
          maxLength={MAX_LEN}
          autoFocus
        />
        <div className="queued__actions">
          <Button variant="ghost" onClick={() => setDraft(null)} disabled={busy === 'save'}>
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={busy === 'save'}
            disabled={!trimmed || trimmed === item.text.trim() || disabled}
            onClick={async () => {
              if (await onSave(trimmed)) setDraft(null);
            }}
          >
            Save
          </Button>
        </div>
      </li>
    );
  }

  return (
    <li className="queued">
      <span className="queued__label">Queued</span>
      <span className="queued__text">{item.text}</span>
      <div className="queued__actions">
        <Button variant="ghost" onClick={() => setDraft(item.text)} disabled={disabled || busy !== null}>
          Edit
        </Button>
        <Button variant="ghost" className="queued__remove" loading={busy === 'remove'} disabled={disabled} onClick={onRemove}>
          Remove
        </Button>
      </div>
    </li>
  );
}

export type ComposerProps = {
  sessionId: string;
  status: SessionStatus;
  modelLabel?: string | null;
  onChangeModel?: () => void;
  /** Picker is open: the background composer must not submit. */
  modelPickerOpen?: boolean;
  queued: QueuedMessage[];
  steering: QueuedMessage[];
  /** Show the text input (hidden for subagents unless they need input). Stop shows regardless. */
  showInput: boolean;
  /** A message was sent. */
  onSent?: (cue?: SendCue) => void;
  /** Something changed on the server (queue edits); refetch the session. */
  onChanged?: () => void;
};

function takeDraft(sessionId: string): string | null {
  try {
    const key = `ap:draft:${sessionId}`;
    const value = sessionStorage.getItem(key);
    if (value !== null) sessionStorage.removeItem(key);
    return value;
  } catch {
    return null;
  }
}

/**
 * Idle: Send (prompt). Running: Queue (default) or Steer, plus Stop (interrupt).
 * Queued messages are listed above the input with Edit (queue/update) and Remove (queue/remove).
 */
export function Composer({ sessionId, status, modelLabel, onChangeModel, modelPickerOpen, queued, steering, showInput, onSent, onChanged }: ComposerProps) {
  // A new session whose first message failed hands its text over here (see NewSession).
  const [pending] = useState(() => takeDraft(sessionId));
  const [text, setText] = useState(pending ?? '');
  const [mode, setMode] = useState<Mode>('queue');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(
    pending ? 'Your first message didn’t send. Tap Send to try again.' : null
  );
  const inputRef = useRef<HTMLTextAreaElement>(null);
  useAutosize(inputRef, text);

  const running = status === 'running' || status === 'suspended';
  const trimmed = text.trim();
  const action: 'prompt' | Mode = running ? mode : 'prompt';
  const sendLabel = action === 'prompt' ? 'Send' : action === 'queue' ? 'Queue' : 'Steer';

  async function run(key: string, fn: () => Promise<void>): Promise<boolean> {
    setBusy(key);
    setError(null);
    try {
      await fn();
      return true;
    } catch (err) {
      setError(errorText(err));
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function send(e?: FormEvent) {
    e?.preventDefault();
    if (!trimmed || busy === 'send' || modelPickerOpen) return;
    const cue = action === 'prompt' ? { text: trimmed, at: Date.now() } : undefined;
    const ok = await run('send', () =>
      action === 'prompt'
        ? api.prompt(sessionId, trimmed)
        : action === 'queue'
          ? api.queue(sessionId, trimmed)
          : api.steer(sessionId, trimmed)
    );
    if (!ok) return;
    setText('');
    onSent?.(cue);
    onChanged?.();
  }

  async function stop() {
    await run('stop', () => api.interrupt(sessionId));
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    // Hardware keyboards: Cmd/Ctrl+Enter sends. Plain Enter is a newline.
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  }

  const hasQueue = queued.length > 0 || steering.length > 0;
  if (!showInput && !running && !hasQueue && !error) return null;

  return (
    <div className="composer">
      {error && <ErrorBanner message={error} onDismiss={() => setError(null)} className="composer__error" />}

      {hasQueue && (
        <ul className="composer__queue" aria-label="Waiting to send">
          {steering.map((item) => (
            <li key={`s-${item.timestamp}`} className="queued queued--steer">
              <span className="queued__label">Steering</span>
              <span className="queued__text">{item.text}</span>
            </li>
          ))}
          {queued.map((item) => (
            <QueuedItem
              key={`q-${item.timestamp}`}
              item={item}
              busy={busy === `rm:${item.timestamp}` ? 'remove' : busy === `ed:${item.timestamp}` ? 'save' : null}
              disabled={busy !== null && !busy.endsWith(`:${item.timestamp}`)}
              onRemove={async () => {
                if (await run(`rm:${item.timestamp}`, () => api.queueRemove(sessionId, item.timestamp))) onChanged?.();
              }}
              onSave={async (next) => {
                const ok = await run(`ed:${item.timestamp}`, () => api.queueUpdate(sessionId, item.timestamp, next));
                if (ok) onChanged?.();
                return ok;
              }}
            />
          ))}
        </ul>
      )}

      {showInput ? (
        <form className="composer__form" onSubmit={send}>
            <textarea
              ref={inputRef}
              className="composer__input"
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={onKeyDown}
              placeholder={running ? (mode === 'queue' ? 'Queue a message' : 'Steer this run') : 'Message'}
              aria-label="Message"
              rows={1}
              maxLength={MAX_LEN}
              autoComplete="off"
              onPointerDown={e => {
                if (e.pointerType === 'touch' || e.pointerType === 'pen') e.currentTarget.dataset.touchFocus = '';
                else e.currentTarget.removeAttribute('data-touch-focus');
              }}
              onBlur={e => e.currentTarget.removeAttribute('data-touch-focus')}
            />
          <div className="composer__row">
          {running && (
            <div className="composer__modes">
              <div className="segmented" role="group" aria-label="While it’s running">
                <button
                  type="button"
                  className="segmented__btn"
                  aria-pressed={mode === 'queue'}
                  onClick={() => setMode('queue')}
                >
                  Queue
                </button>
                <button
                  type="button"
                  className="segmented__btn"
                  aria-pressed={mode === 'steer'}
                  onClick={() => setMode('steer')}
                >
                  Steer
                </button>
              </div>
              <span className="composer__hint">
                {mode === 'queue' ? 'Sends when this run ends.' : 'Sends into the current run.'}
              </span>
            </div>
          )}
            {onChangeModel ? (
              <button type="button" className="composer__model composer__model-button" aria-label="Change model"
                title={modelLabel ?? 'Change model'} aria-haspopup="dialog" aria-expanded={modelPickerOpen}
                disabled={busy !== null} onClick={e => {
                  e.currentTarget.focus({ preventScroll: true });
                  onChangeModel();
                }}>
                <span>{modelLabel ?? 'Model'}</span>
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5"
                  strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m3 4.5 3 3 3-3" /></svg>
              </button>
            ) : modelLabel && <span className="composer__model" title={modelLabel}>{modelLabel}</span>}
            <IconButton
              type="submit"
              variant="filled"
              aria-label={sendLabel}
              className="composer__send"
              disabled={!trimmed || busy === 'send' || modelPickerOpen}
              aria-busy={busy === 'send' || undefined}
            >
              <SendIcon />
            </IconButton>
            {running && (
              <IconButton
                aria-label="Stop"
                variant="tinted"
                className="composer__stop"
                onClick={stop}
                disabled={busy === 'stop'}
              >
                <StopIcon />
              </IconButton>
            )}
          </div>
        </form>
      ) : (
        running && (
          <Button variant="secondary" block className="composer__stop-block" onClick={stop} loading={busy === 'stop'}>
            <StopIcon />
            Stop
          </Button>
        )
      )}
    </div>
  );
}
