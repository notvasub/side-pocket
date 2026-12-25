import { useEffect, useRef, useState } from 'react';
import type { ModelOption, SessionDetail, SessionModelOptions } from '../../../src/shared/index.js';
import { ApiError } from '../lib/api.js';
import { api } from '../lib/app.js';
import { useQuietExit } from '../lib/quietMotion.js';
import { groupModels, ModelRows, ReasoningSlider } from './ModelControls.js';
import { Button, ErrorBanner, Sheet, Spinner } from './primitives.js';
import './SessionModelPicker.css';

type Choice = { id: string; effort: string };

function chooseEffort(model: ModelOption | undefined, preferred: string): string {
  const levels = model?.efforts ?? [];
  if (levels.includes(preferred)) return preferred;
  return levels[Math.floor((levels.length - 1) / 2)] ?? '';
}

function fetchMessage(err: unknown): string {
  return err instanceof ApiError && err.code === 'network'
    ? 'Can’t reach your Mac. Check your connection and try again.'
    : 'Couldn’t load the models from Aside.';
}

export function SessionModelPicker({ sessionId, modelLabel, sessionBusy, onClose, onSaved }: {
  sessionId: string;
  modelLabel: string | null;
  sessionBusy: boolean;
  onClose: () => void;
  onSaved: (detail: SessionDetail, models: ModelOption[]) => void;
}) {
  const [data, setData] = useState<SessionModelOptions | null>(null);
  const [choice, setChoice] = useState<Choice>({ id: '', effort: '' });
  const [attempt, setAttempt] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [needsReview, setNeedsReview] = useState(false);
  const mounted = useRef(true);
  const pending = useRef(false);
  const motion = useQuietExit();

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    let cancelled = false;
    api.getSessionModels(sessionId).then(
      options => {
        if (cancelled) return;
        setData(options);
        setChoice(prev => {
          const retained = options.models.find(m => m.id === prev.id);
          if (retained) return { id: retained.id, effort: chooseEffort(retained, prev.effort) };
          const current = options.models.find(m => m.id === options.current?.id);
          return {
            id: current?.id ?? '',
            effort: current && options.current ? options.current.effort : ''
          };
        });
      },
      err => { if (!cancelled) setLoadError(fetchMessage(err)); }
    );
    return () => { cancelled = true; };
  }, [sessionId, attempt, sessionBusy]);

  function reload() {
    setLoadError(null);
    setData(null);
    setAttempt(n => n + 1);
  }

  const current = data?.current ?? null;
  const selected = data?.models.find(m => m.id === choice.id);
  const blocked = sessionBusy
    ? 'Change models after the current run and queued messages are finished.'
    : data?.blockedReason ?? null;
  const different = current?.id !== choice.id || current?.effort !== choice.effort;
  const enabled = !!current && !!selected?.efforts.includes(choice.effort) && !blocked &&
    (different || needsReview);

  async function save() {
    if (!enabled || !current || !data || pending.current || motion.closing) return;
    setSaveError(null);
    pending.current = true;
    setSaving(true);
    try {
      const detail = await api.changeSessionModel(sessionId, {
        modelId: choice.id, effort: choice.effort, expected: current
      });
      if (detail.id !== sessionId) throw new Error('Unexpected session response');
      if (mounted.current) motion.exit(() => onSaved(detail, data.models));
    } catch (err) {
      if (!mounted.current) return;
      setNeedsReview(true);
      const message = err instanceof ApiError && err.status >= 400 && err.status < 500
        ? err.message
        : 'Couldn’t confirm the model change. Check the current model before trying again.';
      setSaveError(message);
      reload();
    } finally {
      pending.current = false;
      if (mounted.current) setSaving(false);
    }
  }

  const currentOption = data?.models.find(m => m.id === current?.id);
  const currentName = currentOption?.label ?? (current ? current.id.slice(current.id.indexOf('/') + 1) : modelLabel);

  return (
    <Sheet title="Change model" open quietClosing={motion.closing} quietRootRef={motion.rootRef} onClose={() => { if (!pending.current) motion.exit(onClose); }}
      className="session-model-sheet" footer={
        <Button variant="primary" block disabled={!enabled || motion.closing} loading={saving && !motion.closing} onClick={() => void save()}>Use model</Button>
      }>
      <div className="session-model-controls">
        <p className="session-model-controls__meta">
          {currentName ? <><strong>Current:</strong> {currentName}</> : 'Your next message stays in this session.'}
        </p>
        {saveError && <ErrorBanner message={saveError} />}
        {loadError ? <ErrorBanner message={loadError} onRetry={reload} /> : !data ? (
          <Spinner label="Loading models" />
        ) : (
          <>
            {blocked && <p className="session-model-controls__meta" role="status">{blocked}</p>}
            {data.models.length === 0 && !blocked && <p className="session-model-controls__meta">No other models are available on your Mac.</p>}
            <ReasoningSlider efforts={selected?.efforts ?? []} effort={choice.effort} disabled={saving || motion.closing || !!blocked} hideSingle
              onChange={effort => setChoice({ ...choice, effort })} />
            <ModelRows groups={groupModels(data.models, current?.id ?? null)} selected={choice.id} disabled={saving || motion.closing || !!blocked}
              onSelect={model => setChoice({ id: model.id, effort: chooseEffort(model, current?.effort ?? '') })} showProviders />
          </>
        )}
      </div>
    </Sheet>
  );
}
