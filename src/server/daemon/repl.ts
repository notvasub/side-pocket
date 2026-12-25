import type { DaemonClient } from './client.js';
import { DaemonError } from './client.js';

export interface ReplContentItem {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}

export interface ReplRunResult {
  content: ReplContentItem[];
  error?: string;
  elapsedMs?: number;
}

export class ReplError extends Error {
  readonly code: 'repl_failed' | 'no_image' | 'closed';

  constructor(code: ReplError['code'], message: string) {
    super(message);
    this.name = 'ReplError';
    this.code = code;
  }
}

export interface ReplHostOptions {
  client: Pick<DaemonClient, 'mutation'>;
  accountId: number;
  idleMs?: number;
  screenshotQuality?: number;
  runTimeoutMs?: number;
  /**
   * display() screenshots are written into the REPL session folder, which the daemon deletes only
   * when the REPL session closes. Recycle the REPL after this many runs to bound disk use.
   */
  maxRunsPerRepl?: number;
}

export interface ReplRunOptions {
  profileId?: string;
  /**
   * Awaited inside the per-key queue, immediately before the first `cli.replRun` of this task (after
   * any lazy replStart). If it throws/rejects, nothing is run and run() rejects with that same error.
   */
  beforeRun?: () => Promise<void> | void;
}

const DEFAULT_IDLE_MS = 300_000;
const DEFAULT_MAX_RUNS_PER_REPL = 600;
const DEFAULT_QUALITY = 60;
const DEFAULT_RUN_TIMEOUT_MS = 130_000;
const MAX_TARGET_ID_LENGTH = 256;
const DEFAULT_KEY = 'default';

interface KeyState {
  id: string | undefined;
  starting: Promise<string> | undefined;
  /** Completed runs against the current `id`. */
  runs: number;
  chain: Promise<unknown>;
  pending: number;
  timer: ReturnType<typeof setTimeout> | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNotFound(err: unknown): boolean {
  if (!(err instanceof DaemonError) && !(err instanceof Error)) return false;
  return err.message.includes('REPL session not found');
}

function normalizeResult(raw: unknown): ReplRunResult {
  const content: ReplContentItem[] = [];
  const result: ReplRunResult = { content };
  if (!isRecord(raw)) return result;
  if (Array.isArray(raw.content)) {
    for (const item of raw.content) {
      if (!isRecord(item)) continue;
      const out: ReplContentItem = { type: typeof item.type === 'string' ? item.type : '' };
      if (typeof item.text === 'string') out.text = item.text;
      if (typeof item.data === 'string') out.data = item.data;
      if (typeof item.mimeType === 'string') out.mimeType = item.mimeType;
      content.push(out);
    }
  }
  if (typeof raw.error === 'string') result.error = raw.error;
  if (typeof raw.elapsedMs === 'number') result.elapsedMs = raw.elapsedMs;
  return result;
}

export class ReplHost {
  private readonly client: Pick<DaemonClient, 'mutation'>;
  private readonly accountId: number;
  private readonly idleMs: number;
  private readonly quality: number;
  private readonly runTimeoutMs: number;
  private readonly maxRunsPerRepl: number;
  private readonly states = new Map<string, KeyState>();
  /** REPL ids whose close failed; retried on the next close and on dispose so their files get deleted. */
  private readonly orphans = new Set<string>();
  private closed = false;

  constructor(opts: ReplHostOptions) {
    this.client = opts.client;
    this.accountId = opts.accountId;
    this.idleMs = opts.idleMs ?? DEFAULT_IDLE_MS;
    const q = opts.screenshotQuality ?? DEFAULT_QUALITY;
    this.quality = Number.isFinite(q) ? Math.min(100, Math.max(1, Math.round(q))) : DEFAULT_QUALITY;
    this.runTimeoutMs = opts.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
    const maxRuns = opts.maxRunsPerRepl ?? DEFAULT_MAX_RUNS_PER_REPL;
    this.maxRunsPerRepl =
      Number.isFinite(maxRuns) && maxRuns >= 1 ? Math.floor(maxRuns) : DEFAULT_MAX_RUNS_PER_REPL;
  }

  get activeCount(): number {
    let n = 0;
    for (const state of this.states.values()) if (state.id !== undefined) n++;
    return n;
  }

  run(code: string, opts?: ReplRunOptions): Promise<ReplRunResult> {
    if (this.closed) return Promise.reject(new ReplError('closed', 'REPL host closed'));
    const profileId = opts?.profileId;
    const beforeRun = opts?.beforeRun;
    const key = profileId ?? DEFAULT_KEY;
    const state = this.stateFor(key);
    this.clearTimer(state);
    state.pending++;
    const task = state.chain.then(() => this.execute(state, code, profileId, beforeRun));
    state.chain = task.then(
      () => undefined,
      () => undefined
    );
    return task.finally(() => {
      state.pending--;
      if (state.pending === 0) this.armTimer(state);
    });
  }

  async screenshot(targetId: string, opts?: { profileId?: string }): Promise<string> {
    if (this.closed) throw new ReplError('closed', 'REPL host closed');
    if (typeof targetId !== 'string' || targetId.length === 0 || targetId.length > MAX_TARGET_ID_LENGTH) {
      throw new ReplError('repl_failed', 'Invalid target');
    }
    const code =
      '{ const __pg = await attachBrowserTab(' +
      JSON.stringify(targetId) +
      '); display(await __pg.screenshot({ type: "jpeg", quality: ' +
      this.quality +
      ' })); }';
    const result = await this.run(code, opts);
    if (result.error !== undefined) throw new ReplError('repl_failed', 'Screenshot failed');
    for (let i = result.content.length - 1; i >= 0; i--) {
      const item = result.content[i]!;
      if (item.type === 'image' && typeof item.data === 'string' && item.data.length > 0) {
        return 'data:' + (item.mimeType ?? 'image/jpeg') + ';base64,' + item.data;
      }
    }
    throw new ReplError('no_image', 'Screenshot returned no image');
  }

  async dispose(): Promise<void> {
    this.closed = true;
    const closes: Promise<void>[] = [];
    for (const state of this.states.values()) {
      this.clearTimer(state);
      const id = state.id;
      state.id = undefined;
      if (id !== undefined) closes.push(this.closeRepl(id));
    }
    await Promise.all(closes);
    for (const orphan of [...this.orphans]) await this.closeRepl(orphan);
  }

  private stateFor(key: string): KeyState {
    let state = this.states.get(key);
    if (!state) {
      state = { id: undefined, starting: undefined, runs: 0, chain: Promise.resolve(), pending: 0, timer: undefined };
      this.states.set(key, state);
    }
    return state;
  }

  private clearTimer(state: KeyState): void {
    if (state.timer !== undefined) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
  }

  private armTimer(state: KeyState): void {
    this.clearTimer(state);
    if (this.closed || state.id === undefined) return;
    const timer = setTimeout(() => {
      state.timer = undefined;
      if (state.pending > 0 || this.closed) return;
      const id = state.id;
      state.id = undefined;
      if (id !== undefined) void this.closeRepl(id);
    }, this.idleMs);
    timer.unref();
    state.timer = timer;
  }

  private async closeRepl(id: string): Promise<void> {
    const ids = [id, ...[...this.orphans].filter((o) => o !== id)];
    for (const target of ids) {
      try {
        await this.client.mutation('cli.replClose', { accountId: this.accountId, id: target });
        this.orphans.delete(target);
      } catch (err) {
        // 'REPL session not found' means the daemon already dropped it (and its files): nothing to retry.
        if (isNotFound(err)) this.orphans.delete(target);
        else this.orphans.add(target);
      }
    }
  }

  private ensureId(state: KeyState, profileId: string | undefined): Promise<string> {
    if (state.id !== undefined) return Promise.resolve(state.id);
    if (state.starting) return state.starting;
    const starting = (async () => {
      let started: unknown;
      try {
        started = await this.client.mutation('cli.replStart', {
          accountId: this.accountId,
          client: 'cli',
          ...(profileId ? { profileId, browserMode: 'default' } : {})
        });
      } catch {
        throw new ReplError('repl_failed', 'Browser REPL failed');
      }
      const id = isRecord(started) ? started.id : undefined;
      if (typeof id !== 'string' || id.length === 0) {
        throw new ReplError('repl_failed', 'REPL did not start');
      }
      if (this.closed) {
        await this.closeRepl(id);
        throw new ReplError('closed', 'REPL host closed');
      }
      state.id = id;
      state.runs = 0;
      return id;
    })();
    state.starting = starting;
    const clear = (): void => {
      if (state.starting === starting) state.starting = undefined;
    };
    starting.then(clear, clear);
    return starting;
  }

  private async runOnce(id: string, code: string): Promise<ReplRunResult> {
    const raw = await this.client.mutation(
      'cli.replRun',
      { accountId: this.accountId, id, code },
      { timeoutMs: this.runTimeoutMs }
    );
    return normalizeResult(raw);
  }

  /**
   * Counts a finished run and, once the REPL reached its run limit, closes it so the next run starts
   * a fresh one (which also lets the daemon delete the session folder). Runs inside the queue, so no
   * run is in flight while recycling.
   */
  private async countRun(state: KeyState, id: string): Promise<void> {
    if (state.id !== id) return;
    state.runs++;
    if (state.runs < this.maxRunsPerRepl) return;
    state.id = undefined;
    state.runs = 0;
    await this.closeRepl(id);
  }

  private async execute(
    state: KeyState,
    code: string,
    profileId: string | undefined,
    beforeRun: (() => Promise<void> | void) | undefined
  ): Promise<ReplRunResult> {
    if (this.closed) throw new ReplError('closed', 'REPL host closed');
    const id = await this.ensureId(state, profileId);
    // Authorization may have gone stale while this task waited in the queue: re-check right before running.
    if (beforeRun) await beforeRun();
    try {
      const result = await this.runOnce(id, code);
      await this.countRun(state, id);
      return result;
    } catch (err) {
      if (err instanceof ReplError) throw err;
      if (!isNotFound(err)) {
        await this.countRun(state, id);
        throw new ReplError('repl_failed', 'Browser REPL failed');
      }
      if (state.id === id) state.id = undefined;
    }
    if (this.closed) throw new ReplError('closed', 'REPL host closed');
    const freshId = await this.ensureId(state, profileId);
    // Starting the fresh REPL took time: authorization must be re-checked before the retry too.
    if (beforeRun) await beforeRun();
    try {
      const result = await this.runOnce(freshId, code);
      await this.countRun(state, freshId);
      return result;
    } catch (err) {
      if (err instanceof ReplError) throw err;
      await this.countRun(state, freshId);
      throw new ReplError('repl_failed', 'Browser REPL failed');
    }
  }
}
