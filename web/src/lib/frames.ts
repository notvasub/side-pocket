/** Phone-side client for /api/frames (meta + binary JPEG pairing) and tap-to-frame mapping. */

export interface Frame {
  blob: Blob;
  w: number;
  h: number;
  at: number;
}

export function frameUrl(
  loc: { protocol: string; host: string },
  targetId: string,
  sessionId: string
): string {
  const proto = loc.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${loc.host}/api/frames/${encodeURIComponent(targetId)}?sessionId=${encodeURIComponent(sessionId)}`;
}

export interface FrameStreamOptions {
  targetId: string;
  sessionId: string;
  url?: string;
  WebSocketImpl?: typeof WebSocket;
}

interface PendingMeta {
  w: number;
  h: number;
  at: number;
}

type FrameCb = (f: Frame) => void;
type ErrorCb = (e: { code: string; message: string }) => void;
type CloseCb = (info: { code: number; reason: string }) => void;

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function parseMeta(raw: unknown): PendingMeta | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const m = raw as Record<string, unknown>;
  if (m.t !== 'meta') return null;
  if (!isFiniteNumber(m.w) || !isFiniteNumber(m.h) || !isFiniteNumber(m.at)) return null;
  return { w: m.w, h: m.h, at: m.at };
}

function parseError(raw: unknown): { code: string; message: string } | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const m = raw as Record<string, unknown>;
  if (m.t !== 'error') return null;
  if (typeof m.code !== 'string' || typeof m.message !== 'string') return null;
  return { code: m.code, message: m.message };
}

export class FrameStream {
  private readonly opts: FrameStreamOptions;
  private ws: WebSocket | null = null;
  private pendingMeta: PendingMeta | null = null;
  private lastMetaValue: PendingMeta | null = null;

  private readonly frameCbs = new Set<FrameCb>();
  private readonly errorCbs = new Set<ErrorCb>();
  private readonly closeCbs = new Set<CloseCb>();

  constructor(opts: FrameStreamOptions) {
    this.opts = opts;
  }

  start(): void {
    if (this.ws) return;
    const Impl = this.opts.WebSocketImpl ?? globalThis.WebSocket;
    const url = this.opts.url ?? frameUrl(location, this.opts.targetId, this.opts.sessionId);

    let ws: WebSocket;
    try {
      ws = new Impl(url);
    } catch {
      this.emitError({ code: 'connect_failed', message: 'Could not open frame stream' });
      return;
    }
    this.ws = ws;
    this.pendingMeta = null;
    ws.binaryType = 'blob';

    ws.onmessage = (ev: MessageEvent) => {
      if (this.ws !== ws) return;
      const data: unknown = ev.data;
      if (typeof data === 'string') {
        let parsed: unknown;
        try {
          parsed = JSON.parse(data);
        } catch {
          return;
        }
        const meta = parseMeta(parsed);
        if (meta) {
          this.pendingMeta = meta;
          return;
        }
        const err = parseError(parsed);
        if (err) {
          this.emitError(err);
          return;
        }
        return;
      }
      if (data instanceof Blob) {
        const meta = this.pendingMeta;
        if (!meta) return;
        this.pendingMeta = null;
        this.lastMetaValue = meta;
        const frame: Frame = { blob: data, w: meta.w, h: meta.h, at: meta.at };
        for (const cb of [...this.frameCbs]) {
          try {
            cb(frame);
          } catch {
            // A listener failure must not break the stream.
          }
        }
      }
    };

    ws.onerror = () => {
      // The close event follows and reports the reason.
    };

    ws.onclose = (ev: CloseEvent) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.pendingMeta = null;
      const info = { code: ev.code, reason: ev.reason };
      for (const cb of [...this.closeCbs]) {
        try {
          cb(info);
        } catch {
          // ignore listener failures
        }
      }
    };
  }

  stop(): void {
    const ws = this.ws;
    this.ws = null;
    this.pendingMeta = null;
    if (!ws) return;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    try {
      ws.close(1000, 'stop');
    } catch {
      // already closed
    }
  }

  onFrame(cb: FrameCb): () => void {
    this.frameCbs.add(cb);
    return () => {
      this.frameCbs.delete(cb);
    };
  }

  onError(cb: ErrorCb): () => void {
    this.errorCbs.add(cb);
    return () => {
      this.errorCbs.delete(cb);
    };
  }

  onClose(cb: CloseCb): () => void {
    this.closeCbs.add(cb);
    return () => {
      this.closeCbs.delete(cb);
    };
  }

  get lastMeta(): { w: number; h: number; at: number } | null {
    const m = this.lastMetaValue;
    return m ? { w: m.w, h: m.h, at: m.at } : null;
  }

  private emitError(err: { code: string; message: string }): void {
    for (const cb of [...this.errorCbs]) {
      try {
        cb(err);
      } catch {
        // ignore listener failures
      }
    }
  }
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

export function toFramePoint(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
  frame: { w: number; h: number }
): { x: number; y: number } | null {
  if (!(rect.width > 0) || !(rect.height > 0)) return null;
  if (clientX < rect.left || clientX > rect.left + rect.width) return null;
  if (clientY < rect.top || clientY > rect.top + rect.height) return null;
  const x = ((clientX - rect.left) * frame.w) / rect.width;
  const y = ((clientY - rect.top) * frame.h) / rect.height;
  return { x: clamp(round1(x), 0, frame.w), y: clamp(round1(y), 0, frame.h) };
}
