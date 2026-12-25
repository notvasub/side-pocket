import type { AnchorHTMLAttributes, MouseEvent } from 'react';
import { navigate } from '../lib/router.js';

export type LinkProps = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> & {
  /** In-app path, e.g. `/s/abc`. */
  to: string;
  /** Replace the current history entry instead of pushing. */
  replace?: boolean;
  /** Optional action for ordinary app navigation; modified clicks remain native. */
  onNavigate?: () => void;
};

/** Anchor that routes in-app on a plain left click and behaves like a normal link otherwise. */
export function Link({ to, replace, onClick, onNavigate, target, ...rest }: LinkProps) {
  function handleClick(e: MouseEvent<HTMLAnchorElement>) {
    onClick?.(e);
    if (e.defaultPrevented) return;
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (target && target !== '_self') return;
    e.preventDefault();
    if (onNavigate) onNavigate();
    else navigate(to, { replace });
  }
  return <a href={to} target={target} onClick={handleClick} {...rest} />;
}
