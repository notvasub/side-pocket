import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent
} from 'react';
import type {
  ModelOption,
  NewSessionRequest,
  OptionsResponse,
  PermissionMode
} from '../../../src/shared/index.js';
import { ApiError } from '../lib/api.js';
import { api } from '../lib/app.js';
import { useQuietExit } from '../lib/quietMotion.js';
import { navigate } from '../lib/router.js';
import { Button, ErrorBanner, Sheet, Spinner } from '../components/primitives.js';
import { groupModels, ModelRows, ReasoningSlider } from '../components/ModelControls.js';
import { ComputerStatus } from '../components/SessionChrome.js';
import type { ConnectionState } from '../lib/store.js';
import './NewSession.css';

const PERMISSION_MODES: Array<{ id: PermissionMode; label: string; hint: string }> = [
  { id: 'read-only', label: 'Read only', hint: 'Looks around. Makes no changes.' },
  { id: 'guard', label: 'Guard', hint: 'Asks before anything risky.' },
  { id: 'full-access', label: 'Full access', hint: 'Does it all without asking.' }
];

function initialModelId(options: OptionsResponse): string {
  const { models, defaults } = options;
  if (defaults.modelId && models.some((m) => m.id === defaults.modelId)) return defaults.modelId;
  return models.find((m) => m.isDefault)?.id ?? models[0]?.id ?? '';
}

/** defaults.effort when the model allows it, else the model's middle effort; '' when it has none. */
function effortFor(model: ModelOption | undefined, defaultEffort: string | null): string {
  const efforts = model?.efforts ?? [];
  if (efforts.length === 0) return '';
  if (defaultEffort && efforts.includes(defaultEffort)) return defaultEffort;
  return efforts[Math.floor((efforts.length - 1) / 2)] ?? '';
}

function initialProfileId(options: OptionsResponse): string {
  const id = options.defaults.profileId;
  return id && options.profiles.some((p) => p.id === id && p.connected) ? id : '';
}

function errorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'network') return "Can't reach your Mac. Check your connection and try again.";
    return err.message || 'Something went wrong. Try again.';
  }
  return 'Something went wrong. Try again.';
}

/** Keep the sticky composer over iOS's keyboard when the visual viewport
 * shrinks but the layout viewport doesn't. Never fight pinch zoom. */
function useComposerViewport(active: boolean) {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!active || !viewport) return;
    const root = document.documentElement;
    let frame = 0;
    function measure() {
      if (!viewport) return;
      const hidden = viewport.scale > 1.01 ? 0 : Math.max(0, root.clientHeight - viewport.height - viewport.offsetTop);
      root.style.setProperty('--keyboard-inset', hidden >= 80 ? `${Math.round(hidden)}px` : '0px');
    }
    function schedule() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    }
    measure();
    viewport.addEventListener('resize', schedule);
    viewport.addEventListener('scroll', schedule);
    window.addEventListener('resize', schedule);
    return () => {
      viewport.removeEventListener('resize', schedule);
      viewport.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      cancelAnimationFrame(frame);
      root.style.removeProperty('--keyboard-inset');
    };
  }, [active]);
}

type Draft = { model: string; effort: string; permissionMode: PermissionMode; profile: string; incognito: boolean; project: string };

function initialDraft(options: OptionsResponse): Draft {
  const model = initialModelId(options);
  return {
    model,
    effort: effortFor(options.models.find(m => m.id === model), options.defaults.effort),
    profile: initialProfileId(options),
    permissionMode: options.defaults.permissionMode,
    incognito: false,
    project: ''
  };
}

/** A session draft is local until the existing Start API succeeds. */
export function NewSession({ active, prompt, onPrompt, onDismiss, connection }: {
  active: boolean;
  prompt: string;
  onPrompt: (value: string) => void;
  onDismiss: () => void;
  connection: ConnectionState;
}) {
  const formId = useId();
  const promptId = useId();
  const [data, setData] = useState<{ options: OptionsResponse; draft: Draft } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, retry] = useState(0);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const motion = useQuietExit(active);
  const [error, setError] = useState<string | null>(null);
  useComposerViewport(active);

  useEffect(() => {
    if (!active || data) return;
    let cancelled = false;
    setLoadError(null);
    api.getOptions().then(
      options => { if (!cancelled) setData({ options, draft: initialDraft(options) }); },
      err => { if (!cancelled) setLoadError(errorMessage(err)); }
    );
    return () => { cancelled = true; };
  }, [active, attempt, data]);

  const selectedModel = data?.options.models.find(m => m.id === data.draft.model);
  const efforts = selectedModel?.efforts ?? [];
  const canSubmit = Boolean(data && prompt.trim() && !busy);
  const groups = data ? groupModels(data.options.models, initialModelId(data.options)) : [];

  function setDraft(patch: Partial<Draft>) {
    setData(prev => prev && ({ ...prev, draft: { ...prev.draft, ...patch } }));
  }

  async function submit() {
    if (!data || !canSubmit || pending.current) return;
    const { draft } = data;
    const req: NewSessionRequest = { prompt: prompt.trim(), permissionMode: draft.permissionMode };
    if (selectedModel) {
      req.modelId = selectedModel.id;
      if (selectedModel.efforts.includes(draft.effort)) req.effort = draft.effort;
    }
    if (draft.profile) req.profileId = draft.profile;
    if (draft.incognito) req.incognito = true;
    if (draft.project) req.projectId = draft.project;

    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      const { id, promptFailed } = await api.createSession(req);
      if (promptFailed) {
        // The session exists and its composer may still need the first message.
        try { sessionStorage.setItem(`ap:draft:${id}`, req.prompt); } catch { /* storage is optional */ }
      }
      motion.exit(() => {
        onPrompt('');
        navigate(`/s/${encodeURIComponent(id)}`, { replace: true });
        // The tablet's Sessions rail stays mounted; the next use needs fresh defaults.
        pending.current = false;
        setBusy(false);
        setData(null);
      });
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
      pending.current = false;
    }
  }

  function onSubmit(e: FormEvent<HTMLFormElement>) { e.preventDefault(); if (active) void submit(); }

  function onPromptKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (active) void submit();
    }
  }

  return (
    <Sheet title="New session" className="new-session-sheet" open={active} quietClosing={motion.closing} quietRootRef={motion.rootRef} onClose={() => { if (!pending.current) motion.exit(onDismiss); }}
      footer={<Button type="submit" form={formId} variant="primary" block loading={busy} disabled={!canSubmit}>Start session</Button>}>
      <form id={formId} className="new-session-form" onSubmit={onSubmit} noValidate>
        <label className="new-session-form__prompt" htmlFor={promptId}>
          What should Pocket work on?
          <textarea id={promptId} aria-label="Prompt" value={prompt} disabled={busy} rows={2}
            placeholder="Describe a task, goal, or question…" enterKeyHint="enter"
            onChange={e => { onPrompt(e.target.value); if (error) setError(null); }} onKeyDown={onPromptKeyDown}/>
        </label>

        {data ? (
          <>
            <ModelRows groups={groups} selected={data.draft.model} disabled={busy}
              onSelect={m => setDraft({ model: m.id, effort: effortFor(m, data.options.defaults.effort) })} />
            <ReasoningSlider efforts={efforts} effort={data.draft.effort} disabled={busy}
              onChange={effort => setDraft({ effort })} />
            <details className="new-session-options">
              <summary><ComputerStatus state={connection} /><span className="new-session-options__hint">Session options</span><i aria-hidden="true" /></summary>
              <fieldset disabled={busy} className="new-session-options__fields" aria-label="Session options">
                {data.options.profiles.length > 0 && (
                  <label>Browser profile
                    <select value={data.draft.profile} onChange={e => setDraft({ profile: e.target.value })}>
                      <option value="">Default</option>
                      {data.options.profiles.map(p => <option key={p.id} value={p.id} disabled={!p.connected}>
                        {p.connected ? p.label : `${p.label} (offline)`}
                      </option>)}
                    </select>
                  </label>
                )}
                {data.options.projects.length > 0 && (
                  <label>Project
                    <select value={data.draft.project} onChange={e => setDraft({ project: e.target.value })}>
                      <option value="">No project</option>
                      {data.options.projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                    </select>
                  </label>
                )}
                <label>Permissions
                  <select value={data.draft.permissionMode}
                    onChange={e => setDraft({ permissionMode: e.target.value as PermissionMode })}>
                    {PERMISSION_MODES.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}
                  </select>
                  <small>{PERMISSION_MODES.find(m => m.id === data.draft.permissionMode)?.hint}</small>
                </label>
                <label className="new-session-options__toggle">
                  <span>Incognito<small>Fresh browser. No saved logins.</small></span>
                  <input type="checkbox" role="switch" checked={data.draft.incognito}
                    onChange={e => setDraft({ incognito: e.target.checked })} />
                </label>
              </fieldset>
            </details>
          </>
        ) : loadError ? <ErrorBanner title="Couldn't load options" message={loadError} onRetry={() => retry(n => n + 1)} />
          : <Spinner size="sm" label="Loading options" />}
        {error && <ErrorBanner title="Couldn't start" message={error} onDismiss={() => setError(null)} />}
      </form>
    </Sheet>
  );
}
