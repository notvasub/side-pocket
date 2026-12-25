import type { TabSummary } from '../../shared/types.js';
import { dataUrlToJpegFrame, type JpegFrame } from './jpeg.js';

export interface Frame extends JpegFrame {
  at: number;
}

export interface FrameListener {
  onFrame(frame: Frame): void;
  onError(err: { code: string; message: string }): void;
  canAccept?(): boolean;
}

export interface FramesOptions {
  /** Returns an image data URL for the target. */
  capture: (targetId: string) => Promise<string>;
  toJpeg?: (dataUrl: string) => Promise<JpegFrame>;
  intervalMs?: number;
  maxBackoffMs?: number;
  maxErrors?: number;
  now?: () => number;
}

const CACHE_MAX_AGE_MS = 2000;

interface Producer {
  targetId: string;
  listeners: Set<FrameListener>;
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: boolean;
  errors: number;
  delay: number;
  last: Frame | null;
  stopped: boolean;
}

export class Frames {
  private readonly capture: (targetId: string) => Promise<string>;
  private readonly toJpeg: (dataUrl: string) => Promise<JpegFrame>;
  private readonly intervalMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxErrors: number;
  private readonly now: () => number;
  private readonly producers = new Map<string, Producer>();

  constructor(opts: FramesOptions) {
    this.capture = opts.capture;
    this.toJpeg = opts.toJpeg ?? ((url) => dataUrlToJpegFrame(url));
    this.intervalMs = opts.intervalMs ?? 500;
    this.maxBackoffMs = opts.maxBackoffMs ?? 2000;
    this.maxErrors = opts.maxErrors ?? 3;
    this.now = opts.now ?? Date.now;
  }

  subscribe(access: TabSummary, listener: FrameListener): () => void {
    const targetId = access.targetId;
    let producer = this.producers.get(targetId);
    const isNew = !producer;
    if (!producer) {
      producer = {
        targetId,
        listeners: new Set(),
        timer: null,
        inFlight: false,
        errors: 0,
        delay: this.intervalMs,
        last: null,
        stopped: false
      };
      this.producers.set(targetId, producer);
    }
    const p = producer;
    p.listeners.add(listener);

    if (isNew) {
      this.schedule(p, 0);
    } else if (p.last && this.now() - p.last.at < CACHE_MAX_AGE_MS) {
      this.deliverFrame(listener, p.last);
    }

    let done = false;
    return () => {
      if (done) return;
      done = true;
      if (!p.listeners.delete(listener)) return;
      if (p.listeners.size === 0 && !p.stopped) this.stopProducer(p);
    };
  }

  stopTarget(targetId: string, code = 'binding_lost'): void {
    const p = this.producers.get(targetId);
    if (!p) return;
    const listeners = [...p.listeners];
    this.stopProducer(p);
    for (const l of listeners) {
      this.deliverError(l, { code, message: 'Tab is no longer available' });
    }
  }

  stopAll(): void {
    for (const p of [...this.producers.values()]) this.stopProducer(p);
  }

  activeTargets(): string[] {
    return [...this.producers.keys()];
  }

  private stopProducer(p: Producer): void {
    p.stopped = true;
    if (p.timer) {
      clearTimeout(p.timer);
      p.timer = null;
    }
    p.listeners.clear();
    p.last = null;
    if (this.producers.get(p.targetId) === p) this.producers.delete(p.targetId);
  }

  private schedule(p: Producer, delay: number): void {
    if (p.stopped) return;
    if (p.timer) clearTimeout(p.timer);
    p.timer = setTimeout(() => {
      p.timer = null;
      void this.tick(p);
    }, delay);
  }

  private async tick(p: Producer): Promise<void> {
    if (p.stopped) return;
    // Chain the next tick first so a slow capture is skipped, not queued.
    this.schedule(p, p.delay);
    if (p.inFlight) return;
    p.inFlight = true;
    try {
      const dataUrl = await this.capture(p.targetId);
      const jpeg = await this.toJpeg(dataUrl);
      if (p.stopped) return;
      const frame: Frame = { jpeg: jpeg.jpeg, w: jpeg.w, h: jpeg.h, at: this.now() };
      p.last = frame;
      p.errors = 0;
      if (p.delay !== this.intervalMs) {
        p.delay = this.intervalMs;
        this.schedule(p, p.delay);
      }
      for (const l of [...p.listeners]) {
        if (p.stopped) break;
        this.deliverFrame(l, frame);
      }
    } catch {
      if (p.stopped) return;
      p.errors += 1;
      if (p.errors >= this.maxErrors) {
        const listeners = [...p.listeners];
        this.stopProducer(p);
        for (const l of listeners) {
          this.deliverError(l, { code: 'capture_failed', message: 'Could not capture the tab' });
        }
        return;
      }
      p.delay = Math.min(this.intervalMs * 2 ** p.errors, this.maxBackoffMs);
      this.schedule(p, p.delay);
    } finally {
      p.inFlight = false;
    }
  }

  private deliverFrame(listener: FrameListener, frame: Frame): void {
    try {
      if (listener.canAccept?.() === false) return;
      listener.onFrame(frame);
    } catch {
      // A throwing listener must not affect others.
    }
  }

  private deliverError(listener: FrameListener, err: { code: string; message: string }): void {
    try {
      listener.onError(err);
    } catch {
      // ignore
    }
  }
}
