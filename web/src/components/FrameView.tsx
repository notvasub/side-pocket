import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { FrameStream, toFramePoint, type Frame } from '../lib/frames.js';
import { Button, Spinner } from './primitives.js';
import './FrameView.css';

/**
 * Live view of one browser tab.
 *
 * Draws each streamed JPEG to a canvas fit to the available width (capped by --frame-max-h).
 * Gestures on the frame:
 *   tap              -> onPointer with frame-pixel x/y and the drawn frame's size
 *   two-finger drag  -> onScroll (dx/dy in frame pixels; the page is captured at about 1:1)
 *   pinch            -> local zoom (CSS transform); one-finger drag pans while zoomed
 *   mouse wheel      -> onScroll; ctrl+wheel (trackpad pinch) zooms locally
 */

export type FramePointer = { x: number; y: number; frameW: number; frameH: number };
export type FrameScroll = { x: number; y: number; dx: number; dy: number; frameW: number; frameH: number };

type Phase = 'connecting' | 'live' | 'ended';

const TAP_SLOP = 8;
const PINCH_SLOP = 24;
const SCROLL_SLOP = 12;
const SCROLL_FLUSH_MS = 120;
const MAX_SCALE = 4;
const WHEEL_LINE = 16;

type Pt = { x: number; y: number };

type Gesture =
  | { kind: 'tap'; id: number; start: Pt }
  | { kind: 'pan'; id: number; last: Pt }
  | {
      kind: 'two';
      mode: 'undecided' | 'pinch' | 'scroll';
      startDist: number;
      startMid: Pt;
      startScale: number;
      content: Pt;
      sentMid: Pt;
      lastMid: Pt;
      lastSent: number;
    }
  | { kind: 'done' };

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function frameSize(f: { w: number; h: number }): { w: number; h: number } {
  return { w: Math.max(1, Math.round(f.w)), h: Math.max(1, Math.round(f.h)) };
}

export function FrameView({
  targetId,
  sessionId,
  onPointer,
  onScroll,
  onFrameSize
}: {
  targetId: string;
  sessionId: string;
  onPointer?: (p: FramePointer) => void;
  /** Two-finger drag or wheel over the frame. Additive to the fixed interface. */
  onScroll?: (s: FrameScroll) => void;
  /** Size of the frame currently drawn; fires when it changes. Additive to the fixed interface. */
  onFrameSize?: (s: { w: number; h: number }) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);

  const [phase, setPhase] = useState<Phase>('connecting');
  const [endReason, setEndReason] = useState<string | null>(null);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [zoomed, setZoomed] = useState(false);

  // Geometry of the frame on the canvas right now (not the one still decoding).
  const drawnRef = useRef<{ w: number; h: number } | null>(null);

  const onPointerRef = useRef(onPointer);
  const onScrollRef = useRef(onScroll);
  const onFrameSizeRef = useRef(onFrameSize);
  onPointerRef.current = onPointer;
  onScrollRef.current = onScroll;
  onFrameSizeRef.current = onFrameSize;

  // --- Stream ---------------------------------------------------------------

  useEffect(() => {
    let cancelled = false;
    let pending: Frame | null = null;
    let decoding = false;
    setPhase('connecting');
    setEndReason(null);

    const stream = new FrameStream({ targetId, sessionId });

    async function pump(): Promise<void> {
      if (decoding) return;
      decoding = true;
      try {
        while (pending && !cancelled) {
          const frame = pending;
          pending = null;
          let bitmap: ImageBitmap;
          try {
            bitmap = await createImageBitmap(frame.blob);
          } catch {
            continue;
          }
          if (cancelled) {
            bitmap.close();
            return;
          }
          const canvas = canvasRef.current;
          const ctx = canvas?.getContext('2d');
          if (canvas && ctx) {
            if (canvas.width !== bitmap.width) canvas.width = bitmap.width;
            if (canvas.height !== bitmap.height) canvas.height = bitmap.height;
            ctx.drawImage(bitmap, 0, 0);
            const next = frameSize(frame);
            const prev = drawnRef.current;
            drawnRef.current = next;
            if (!prev || prev.w !== next.w || prev.h !== next.h) {
              setSize(next);
              onFrameSizeRef.current?.(next);
            }
            setPhase('live');
          }
          bitmap.close();
        }
      } finally {
        decoding = false;
      }
    }

    const offFrame = stream.onFrame((f) => {
      // Drop frames that arrive while one is decoding; only the newest matters.
      pending = f;
      void pump();
    });
    const offError = stream.onError((e) => {
      if (cancelled) return;
      setEndReason(e.message || 'The stream stopped.');
    });
    const offClose = stream.onClose(() => {
      if (cancelled) return;
      setPhase('ended');
    });
    stream.start();

    return () => {
      cancelled = true;
      pending = null;
      offFrame();
      offError();
      offClose();
      stream.stop();
    };
  }, [targetId, sessionId, attempt]);

  // A new tab starts unzoomed with no geometry.
  useEffect(() => {
    drawnRef.current = null;
    setSize(null);
  }, [targetId, sessionId]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  // --- Zoom transform (applied directly; no re-render per move) --------------

  const view = useRef({ s: 1, tx: 0, ty: 0 });

  const apply = useCallback(() => {
    const stage = stageRef.current;
    const box = boxRef.current;
    if (!stage || !box) return;
    const v = view.current;
    const w = box.clientWidth;
    const h = box.clientHeight;
    v.s = clamp(v.s, 1, MAX_SCALE);
    v.tx = clamp(v.tx, w - w * v.s, 0);
    v.ty = clamp(v.ty, h - h * v.s, 0);
    stage.style.transform = v.s === 1 ? '' : `translate(${v.tx}px, ${v.ty}px) scale(${v.s})`;
    setZoomed(v.s > 1.01);
  }, []);

  const resetZoom = useCallback(() => {
    view.current = { s: 1, tx: 0, ty: 0 };
    apply();
  }, [apply]);

  useEffect(() => {
    resetZoom();
  }, [targetId, size?.w, size?.h, resetZoom]);

  // --- Geometry helpers -------------------------------------------------------

  const framePoint = useCallback((clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    const drawn = drawnRef.current;
    if (!canvas || !drawn) return null;
    // getBoundingClientRect includes the zoom transform, so this maps through it.
    const p = toFramePoint(clientX, clientY, canvas.getBoundingClientRect(), drawn);
    return p ? { ...p, frameW: drawn.w, frameH: drawn.h } : null;
  }, []);

  /** Report a scroll of (dxCss, dyCss) screen pixels of finger travel, anchored at a client point. */
  const emitScroll = useCallback(
    (anchor: Pt, dxCss: number, dyCss: number, invert: boolean) => {
      const cb = onScrollRef.current;
      const canvas = canvasRef.current;
      const drawn = drawnRef.current;
      if (!cb || !canvas || !drawn) return;
      const rect = canvas.getBoundingClientRect();
      if (!(rect.width > 0)) return;
      const k = drawn.w / rect.width;
      const sign = invert ? -1 : 1;
      const dx = Math.round(sign * dxCss * k);
      const dy = Math.round(sign * dyCss * k);
      if (dx === 0 && dy === 0) return;
      const at =
        toFramePoint(anchor.x, anchor.y, rect, drawn) ??
        { x: Math.round(drawn.w / 2), y: Math.round(drawn.h / 2) };
      cb({ x: at.x, y: at.y, dx, dy, frameW: drawn.w, frameH: drawn.h });
    },
    []
  );

  // --- Pointer gestures ------------------------------------------------------

  const pointers = useRef(new Map<number, Pt>());
  const gesture = useRef<Gesture | null>(null);

  function local(p: Pt): Pt {
    const r = boxRef.current?.getBoundingClientRect();
    return r ? { x: p.x - r.left, y: p.y - r.top } : p;
  }

  function twoPoints(): [Pt, Pt] | null {
    const pts = [...pointers.current.values()];
    return pts.length >= 2 ? [pts[0]!, pts[1]!] : null;
  }

  function flushScroll(g: Extract<Gesture, { kind: 'two' }>) {
    const dx = g.lastMid.x - g.sentMid.x;
    const dy = g.lastMid.y - g.sentMid.y;
    if (dx === 0 && dy === 0) return;
    emitScroll(g.startMid, dx, dy, true);
    g.sentMid = g.lastMid;
    g.lastSent = performance.now();
  }

  function onPointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // capture is best effort
    }
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const count = pointers.current.size;
    if (count === 1) {
      gesture.current = { kind: 'tap', id: e.pointerId, start: { x: e.clientX, y: e.clientY } };
    } else if (count === 2) {
      const pair = twoPoints()!;
      const mid = { x: (pair[0].x + pair[1].x) / 2, y: (pair[0].y + pair[1].y) / 2 };
      const v = view.current;
      const m = local(mid);
      gesture.current = {
        kind: 'two',
        mode: 'undecided',
        startDist: Math.max(1, Math.hypot(pair[0].x - pair[1].x, pair[0].y - pair[1].y)),
        startMid: mid,
        startScale: v.s,
        content: { x: (m.x - v.tx) / v.s, y: (m.y - v.ty) / v.s },
        sentMid: mid,
        lastMid: mid,
        lastSent: performance.now()
      };
    } else {
      gesture.current = { kind: 'done' };
    }
  }

  function onPointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    if (!pointers.current.has(e.pointerId)) return;
    const prevPt = pointers.current.get(e.pointerId)!;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = gesture.current;
    if (!g) return;

    if (g.kind === 'tap' && g.id === e.pointerId) {
      if (Math.hypot(e.clientX - g.start.x, e.clientY - g.start.y) > TAP_SLOP) {
        gesture.current = view.current.s > 1.01 ? { kind: 'pan', id: e.pointerId, last: prevPt } : { kind: 'done' };
      } else {
        return;
      }
    }

    const cur = gesture.current;
    if (cur?.kind === 'pan' && cur.id === e.pointerId) {
      view.current.tx += e.clientX - cur.last.x;
      view.current.ty += e.clientY - cur.last.y;
      cur.last = { x: e.clientX, y: e.clientY };
      apply();
      return;
    }

    if (cur?.kind === 'two') {
      const pair = twoPoints();
      if (!pair) return;
      const dist = Math.hypot(pair[0].x - pair[1].x, pair[0].y - pair[1].y);
      const mid = { x: (pair[0].x + pair[1].x) / 2, y: (pair[0].y + pair[1].y) / 2 };
      cur.lastMid = mid;
      if (cur.mode === 'undecided') {
        if (Math.abs(dist - cur.startDist) > PINCH_SLOP) cur.mode = 'pinch';
        else if (Math.hypot(mid.x - cur.startMid.x, mid.y - cur.startMid.y) > SCROLL_SLOP) {
          cur.mode = 'scroll';
          cur.sentMid = cur.startMid;
        } else return;
      }
      if (cur.mode === 'pinch') {
        const s = clamp((cur.startScale * dist) / cur.startDist, 1, MAX_SCALE);
        const m = local(mid);
        view.current = { s, tx: m.x - cur.content.x * s, ty: m.y - cur.content.y * s };
        apply();
      } else if (performance.now() - cur.lastSent >= SCROLL_FLUSH_MS) {
        flushScroll(cur);
      }
    }
  }

  function endPointer(e: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) {
    if (!pointers.current.has(e.pointerId)) return;
    const g = gesture.current;
    if (!cancelled && g?.kind === 'tap' && g.id === e.pointerId) {
      const p = framePoint(e.clientX, e.clientY);
      if (p) onPointerRef.current?.(p);
    }
    if (g?.kind === 'two') {
      if (!cancelled && g.mode === 'scroll') flushScroll(g);
    }
    pointers.current.delete(e.pointerId);
    // Once any finger lifts, the gesture is over until every finger is up.
    gesture.current = pointers.current.size === 0 ? null : { kind: 'done' };
  }

  // --- Wheel (desktop / trackpad); needs a non-passive listener -------------

  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    let acc = { dx: 0, dy: 0, at: { x: 0, y: 0 } };
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      timer = null;
      const { dx, dy, at } = acc;
      acc = { dx: 0, dy: 0, at };
      emitScroll(at, dx, dy, false);
    };
    const onWheel = (ev: WheelEvent) => {
      ev.preventDefault();
      if (ev.ctrlKey) {
        const v = view.current;
        const m = local({ x: ev.clientX, y: ev.clientY });
        const content = { x: (m.x - v.tx) / v.s, y: (m.y - v.ty) / v.s };
        const s = clamp(v.s * Math.exp(-ev.deltaY / 100), 1, MAX_SCALE);
        view.current = { s, tx: m.x - content.x * s, ty: m.y - content.y * s };
        apply();
        return;
      }
      if (!onScrollRef.current) return;
      const unit = ev.deltaMode === 1 ? WHEEL_LINE : ev.deltaMode === 2 ? box.clientHeight : 1;
      // Wheel deltas are already in page direction; convert from screen px to frame px in emitScroll.
      acc.dx += ev.deltaX * unit;
      acc.dy += ev.deltaY * unit;
      acc.at = { x: ev.clientX, y: ev.clientY };
      if (timer === null) timer = setTimeout(flush, SCROLL_FLUSH_MS);
    };
    box.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      box.removeEventListener('wheel', onWheel);
      if (timer !== null) clearTimeout(timer);
    };
    // local() only reads refs, so it is not a dependency.
  }, [apply, emitScroll]);

  // --- Render ------------------------------------------------------------------

  const aspect = size ? size.w / size.h : 16 / 10;
  const boxStyle = {
    aspectRatio: size ? `${size.w} / ${size.h}` : '16 / 10',
    width: `min(100%, calc(var(--frame-max-h, 62dvh) * ${aspect.toFixed(5)}))`
  };
  const hasFrame = size !== null;

  return (
    <div className="frameview">
      <div
        ref={boxRef}
        className={`frameview__box${phase === 'ended' ? ' frameview__box--ended' : ''}`}
        style={boxStyle}
        role="img"
        aria-label="Live view of the tab"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={(e) => endPointer(e, false)}
        onPointerCancel={(e) => endPointer(e, true)}
        onLostPointerCapture={(e) => endPointer(e, true)}
        onContextMenu={(e) => e.preventDefault()}
      >
        <div ref={stageRef} className="frameview__stage">
          <canvas ref={canvasRef} className={`frameview__canvas${hasFrame ? '' : ' frameview__canvas--empty'}`} />
        </div>

        {phase === 'connecting' && !hasFrame && (
          <div className="frameview__overlay">
            <Spinner size="md" label="Connecting" />
            <span aria-hidden="true">Connecting</span>
          </div>
        )}

        {phase === 'ended' && (
          <div className="frameview__overlay frameview__overlay--ended" onPointerDown={(e) => e.stopPropagation()}>
            <strong className="frameview__overlay-title">Stream ended</strong>
            {endReason && <span className="frameview__overlay-text">{endReason}</span>}
            <Button variant="primary" onClick={retry}>
              Retry
            </Button>
          </div>
        )}
      </div>

      {zoomed && (
        <button type="button" className="frameview__reset" onClick={resetZoom}>
          Reset zoom
        </button>
      )}
    </div>
  );
}
