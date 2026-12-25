import {
  SessionModelSelectionSchema,
  type ModelOption,
  type SessionModelSelection
} from '../../shared/types.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Aside's modelSelectionSchema, version 2.26.1220.2046. The catalogue advertises
// model-specific subsets; unsupported/malformed entries never become switchable.
const THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

export function readSessionModel(raw: unknown): SessionModelSelection | null {
  if (!isRecord(raw) || !isRecord(raw.model)) return null;
  const { provider, modelId, thinkingLevel, speed, fastMode } = raw.model;
  if (typeof provider !== 'string' || !provider || provider.includes('/') ||
      typeof modelId !== 'string' || !modelId) return null;
  const result = SessionModelSelectionSchema.safeParse({
    id: `${provider}/${modelId}`,
    effort: thinkingLevel,
    speed: speed ?? (fastMode === true ? 'fast' : 'standard')
  });
  return result.success ? result.data : null;
}

type SwitchableModel = ModelOption & { provider: string; wireId: string; supportsFastMode: boolean };
export function readSwitchableModels(raw: unknown): SwitchableModel[] {
  if (!Array.isArray(raw)) return [];
  const options: SwitchableModel[] = [];
  const seen = new Set<string>();
  for (const row of raw) {
    if (!isRecord(row) || typeof row.provider !== 'string' || !row.provider || row.provider.includes('/') ||
        typeof row.id !== 'string' || !row.id || !Array.isArray(row.availableThinkingLevels)) continue;
    const id = `${row.provider}/${row.id}`;
    const efforts = [...new Set(row.availableThinkingLevels.filter(
      (level): level is string => typeof level === 'string' && THINKING_LEVELS.has(level)
    ))];
    if (!efforts.length || seen.has(id) || id.length > 200) continue;
    seen.add(id);
    const name = typeof row.name === 'string' && row.name ? row.name : row.id;
    options.push({
      id, efforts, label: `${name} · ${row.provider}`, isDefault: false,
      provider: row.provider, wireId: row.id, supportsFastMode: row.supportsFastMode === true
    });
  }
  return options;
}

export function modelSwitchBlock(raw: unknown): string | null {
  if (!isRecord(raw) || !readSessionModel(raw) || raw.archivedAt || raw.archived === true ||
      raw.parentId || (raw.harnessId !== 'v1' && raw.harnessId !== 'v2')) {
    return 'This session doesn’t support model changes in Pocket.';
  }
  if (!['idle', 'interrupted', 'aborted', 'errored'].includes(String(raw.status)) || raw.suspension ||
      !Array.isArray(raw.queuedMessages) || raw.queuedMessages.length ||
      !Array.isArray(raw.steeringMessages) || raw.steeringMessages.length) {
    return 'Change models after the current run and queued messages are finished.';
  }
  return null;
}

export function sameSessionModel(a: SessionModelSelection | null, b: SessionModelSelection): boolean {
  return !!a && a.id === b.id && a.effort === b.effort && a.speed === b.speed;
}
