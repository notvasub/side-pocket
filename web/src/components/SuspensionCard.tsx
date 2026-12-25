import { useId, useState } from 'react';
import type { Suspension, SuspensionAnswer, SuspensionRequest } from '../../../src/shared/index.js';
import { ApiError } from '../lib/api.js';
import { api } from '../lib/app.js';
import { Button, ErrorBanner } from './primitives.js';
import './SuspensionCard.css';

type Busy = 'approve' | 'deny' | 'send' | 'dismiss' | null;

const MAX_TEXT = 10000;
const DISMISS_ERROR = 'Dismissed from phone';

function errorText(err: unknown): string {
  if (err instanceof ApiError) return err.code === 'network' ? 'Can’t reach your computer.' : err.message;
  return 'Something went wrong.';
}

/** The ids that address this suspension. Undefined keys are left out. */
function target(s: Suspension): Pick<SuspensionRequest, 'toolCallId' | 'suspensionId' | 'requestId'> {
  return {
    toolCallId: s.toolCallId,
    ...(s.suspensionId !== undefined ? { suspensionId: s.suspensionId } : {}),
    ...(s.requestId !== undefined ? { requestId: s.requestId } : {})
  };
}

function resolveRequest(s: Suspension, response: SuspensionAnswer): SuspensionRequest {
  return { action: 'resolve', ...target(s), response };
}

function rejectRequest(s: Suspension): SuspensionRequest {
  return { action: 'reject', ...target(s), error: DISMISS_ERROR };
}

function heading(s: Suspension): string {
  switch (s.kind) {
    case 'approval':
      return 'Needs approval';
    case 'question':
      return 'Question for you';
    case 'other':
      return 'Needs your input';
  }
}

/**
 * Answers an agent approval or question from the phone.
 * Local state resets whenever the suspension's toolCallId or suspensionId changes.
 */
export function SuspensionCard({ sessionId, suspension }: { sessionId: string; suspension: Suspension }) {
  return (
    <SuspensionCardInner
      key={`${suspension.toolCallId}\u0000${suspension.suspensionId ?? ''}`}
      sessionId={sessionId}
      suspension={suspension}
    />
  );
}

function SuspensionCardInner({ sessionId, suspension }: { sessionId: string; suspension: Suspension }) {
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const titleId = useId();

  const locked = busy !== null || done;

  async function post(key: Exclude<Busy, null>, req: SuspensionRequest) {
    if (locked) return;
    setBusy(key);
    setError(null);
    try {
      await api.suspension(sessionId, req);
      setDone(true);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  }

  const dismiss = () => void post('dismiss', rejectRequest(suspension));

  return (
    <section className="suspension-card" aria-labelledby={titleId} aria-busy={busy !== null || undefined}>
      <h2 id={titleId} className="suspension-card__title">
        {heading(suspension)}
      </h2>

      {suspension.kind === 'approval' && (
        <>
          <p className="suspension-card__lead">{suspension.title}</p>
          {suspension.detail && <pre className="suspension-card__detail">{suspension.detail}</pre>}
          {error && <ErrorBanner message={error} onDismiss={() => setError(null)} className="suspension-card__error" />}
          {done ? (
            <SentNote />
          ) : (
            <div className="suspension-card__actions">
              <Button
                variant="secondary"
                className="suspension-card__deny"
                loading={busy === 'deny'}
                disabled={locked}
                onClick={() =>
                  void post('deny', resolveRequest(suspension, { kind: 'approval', approved: false }))
                }
              >
                Deny
              </Button>
              <Button
                variant="primary"
                loading={busy === 'approve'}
                disabled={locked}
                onClick={() =>
                  void post('approve', resolveRequest(suspension, { kind: 'approval', approved: true }))
                }
              >
                Approve
              </Button>
            </div>
          )}
        </>
      )}

      {suspension.kind === 'question' && (
        <QuestionBody
          suspension={suspension}
          busy={busy}
          locked={locked}
          done={done}
          error={error}
          onClearError={() => setError(null)}
          onSend={(answer) => void post('send', resolveRequest(suspension, answer))}
          onDismiss={dismiss}
        />
      )}

      {suspension.kind === 'other' && (
        <>
          <p className="suspension-card__text">{suspension.summary}</p>
          <p className="suspension-card__hint">Open this task in Aside on your Mac to answer it.</p>
          {error && <ErrorBanner message={error} onDismiss={() => setError(null)} className="suspension-card__error" />}
          {done ? (
            <SentNote />
          ) : (
            <div className="suspension-card__actions">
              <Button
                variant="secondary"
                className="suspension-card__dismiss"
                loading={busy === 'dismiss'}
                disabled={locked}
                onClick={dismiss}
              >
                Dismiss
              </Button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

function SentNote() {
  return (
    <p className="suspension-card__sent" role="status">
      Sent. Waiting for the agent…
    </p>
  );
}

type QuestionSuspension = Extract<Suspension, { kind: 'question' }>;

function QuestionBody({
  suspension,
  busy,
  locked,
  done,
  error,
  onClearError,
  onSend,
  onDismiss
}: {
  suspension: QuestionSuspension;
  busy: Busy;
  locked: boolean;
  done: boolean;
  error: string | null;
  onClearError: () => void;
  onSend: (answer: SuspensionAnswer) => void;
  onDismiss: () => void;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const [text, setText] = useState('');
  const groupName = useId();
  const questionId = useId();

  const trimmed = text.trim();
  const canSend = !locked && (selected.length > 0 || trimmed.length > 0);
  const multi = suspension.multiSelect;

  function toggle(id: string) {
    if (locked) return;
    if (multi) {
      setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
    } else {
      setSelected([id]);
    }
  }

  function send() {
    if (!canSend) return;
    // Keep option order as given by the agent.
    const optionIds = suspension.options.map((o) => o.id).filter((id) => selected.includes(id));
    onSend({
      kind: 'question',
      ...(optionIds.length > 0 ? { optionIds } : {}),
      ...(trimmed ? { text: trimmed } : {})
    });
  }

  return (
    <>
      <p id={questionId} className="suspension-card__lead suspension-card__lead--scroll">
        {suspension.question}
      </p>

      {suspension.options.length > 0 && (
        <div
          className="suspension-card__options"
          role="group"
          aria-labelledby={questionId}
        >
          {multi && <span className="suspension-card__hint">Choose any.</span>}
          {suspension.options.map((option) => {
            const checked = selected.includes(option.id);
            return (
              <label
                key={option.id}
                className={`suspension-option${checked ? ' suspension-option--checked' : ''}`}
              >
                <input
                  type={multi ? 'checkbox' : 'radio'}
                  name={multi ? undefined : groupName}
                  value={option.id}
                  checked={checked}
                  disabled={locked}
                  onChange={() => toggle(option.id)}
                />
                <span className="suspension-option__label">{option.label}</span>
              </label>
            );
          })}
        </div>
      )}

      {suspension.allowFreeText && (
        <textarea
          className="suspension-card__input"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={suspension.options.length > 0 ? 'Or type an answer' : 'Type an answer'}
          aria-label="Your answer"
          rows={2}
          maxLength={MAX_TEXT}
          disabled={locked}
          autoComplete="off"
        />
      )}

      {error && <ErrorBanner message={error} onDismiss={onClearError} className="suspension-card__error" />}

      {done ? (
        <SentNote />
      ) : (
        <div className="suspension-card__actions">
          <Button
            variant="ghost"
            className="suspension-card__dismiss"
            loading={busy === 'dismiss'}
            disabled={locked}
            onClick={onDismiss}
          >
            Dismiss
          </Button>
          <Button variant="primary" loading={busy === 'send'} disabled={!canSend} onClick={send}>
            Send
          </Button>
        </div>
      )}
    </>
  );
}
