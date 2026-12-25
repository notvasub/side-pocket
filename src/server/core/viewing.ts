type ViewingEntry = {
  deviceId: string;
  socketId: string;
  sessionId: string | null;
  at: number;
};

export class ViewingTracker {
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, ViewingEntry>();

  constructor(opts?: { ttlMs?: number; now?: () => number }) {
    this.ttlMs = opts?.ttlMs ?? 30000;
    this.now = opts?.now ?? (() => Date.now());
  }

  set(deviceId: string, socketId: string, sessionId: string | null): void {
    if (sessionId === null) {
      this.entries.delete(socketId);
      return;
    }
    this.entries.set(socketId, { deviceId, socketId, sessionId, at: this.now() });
  }

  clearSocket(socketId: string): void {
    this.entries.delete(socketId);
  }

  clearDevice(deviceId: string): void {
    for (const [socketId, entry] of this.entries) {
      if (entry.deviceId === deviceId) this.entries.delete(socketId);
    }
  }

  isViewing(deviceId: string, sessionId: string): boolean {
    const t = this.now();
    for (const entry of this.entries.values()) {
      if (entry.deviceId !== deviceId || entry.sessionId !== sessionId) continue;
      if (t - entry.at <= this.ttlMs) return true;
    }
    return false;
  }

  viewers(sessionId: string): string[] {
    const t = this.now();
    const seen = new Set<string>();
    for (const entry of this.entries.values()) {
      if (entry.sessionId !== sessionId) continue;
      if (t - entry.at > this.ttlMs) continue;
      seen.add(entry.deviceId);
    }
    return [...seen];
  }
}
