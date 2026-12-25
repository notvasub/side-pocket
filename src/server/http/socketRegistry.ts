import type { Revocations } from '../auth/revocations.js';

export interface ClosableSocket {
  close(code?: number, reason?: string): void;
}

const REVOKED_CODE = 4401;
const REVOKED_REASON = 'revoked';
const SHUTDOWN_CODE = 1001;
const SHUTDOWN_REASON = 'shutdown';

export class SocketRegistry {
  private readonly socketsByDevice = new Map<string, Set<{ socket: ClosableSocket }>>();

  add(deviceId: string, socket: ClosableSocket): () => void {
    const entry = { socket };
    let set = this.socketsByDevice.get(deviceId);
    if (!set) {
      set = new Set();
      this.socketsByDevice.set(deviceId, set);
    }
    set.add(entry);

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = this.socketsByDevice.get(deviceId);
      if (!current) return;
      current.delete(entry);
      if (current.size === 0) this.socketsByDevice.delete(deviceId);
    };
  }

  count(deviceId: string): number {
    return this.socketsByDevice.get(deviceId)?.size ?? 0;
  }

  closeDevice(deviceId: string, code: number = REVOKED_CODE, reason: string = REVOKED_REASON): number {
    const set = this.socketsByDevice.get(deviceId);
    if (!set) return 0;
    // Remove before closing so a close handler that re-adds a socket for the
    // same device is not closed by this sweep.
    this.socketsByDevice.delete(deviceId);
    let closed = 0;
    for (const entry of set) {
      closed += 1;
      try {
        entry.socket.close(code, reason);
      } catch {
        // A socket whose close throws is still removed and counted.
      }
    }
    return closed;
  }

  closeAll(code: number = SHUTDOWN_CODE, reason: string = SHUTDOWN_REASON): number {
    const sets = [...this.socketsByDevice.values()];
    this.socketsByDevice.clear();
    let closed = 0;
    for (const set of sets) {
      for (const entry of set) {
        closed += 1;
        try {
          entry.socket.close(code, reason);
        } catch {
          // A socket whose close throws is still removed and counted.
        }
      }
    }
    return closed;
  }

  attach(revocations: Pick<Revocations, 'onRevoke'>): () => void {
    return revocations.onRevoke((deviceId) => {
      this.closeDevice(deviceId);
    });
  }
}
