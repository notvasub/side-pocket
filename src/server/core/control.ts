import type { DaemonClient } from '../daemon/client.js';
import type { ReplHost } from '../daemon/repl.js';
import { ReplCodeError, buildActionCode, parseReplResult } from '../daemon/replCode.js';
import { AppError, BadRequestError, ConflictError, NotFoundError, TabAccessError } from '../errors.js';
import { ControlRequestSchema, type ControlRequest, type SessionStatus } from '../../shared/types.js';
import type { SessionsService } from './sessions.js';

const MAX_ANCESTOR_DEPTH = 8;

export interface GrabChange {
  sessionId: string;
  targetId: string;
  deviceId: string | null;
  previous: string | null;
  reason: string;
}

interface Grab {
  deviceId: string;
  sessionId: string;
}

export class GrabRegistry {
  private readonly grabs = new Map<string, Grab>();

  constructor(private readonly onChange: (e: GrabChange) => void) {}

  holder(targetId: string): { deviceId: string; sessionId: string } | null {
    const grab = this.grabs.get(targetId);
    return grab ? { ...grab } : null;
  }

  grab(deviceId: string, sessionId: string, targetId: string): void {
    const current = this.grabs.get(targetId);
    if (current && current.deviceId !== deviceId) {
      throw new ConflictError('grab_held', 'Another device controls this tab');
    }
    if (current && current.sessionId === sessionId) return;
    this.grabs.set(targetId, { deviceId, sessionId });
    this.emit({ sessionId, targetId, deviceId, previous: current ? current.deviceId : null, reason: 'grab' });
  }

  release(targetId: string, reason: string): void {
    const current = this.grabs.get(targetId);
    if (!current) return;
    this.grabs.delete(targetId);
    this.emit({
      sessionId: current.sessionId,
      targetId,
      deviceId: null,
      previous: current.deviceId,
      reason
    });
  }

  releaseDevice(deviceId: string, reason: string): void {
    for (const [targetId, grab] of [...this.grabs]) {
      if (grab.deviceId === deviceId) this.release(targetId, reason);
    }
  }

  releaseSession(sessionId: string, reason: string): void {
    for (const [targetId, grab] of [...this.grabs]) {
      if (grab.sessionId === sessionId) this.release(targetId, reason);
    }
  }

  held(): Array<{ targetId: string; sessionId: string; deviceId: string }> {
    return [...this.grabs].map(([targetId, grab]) => ({ targetId, sessionId: grab.sessionId, deviceId: grab.deviceId }));
  }

  private emit(change: GrabChange): void {
    try {
      this.onChange(change);
    } catch {
      // A failing listener must never corrupt grab state.
    }
  }
}

export interface ControlServiceOptions {
  client: DaemonClient;
  repl: Pick<ReplHost, 'run'>;
  sessions: Pick<SessionsService, 'requireTabAccess' | 'summary'>;
  accountId: number;
  onGrabChange: (e: GrabChange) => void;
}

export class ControlService {
  readonly grabs: GrabRegistry;
  private readonly repl: Pick<ReplHost, 'run'>;
  private readonly sessions: Pick<SessionsService, 'requireTabAccess' | 'summary'>;
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(opts: ControlServiceOptions) {
    this.repl = opts.repl;
    this.sessions = opts.sessions;
    this.grabs = new GrabRegistry(opts.onGrabChange);
  }

  async grab(deviceId: string, sessionId: string, targetId: string): Promise<void> {
    const access = await this.sessions.requireTabAccess(sessionId, targetId);
    const holder = this.grabs.holder(targetId);
    if (holder && holder.deviceId !== deviceId) {
      throw new ConflictError('grab_held', 'Another device controls this tab');
    }
    if (holder && holder.sessionId === sessionId) return;
    if (await this.agentIsDriving(sessionId, access.sessionId)) {
      throw new ConflictError('agent_driving', 'Pause the session first');
    }
    // Re-check after the awaits: another device may have grabbed meanwhile.
    this.grabs.grab(deviceId, sessionId, targetId);
  }

  async release(deviceId: string, sessionId: string, targetId: string): Promise<void> {
    const holder = this.grabs.holder(targetId);
    if (!holder || holder.deviceId !== deviceId || holder.sessionId !== sessionId) return;
    this.grabs.release(targetId, 'released');
  }

  async act(deviceId: string, req: ControlRequest): Promise<{ ok: true }> {
    const parsed = ControlRequestSchema.safeParse(req);
    if (!parsed.success) {
      throw new BadRequestError('Invalid control request');
    }
    const request = parsed.data;
    const { sessionId, targetId, frameW, frameH } = request;

    this.requireHolder(deviceId, sessionId, targetId);

    const { sessionId: _s, targetId: _t, frameW: _w, frameH: _h, ...action } = request;
    let code: string;
    try {
      code = buildActionCode({ targetId, frameW, frameH, action: action as ControlRequest });
    } catch (err) {
      if (err instanceof ReplCodeError) throw new BadRequestError(err.message, err.code);
      throw err;
    }

    return this.serialize(targetId, async () => {
      // Re-validate after waiting in the queue: the grab may be gone by now.
      this.requireHolder(deviceId, sessionId, targetId);

      // The REPL host has its own queue (e.g. an in-flight screenshot): authorization is re-checked
      // there, right before the code runs. Errors from this callback must reach the caller unchanged.
      let guardError: unknown;
      let guardFailed = false;
      const beforeRun = async (): Promise<void> => {
        try {
          this.requireHolder(deviceId, sessionId, targetId);
          let access;
          try {
            access = await this.sessions.requireTabAccess(sessionId, targetId);
          } catch (err) {
            if (err instanceof TabAccessError) this.grabs.release(targetId, 'binding_lost');
            throw err;
          }
          if (await this.agentIsDriving(sessionId, access.sessionId)) {
            this.grabs.release(targetId, 'agent_resumed');
            throw new ConflictError('agent_driving', 'Pause the session first');
          }
          this.requireHolder(deviceId, sessionId, targetId);
        } catch (err) {
          guardFailed = true;
          guardError = err;
          throw err;
        }
      };

      let result;
      try {
        result = await this.repl.run(code, { beforeRun });
      } catch (err) {
        if (guardFailed && err === guardError) throw err;
        throw new AppError(502, 'repl_error', 'Browser action failed');
      }
      const outcome = parseReplResult(result);
      if (outcome.ok) return { ok: true as const };
      if (outcome.code === 'stale_frame') {
        throw new ConflictError('stale_frame', 'The tab changed; wait for a new frame');
      }
      throw new AppError(502, 'repl_error', 'Browser action failed');
    });
  }

  releaseDevice(deviceId: string): void {
    this.grabs.releaseDevice(deviceId, 'device_gone');
  }

  handleSessionStatus(sessionId: string, to: SessionStatus): void {
    if (to === 'running') this.grabs.releaseSession(sessionId, 'agent_resumed');
  }

  async handleTabsChanged(sessionId: string): Promise<void> {
    const mine = this.grabs.held().filter((g) => g.sessionId === sessionId);
    await Promise.all(
      mine.map(async (g) => {
        try {
          await this.sessions.requireTabAccess(g.sessionId, g.targetId);
        } catch {
          // Cannot prove the tab is still ours: fail closed.
          const now = this.grabs.holder(g.targetId);
          if (now && now.sessionId === g.sessionId && now.deviceId === g.deviceId) {
            this.grabs.release(g.targetId, 'binding_lost');
          }
        }
      })
    );
  }

  async dispose(): Promise<void> {
    for (const g of this.grabs.held()) this.grabs.release(g.targetId, 'shutdown');
  }

  private requireHolder(deviceId: string, sessionId: string, targetId: string): void {
    const holder = this.grabs.holder(targetId);
    if (!holder || holder.deviceId !== deviceId || holder.sessionId !== sessionId) {
      throw new ConflictError('no_grab', 'Take control first');
    }
  }

  /**
   * The agent is driving iff the requesting session, or the session that owns the tab, is `running`.
   * (`sessions.tabs.agentDriving` is not usable: it is also true while the bridge's own REPL is
   * attached and while a session is suspended.)
   */
  private async agentIsDriving(sessionId: string, ownerSessionId: string): Promise<boolean> {
    const seen = new Set<string>();
    for (const start of [sessionId, ownerSessionId]) {
      let id: string | null = start;
      for (let depth = 0; id !== null && depth <= MAX_ANCESTOR_DEPTH; depth++) {
        if (seen.has(id)) break;
        seen.add(id);
        let summary;
        try {
          summary = await this.sessions.summary(id);
        } catch (err) {
          // A vanished ancestor ends that chain; the start ids themselves must resolve.
          if (err instanceof NotFoundError && id !== start) break;
          throw err;
        }
        if (summary.status === 'running') return true;
        id = summary.parentId ?? null;
        // Deeper than we are willing to walk: fail closed (treat as driving) rather than allow control.
        if (id !== null && depth === MAX_ANCESTOR_DEPTH && !seen.has(id)) return true;
      }
    }
    return false;
  }

  private serialize<T>(targetId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(targetId) ?? Promise.resolve();
    const run = prev.then(task, task);
    const tail = run.catch(() => undefined);
    this.chains.set(targetId, tail);
    void tail.then(() => {
      if (this.chains.get(targetId) === tail) this.chains.delete(targetId);
    });
    return run;
  }
}
