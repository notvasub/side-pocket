import type { Api } from './api.js';
import type { LiveClient } from './live.js';
import type { Store } from './store.js';
import type { ServerMessage } from '../../../src/shared/index.js';

/** Sync layer: feeds live messages into the store and refetches authoritative state after gaps. */

export interface SyncDeps {
  live: LiveClient;
  store: Store;
  api: Api;
}

interface Inflight {
  promise: Promise<void>;
  rerun: boolean;
}

export function createSync(deps: SyncDeps): {
  start(): void;
  stop(): void;
  openSession(id: string): () => void;
  resync(id: string): Promise<void>;
} {
  const { live, store, api } = deps;

  const inflight = new Map<string, Inflight>();
  /** Chat messages that arrived while an authoritative refetch was in flight, per session. */
  const buffers = new Map<string, Array<Extract<ServerMessage, { t: 'chat' }>>>();
  const openSessions = new Map<string, number>();
  let viewingId: string | null = null;
  let teardown: Array<() => void> = [];
  let started = false;

  async function resyncOnce(id: string): Promise<void> {
    // Stale: the store ignores live deltas until the authoritative replace lands. Deltas that arrive
    // meanwhile are buffered here and replayed on top of the fresh snapshot, so a run that finishes
    // during the refetch is not lost and a busy stream cannot keep re-triggering refetches.
    store.markStale(id);
    store.setSyncing(id, true);
    const buffer: Array<Extract<ServerMessage, { t: 'chat' }>> = [];
    buffers.set(id, buffer);
    try {
      const epoch = store.modelEpoch(id);
      const [detail, turns] = await Promise.all([api.getSession(id), api.getTurns(id)]);
      store.setDetail(detail, epoch);
      store.setTurns(id, turns, 'replace');
      buffers.delete(id);
      for (const m of buffer) store.applyChat(m.id, m.runId, m.seq, m.ev);
    } catch {
      // Leave stale; the next reconnect (or resync.needed) refetches. Buffered deltas are dropped
      // with it because the transcript they belong to was never re-established.
      buffers.delete(id);
    } finally {
      store.setSyncing(id, false);
    }
  }

  function resync(id: string): Promise<void> {
    const current = inflight.get(id);
    if (current) {
      current.rerun = true;
      return current.promise;
    }
    const entry: Inflight = { promise: Promise.resolve(), rerun: false };
    entry.promise = (async () => {
      try {
        do {
          entry.rerun = false;
          await resyncOnce(id);
        } while (entry.rerun);
      } finally {
        inflight.delete(id);
      }
    })();
    inflight.set(id, entry);
    return entry.promise;
  }

  async function refreshList(): Promise<void> {
    try {
      store.setSessions(await api.listSessions());
    } catch {
      // Keep the cached list; the next reconnect retries.
    }
  }

  function handle(m: ServerMessage): void {
    switch (m.t) {
      case 'session.upsert':
        store.upsertSession(m.session);
        break;
      case 'session.removed':
        store.removeSession(m.id);
        break;
      case 'session.status':
        store.setStatus(m.id, m.to);
        break;
      case 'tabs.changed':
        store.bumpTabs(m.id);
        break;
      case 'grab.changed':
        store.setGrab(m.id, m.targetId, m.heldByThisDevice);
        break;
      case 'chat': {
        const buffer = buffers.get(m.id);
        if (buffer) buffer.push(m);
        else store.applyChat(m.id, m.runId, m.seq, m.ev);
        break;
      }
      case 'resync.needed':
        void resync(m.id);
        break;
      case 'hello':
      case 'error':
        break;
    }
  }

  function onReconnect(): void {
    void refreshList();
    for (const id of openSessions.keys()) void resync(id);
  }

  return {
    start(): void {
      if (started) return;
      started = true;
      teardown = [
        live.onState((s) => store.setConnection(s)),
        live.onMessage(handle),
        live.onReconnect(onReconnect),
        live.subscribe('sessions')
      ];
      void refreshList();
      live.start();
    },

    stop(): void {
      if (!started) return;
      started = false;
      for (const off of teardown) off();
      teardown = [];
      live.stop();
    },

    openSession(id: string): () => void {
      openSessions.set(id, (openSessions.get(id) ?? 0) + 1);
      const unsubscribe = live.subscribe('session', id);
      viewingId = id;
      live.setViewing(id);
      void resync(id);

      let closed = false;
      return () => {
        if (closed) return;
        closed = true;
        unsubscribe();
        const left = (openSessions.get(id) ?? 1) - 1;
        if (left <= 0) openSessions.delete(id);
        else openSessions.set(id, left);
        if (viewingId === id) {
          viewingId = null;
          live.setViewing(null);
        }
      };
    },

    resync
  };
}
