import { useId, type CSSProperties } from 'react';
import type { ModelOption } from '../../../src/shared/index.js';

type ModelGroup = { provider: string; models: ModelOption[] };
function providerOf(model: ModelOption): string {
  const slash = model.id.indexOf('/');
  return slash > 0 ? model.id.slice(0, slash) : 'Other';
}

/** "Claude Haiku 5.5 · claude-code" -> "Claude Haiku 5.5" (the provider is the group label). */
export function shortLabel(model: ModelOption, provider = providerOf(model)): string {
  const suffix = ` · ${provider}`;
  return model.label.endsWith(suffix) ? model.label.slice(0, -suffix.length) : model.label;
}

/** One group per provider. The default model's provider comes first, with the default at its top. */
export function groupModels(models: ModelOption[], defaultId: string | null): ModelGroup[] {
  const groups = new Map<string, ModelOption[]>();
  for (const model of models) {
    const provider = providerOf(model);
    const list = groups.get(provider);
    if (list) list.push(model);
    else groups.set(provider, [model]);
  }
  const result = [...groups].map(([provider, list]) => ({
    provider,
    models: defaultId ? [...list].sort((a, b) => Number(b.id === defaultId) - Number(a.id === defaultId)) : list
  }));
  if (defaultId) {
    result.sort(
      (a, b) =>
        Number(b.models.some((m) => m.id === defaultId)) - Number(a.models.some((m) => m.id === defaultId))
    );
  }
  return result;
}

function Tick() {
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m5 12 4 4L19 6" /></svg>;
}

function ModelMark({ provider }: { provider: string }) {
  const claude = provider === 'anthropic' || provider === 'claude-code';
  return <span className={`model-mark${claude ? ' model-mark--claude' : ''}`} aria-hidden="true">
    <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor">
      {claude ? <path d="M11 2h2v7l5-5 1.4 1.4-5 5h7v2h-7l5 5-1.4 1.4-5-5v7h-2v-7l-5 5-1.4-1.4 5-5h-7v-2h7l-5-5L6 4l5 5z" /> :
        <path d="M12 1.8c1 6.1 3.3 8.4 10.2 10.2-6.9 1.8-9.2 4.1-10.2 10.2C10.6 15.7 8.1 13.4 1.8 12 8.1 10.6 10.6 8.3 12 1.8Z" />}
    </svg>
  </span>;
}

export function ModelRows({ groups, selected, disabled, onSelect, showProviders = false }: {
  groups: ModelGroup[];
  selected: string;
  disabled: boolean;
  onSelect: (model: ModelOption) => void;
  showProviders?: boolean;
}) {
  const groupId = useId();
  if (groups.length === 0) return null;
  return (
    <div className="new-session-models" role="radiogroup" aria-label="Model">
      {groups.flatMap(group => group.models.map(m => (
        <label className="new-session-model" key={m.id} title={m.label}>
          <input type="radio" name={groupId} checked={selected === m.id} disabled={disabled}
            aria-label={showProviders ? m.label : undefined}
            onChange={() => onSelect(m)} />
          <ModelMark provider={group.provider} />
          <span className="new-session-model__label">
            {shortLabel(m, group.provider)}
            {showProviders && <span className="model-controls__provider">{group.provider}</span>}
          </span>
          <span className="new-session-model__tick"><Tick /></span>
        </label>
      )))}
    </div>
  );
}

export function ReasoningSlider({ efforts, effort, disabled, onChange, hideSingle = false }: {
  efforts: string[];
  effort: string;
  disabled: boolean;
  onChange: (value: string) => void;
  hideSingle?: boolean;
}) {
  const reasoningId = useId();
  if (!efforts.length || (hideSingle && efforts.length === 1)) return null;
  const selection = Math.max(0, efforts.indexOf(effort));
  return (
    <div className="new-session-reasoning">
      <label htmlFor={reasoningId}>Reasoning</label>
      <input id={reasoningId} type="range" min={0} max={Math.max(0, efforts.length - 1)} step={1}
        value={selection} aria-valuetext={effort} disabled={disabled || efforts.length === 1}
        style={{ '--fill': `${efforts.length === 1 ? 100 : 100 * selection / (efforts.length - 1)}%` } as CSSProperties}
        onChange={e => onChange(efforts[Number(e.target.value)] ?? effort)} />
      <div className="new-session-reasoning__scale" aria-hidden="true">
        <span className={effort === efforts[0] ? 'is-selected' : undefined}>{efforts[0]}</span>
        {efforts.length > 2 && effort !== efforts[0] && effort !== efforts.at(-1) && (
          <span className="is-selected">{effort}</span>
        )}
        {efforts.length > 1 && <span className={effort === efforts.at(-1) ? 'is-selected' : undefined}>{efforts.at(-1)}</span>}
      </div>
    </div>
  );
}
