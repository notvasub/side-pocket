export type ProcedureKind = 'query' | 'mutation';

const QUERY_PROCEDURES = [
  'sessions.listPreviewItems',
  'sessions.get',
  'sessions.childSessions',
  'sessions.turns.list',
  'sessions.turns.messages',
  'sessions.tabs.list',
  'sessions.tabs.resolveByTarget',
  'sessions.tabs.agentDriving',
  'models.listAvailable',
  'cli.browserProfiles',
  'cli.resolveBrowserBinding',
  'projects.list',
  'settings.get'
] as const;

const MUTATION_PROCEDURES = [
  'sessions.create',
  'sessions.update',
  'sessions.steer',
  'sessions.queue',
  'sessions.updateQueuedMessage',
  'sessions.removeQueuedMessage',
  'sessions.interrupt',
  'sessions.abort',
  'sessions.archive',
  'sessions.markRead',
  'sessions.resolveSuspension',
  'sessions.rejectSuspension',
  'capture.viewport',
  'cli.replStart',
  'cli.replRun',
  'cli.replClose'
] as const;

const table: Record<string, ProcedureKind> = Object.create(null);
for (const name of QUERY_PROCEDURES) table[name] = 'query';
for (const name of MUTATION_PROCEDURES) table[name] = 'mutation';

export const PROCEDURES: Readonly<Record<string, ProcedureKind>> = Object.freeze(table);

export function procedureKind(name: string): ProcedureKind | undefined {
  return Object.prototype.hasOwnProperty.call(PROCEDURES, name) ? PROCEDURES[name] : undefined;
}
