import { useEffect, type RefObject } from 'react';

const MIN_KEYBOARD_OCCLUSION = 80;

export function threadViewportInsets(layoutHeight: number, viewport: {
  height: number;
  offsetTop: number;
  scale: number;
}): { top: number; bottom: number } | null {
  // Ignore the address bar and pinch zoom. Safari can pan the visual viewport while
  // the document retains its original layout height; sticky edges need both offsets.
  if (Math.abs(viewport.scale - 1) > 0.01 || layoutHeight - viewport.height < MIN_KEYBOARD_OCCLUSION) return null;
  const top = Math.max(0, Math.round(viewport.offsetTop));
  return { top, bottom: Math.max(0, Math.round(layoutHeight - viewport.height - top)) };
}

export function useThreadViewport(ref: RefObject<HTMLElement | null>, visible: boolean): void {
  useEffect(() => {
    const screen = ref.current;
    const viewport = window.visualViewport;
    if (!screen || !visible || !viewport) return;
    let frame = 0;
    let keyboard = false;
    function reset() {
      if (!screen) return;
      keyboard = false;
      screen.removeAttribute('data-keyboard');
      screen.style.removeProperty('--thread-keyboard-top');
      screen.style.removeProperty('--thread-keyboard-bottom');
      screen.style.removeProperty('--thread-visible-height');
    }
    function measure() {
      if (!screen || !viewport) return;
      const target = document.activeElement;
      const editing = target instanceof HTMLTextAreaElement &&
        target.matches('.composer__input') && screen.contains(target);
      const inset = threadViewportInsets(document.documentElement.clientHeight, viewport);
      if (!inset || (!editing && !keyboard)) {
        if (keyboard) reset();
        return;
      }
      keyboard = true;
      screen.dataset.keyboard = 'true';
      screen.style.setProperty('--thread-keyboard-top', `${inset.top}px`);
      screen.style.setProperty('--thread-keyboard-bottom', `${inset.bottom}px`);
      screen.style.setProperty('--thread-visible-height', `${Math.round(viewport.height)}px`);
    }
    function schedule() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    }
    measure();
    viewport.addEventListener('resize', schedule);
    viewport.addEventListener('scroll', schedule);
    window.addEventListener('resize', schedule);
    screen.addEventListener('focusin', schedule);
    screen.addEventListener('focusout', schedule);
    return () => {
      cancelAnimationFrame(frame);
      viewport.removeEventListener('resize', schedule);
      viewport.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      screen.removeEventListener('focusin', schedule);
      screen.removeEventListener('focusout', schedule);
      reset();
    };
  }, [ref, visible]);
}
