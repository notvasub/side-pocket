import { useEffect, useRef, useState } from 'react';

export const quietEase = 'cubic-bezier(.2,.75,.25,1)';
export function reducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** Keep the current modal and its focus trap mounted until its short exit is done. */
export function useQuietExit(open = true) {
  const [closing, setClosing] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const timer = useRef<number | null>(null);
  useEffect(() => {
    if (!open) setClosing(false);
    return () => { if (timer.current !== null) window.clearTimeout(timer.current); timer.current = null; };
  }, [open]);
  function exit(complete: () => void) {
    if (!open || timer.current !== null || closing) return;
    if (reducedMotion()) { complete(); return; }
    const root = rootRef.current;
    const sheet = root?.querySelector('.sheet');
    const backdrop = root?.querySelector('.sheet-backdrop');
    if (root && sheet && backdrop) {
      const state = getComputedStyle(sheet);
      root.style.setProperty('--quiet-from-transform', state.transform === 'none' ? 'translateY(0px)' : state.transform);
      root.style.setProperty('--quiet-from-opacity', state.opacity);
      root.style.setProperty('--quiet-from-scrim', getComputedStyle(backdrop).opacity);
    }
    setClosing(true);
    timer.current = window.setTimeout(complete, 160);
  }
  return { closing, exit, rootRef };
}

export type SendCue = { text: string; at: number };
