/**
 * A press belongs to the nearest real control, never its whole container.
 * Label controls keep native radio/checkbox behavior (including the browser's
 * forwarded input click); external links and element surfaces are untouched.
 */
const INTERACTIVE = 'button, a[href], summary, input, textarea, select, label, [role="button"]';
const POCKET_LINK = '.session-row, .sessions__nav > a, .session-tabs a, .topbar__back, .btn, .icon-btn';
const POCKET_LABEL = '.new-session-model, .appearance__options label, .new-session-options__toggle, .suspension-option';
const BLOCKED = ':disabled, [aria-disabled="true"], [aria-busy="true"]';
const TOUCH_INTENT_MS = 48;
const COMMIT_MS = 90;
const FADE_MS = 150;
const MOVE_LIMIT = 9;

export function tapControl(target: EventTarget | null, committing: boolean): HTMLElement | null {
  if (!(target instanceof Element)) return null;
  const hit = target.closest<HTMLElement>(INTERACTIVE);
  if (!hit?.closest('.app, .sheet-root') || hit.closest('[inert], [hidden], [aria-disabled="true"]') || hit.matches(BLOCKED)) return null;
  if (hit instanceof HTMLInputElement) {
    if (hit.type !== 'radio' && hit.type !== 'checkbox') return null;
    return [...(hit.labels ?? [])].find(label => label.matches(POCKET_LABEL)) ?? null;
  }
  if (hit instanceof HTMLLabelElement) {
    // Only the native forwarded click reaffirms feedback; the label's first
    // click should not start a second animation for the same tap.
    return !committing && hit.matches(POCKET_LABEL) && hit.control && !hit.control.matches(BLOCKED) ? hit : null;
  }
  return hit.matches('button, summary') || hit.matches(POCKET_LINK) ? hit : null;
}

/** Only presentation state; no input capture, navigation or default cancellation. */
export function mountTapFeedback(doc: Document): () => void {
  const view = doc.defaultView!;
  const media = view.matchMedia?.('(prefers-reduced-motion: reduce)');
  const options = { capture: true, passive: true } as const;
  const timers = new Map<HTMLElement, number>();
  let press: { id: number; x: number; y: number; control: HTMLElement; intent: number } | null = null;

  function clearTimer(control: HTMLElement) {
    view.clearTimeout(timers.get(control));
    timers.delete(control);
  }
  function show(control: HTMLElement) {
    clearTimer(control);
    control.dataset.quietTap = 'pressed';
  }
  function fade(control: HTMLElement) {
    clearTimer(control);
    if (!control.dataset.quietTap) return;
    control.dataset.quietTap = 'release';
    timers.set(control, view.setTimeout(() => {
      timers.delete(control);
      delete control.dataset.quietTap;
    }, FADE_MS + 20));
  }
  function finish() {
    if (!press) return;
    view.clearTimeout(press.intent);
    fade(press.control);
    press = null;
  }
  function down(e: PointerEvent) {
    finish(); // A second finger cancels press tracking, without disallowing pinch.
    if (!e.isTrusted || media?.matches || !e.isPrimary || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const control = tapControl(e.target, false);
    if (!control) return;
    const pending = { id: e.pointerId, x: e.clientX, y: e.clientY, control, intent: 0 };
    press = pending;
    if (e.pointerType === 'touch') {
      // A moving finger is scrolling, not pressing a row. Don't flash its tint.
      pending.intent = view.setTimeout(() => {
        if (press === pending && control.isConnected && !control.matches(BLOCKED)) show(control);
      }, TOUCH_INTENT_MS);
    } else show(control);
  }
  function move(e: PointerEvent) {
    if (press?.id === e.pointerId && Math.hypot(e.clientX - press.x, e.clientY - press.y) > MOVE_LIMIT) finish();
  }
  function end(e: PointerEvent) {
    if (press?.id === e.pointerId) finish();
  }
  function click(e: MouseEvent) {
    if (!e.isTrusted || media?.matches || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const control = tapControl(e.target, true);
    if (!control) return;
    show(control);
    timers.set(control, view.setTimeout(() => fade(control), COMMIT_MS));
  }
  function reset() {
    if (press) {
      view.clearTimeout(press.intent);
      delete press.control.dataset.quietTap;
      press = null;
    }
    for (const [control, timer] of timers) {
      view.clearTimeout(timer);
      delete control.dataset.quietTap;
    }
    timers.clear();
  }

  doc.addEventListener('pointerdown', down, options);
  doc.addEventListener('pointermove', move, options);
  doc.addEventListener('pointerup', end, options);
  doc.addEventListener('pointercancel', end, options);
  doc.addEventListener('click', click, options);
  view.addEventListener('blur', reset);
  media?.addEventListener('change', reset);
  return () => {
    reset();
    doc.removeEventListener('pointerdown', down, options);
    doc.removeEventListener('pointermove', move, options);
    doc.removeEventListener('pointerup', end, options);
    doc.removeEventListener('pointercancel', end, options);
    doc.removeEventListener('click', click, options);
    view.removeEventListener('blur', reset);
    media?.removeEventListener('change', reset);
  };
}
