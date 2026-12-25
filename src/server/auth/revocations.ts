export type RevokeListener = (deviceId: string) => void;

export class Revocations {
  private listeners: RevokeListener[] = [];

  onRevoke(cb: RevokeListener): () => void {
    this.listeners.push(cb);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const index = this.listeners.indexOf(cb);
      if (index !== -1) this.listeners.splice(index, 1);
    };
  }

  revoke(deviceId: string): void {
    // Snapshot so listeners can subscribe/unsubscribe during dispatch without
    // affecting which listeners receive this event.
    const snapshot = this.listeners.slice();
    for (const listener of snapshot) {
      try {
        listener(deviceId);
      } catch {
        console.error('revocation listener failed for device', deviceId);
      }
    }
  }
}
