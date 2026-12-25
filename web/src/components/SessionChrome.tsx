import { useLayoutEffect, useRef, type MouseEvent } from 'react';
import { quietEase, reducedMotion } from '../lib/quietMotion.js';
import { Link } from './Link.js';
import type { ConnectionState } from '../lib/store.js';
import './SessionChrome.css';

const CONNECTION_NAMES: Record<ConnectionState, string> = {
  open: 'Mac', connecting: 'Connecting', closed: 'Offline', paused: 'Paused'
};

export function ComputerStatus({ state, compact = false }: { state: ConnectionState; compact?: boolean }) {
  return (
    <span className={`computer-state computer-state--${state}`} role="status"
      aria-label={state === 'open' ? 'Mac connected' : `Mac: ${CONNECTION_NAMES[state]}`}>
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65"
        strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M5 17V6.5c0-.8.7-1.5 1.5-1.5h11c.8 0 1.5.7 1.5 1.5V17m-16 1h18" />
      </svg>
      <i aria-hidden="true" />
      {!compact && <span>{CONNECTION_NAMES[state]}</span>}
    </span>
  );
}

export function PocketMark() {
  return <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M3.5 21.5V11.1c0-5.2 4.2-9.3 9.4-9.3 4.2 0 7 3 7 7 0 3.4-2.1 6-5.4 7.2-4.1 1.4-7 3.1-11 5.5Z" />
  </svg>;
}

export function StackIcon() {
  return <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="m2.5 8 9.5-5 9.5 5-9.5 5-9.5-5Zm.8 4.5 8.7 4.5 8.7-4.5M3.3 17l8.7 4.5 8.7-4.5" />
  </svg>;
}

export function OverflowIcon() {
  return <svg width="21" height="21" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <circle cx="5" cy="12" r="1.65" /><circle cx="12" cy="12" r="1.65" /><circle cx="19" cy="12" r="1.65" />
  </svg>;
}

type View = 'thread' | 'agents' | 'browser';
type Line = { left: number; width: number; rail: number };
let nextTabMotion: { id: string; to: View; from: Line; until: number } | null = null;

function bounds(rail: HTMLElement, segment: HTMLElement): Line {
  const box = rail.getBoundingClientRect();
  const rect = segment.getBoundingClientRect();
  return { left: rect.left - box.left, width: rect.width, rail: box.width };
}

function frame(line: Line) {
  return { transform: `translateX(${line.left}px)`, width: `${line.width}px` };
}

export function SessionTabs({ id, active, count, onLeaveThread }: { id: string; active: View; count: number; onLeaveThread?: () => void }) {
  const base = `/s/${encodeURIComponent(id)}`;
  const rail = useRef<HTMLElement>(null);
  const indicator = useRef<HTMLSpanElement>(null);

  function choose(e: MouseEvent<HTMLAnchorElement>, to: View) {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || to === active) return;
    if (active === 'thread') onLeaveThread?.();
    if (rail.current && indicator.current && !reducedMotion()) {
      // Sample the visible underline, not merely its destination, so a second
      // tap mid-slide can pick up at the current point without jumping.
      nextTabMotion = { id, to, from: bounds(rail.current, indicator.current), until: performance.now() + 600 };
    }
  }

  useLayoutEffect(() => {
    const nav = rail.current;
    const line = indicator.current;
    const label = nav?.querySelector<HTMLElement>('a[aria-current="page"] > span');
    if (!nav || !line || !label) return;
    const pending = nextTabMotion?.id === id && nextTabMotion?.to === active ? nextTabMotion : null;
    if (pending) nextTabMotion = null;
    let target = bounds(nav, label);
    const position = () => Object.assign(line.style, frame(target));
    position();
    nav.dataset.quietLine = 'ready';

    let slide: Animation | undefined;
    let fade: Animation | undefined;
    if (pending && pending.until >= performance.now() && !reducedMotion() && typeof line.animate === 'function') {
      if (pending.from.width > 0 && Math.abs(pending.from.rail - target.rail) < 2) {
        slide = line.animate([frame(pending.from), frame(target)], { duration: 180, easing: quietEase });
      }
      const screen = nav.closest('.screen');
      const content = screen?.querySelector(active === 'thread' ? '.session__body > .transcript' :
        active === 'agents' ? '.subagents-view' : '.browser__body');
      fade = content?.animate?.([{ opacity: .86 }, { opacity: 1 }], { duration: 150, easing: 'ease-out' });
    }
    const measure = () => {
      const size = bounds(nav, label);
      if (Math.abs(target.left - size.left) < .25 && Math.abs(target.width - size.width) < .25) return;
      target = size;
      slide?.cancel();
      position();
    };
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    observer?.observe(nav);
    observer?.observe(label);
    window.addEventListener('resize', measure);
    const preference = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    const cancelReduced = () => { if (preference?.matches) { slide?.cancel(); fade?.cancel(); } };
    preference?.addEventListener('change', cancelReduced);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
      preference?.removeEventListener('change', cancelReduced);
      slide?.cancel();
      fade?.cancel();
    };
  }, [id, active]);

  return (
    <nav ref={rail} className="session-tabs" aria-label="Session views">
      <Link to={base} onClick={e => choose(e, 'thread')} aria-current={active === 'thread' ? 'page' : undefined}><span>Thread</span></Link>
      <Link to={`${base}?view=agents`} onClick={e => choose(e, 'agents')} aria-current={active === 'agents' ? 'page' : undefined}>
        <span>Agents {count > 0 && <b>{count > 99 ? '99+' : count}</b>}</span>
      </Link>
      <Link to={`${base}/browser`} onClick={e => choose(e, 'browser')} aria-current={active === 'browser' ? 'page' : undefined}><span>Browser</span></Link>
      <span className="session-tabs__quiet-line" ref={indicator} aria-hidden="true" />
    </nav>
  );
}
