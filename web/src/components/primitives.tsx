/**
 * Shared UI primitives. Styles live in ./primitives.css and read tokens from styles/tokens.css.
 *
 * Button        — <Button variant? size? block? loading? {...button attrs}>
 *                 variant: 'primary' | 'secondary' | 'danger' | 'ghost' (default 'secondary')
 *                 size: 'md' (44 px, default) | 'lg' (52 px); block: full width
 *                 loading: shows a spinner, sets aria-busy and disables the button. type defaults to "button".
 * LinkButton    — <LinkButton to replace? variant? size? block?> Same look as Button, renders an in-app Link.
 * IconButton    — <IconButton aria-label variant? {...button attrs}>{inline <svg/>}</IconButton>
 *                 aria-label is required. variant: 'plain' (default) | 'tinted' | 'filled'. 44×44 tap area.
 * IconLink      — <IconLink to aria-label variant?>{<svg/>}</IconLink> Same as IconButton, as an in-app Link.
 * TopBar        — <TopBar title subtitle? back? right? />
 *                 back: in-app path string, or { to, label? } (label defaults to "Back").
 *                 right: action nodes (IconButton/IconLink/Button). Sticky; pads for the top safe area.
 * Sheet         — <Sheet open onClose title? footer? labelledBy?>{children}</Sheet>
 *                 Bottom sheet in a portal with a backdrop. Traps focus, closes on Escape or backdrop tap,
 *                 locks page scroll, restores focus on close. Pads for the bottom safe area.
 * Spinner       — <Spinner size? label? fullScreen? />  size: 'sm' | 'md' (default) | 'lg';
 *                 label is announced (default "Loading"); fullScreen centres it in the viewport.
 * EmptyState    — <EmptyState title message? icon? action? />  Centred placeholder; action is any node.
 * ErrorBanner   — <ErrorBanner message title? onRetry? retryLabel? onDismiss? />  role="alert".
 * Icons         — ChevronLeftIcon, PlusIcon, GearIcon, CloseIcon, ChevronRightIcon: 24 px stroke icons
 *                 using currentColor; pass className/size.
 */
import {
  useEffect,
  useId,
  useRef,
  type ButtonHTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type Ref,
  type SVGProps
} from 'react';
import { createPortal } from 'react-dom';
import { Link } from './Link.js';
import './primitives.css';

function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

// --- Icons -------------------------------------------------------------------

type IconProps = Omit<SVGProps<SVGSVGElement>, 'children'> & { size?: number };

function makeIcon(paths: ReactNode) {
  return function Icon({ size = 24, className, ...rest }: IconProps) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
        className={cx('icon', className)}
        {...rest}
      >
        {paths}
      </svg>
    );
  };
}

export const ChevronLeftIcon = makeIcon(<path d="M15 18l-6-6 6-6" />);
export const ChevronRightIcon = makeIcon(<path d="M9 18l6-6-6-6" />);
export const PlusIcon = makeIcon(<path d="M12 5v14M5 12h14" />);
export const CloseIcon = makeIcon(<path d="M6 6l12 12M18 6L6 18" />);
export const GearIcon = makeIcon(
  <>
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1.08-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1.08 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.84 1 1.51 1H21a2 2 0 1 1 0 4h-.09c-.67 0-1.25.4-1.51 1z" />
  </>
);

// --- Spinner -----------------------------------------------------------------

export type SpinnerProps = {
  size?: 'sm' | 'md' | 'lg';
  /** Announced to screen readers. Default "Loading". */
  label?: string;
  /** Centre in the full viewport. */
  fullScreen?: boolean;
  className?: string;
};

export function Spinner({ size = 'md', label = 'Loading', fullScreen, className }: SpinnerProps) {
  const spinner = (
    <span role="status" className={cx('spinner', `spinner--${size}`, !fullScreen && className)}>
      <span className="spinner__ring" aria-hidden="true" />
      <span className="visually-hidden">{label}</span>
    </span>
  );
  if (!fullScreen) return spinner;
  return <div className={cx('spinner-screen', className)}>{spinner}</div>;
}

// --- Button ------------------------------------------------------------------

export type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'ghost';

type ButtonLook = {
  variant?: ButtonVariant;
  size?: 'md' | 'lg';
  /** Full width. */
  block?: boolean;
};

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> &
  ButtonLook & {
    loading?: boolean;
  };

function buttonClass({ variant = 'secondary', size = 'md', block }: ButtonLook, extra?: string) {
  return cx('btn', `btn--${variant}`, size === 'lg' && 'btn--lg', block && 'btn--block', extra);
}

export function Button({
  variant,
  size,
  block,
  loading = false,
  disabled,
  type = 'button',
  className,
  children,
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      className={buttonClass({ variant, size, block }, cx(loading && 'btn--loading', className))}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      {loading && <span className="btn__spinner" aria-hidden="true" />}
      <span className="btn__label">{children}</span>
    </button>
  );
}

export type LinkButtonProps = ButtonLook & {
  to: string;
  replace?: boolean;
  className?: string;
  children: ReactNode;
  'aria-label'?: string;
};

export function LinkButton({ to, replace, variant, size, block, className, children, ...rest }: LinkButtonProps) {
  return (
    <Link to={to} replace={replace} className={buttonClass({ variant, size, block }, className)} {...rest}>
      <span className="btn__label">{children}</span>
    </Link>
  );
}

// --- IconButton --------------------------------------------------------------

export type IconButtonVariant = 'plain' | 'tinted' | 'filled';

export type IconButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label'> & {
  /** Required: icon buttons have no visible text. */
  'aria-label': string;
  variant?: IconButtonVariant;
  ref?: Ref<HTMLButtonElement>;
  children: ReactNode;
};

export function IconButton({ variant = 'plain', type = 'button', className, children, ...rest }: IconButtonProps) {
  return (
    <button type={type} className={cx('icon-btn', `icon-btn--${variant}`, className)} {...rest}>
      {children}
    </button>
  );
}

export type IconLinkProps = {
  to: string;
  replace?: boolean;
  'aria-label': string;
  variant?: IconButtonVariant;
  className?: string;
  children: ReactNode;
};

export function IconLink({ to, replace, variant = 'plain', className, children, ...rest }: IconLinkProps) {
  return (
    <Link to={to} replace={replace} className={cx('icon-btn', `icon-btn--${variant}`, className)} {...rest}>
      {children}
    </Link>
  );
}

// --- TopBar ------------------------------------------------------------------

export type TopBarProps = {
  title: ReactNode;
  subtitle?: ReactNode;
  /** In-app path for the back link, or { to, label }. */
  back?: string | { to: string; label?: string; onNavigate?: () => void };
  /** Right-side actions. */
  right?: ReactNode;
  className?: string;
};

export function TopBar({ title, subtitle, back, right, className }: TopBarProps) {
  const backTo = typeof back === 'string' ? back : back?.to;
  const backLabel = (typeof back === 'object' && back.label) || 'Back';
  return (
    <header className={cx('topbar', className)}>
      <div className="topbar__inner">
        <div className="topbar__side topbar__side--left">
          {backTo !== undefined && (
            <Link to={backTo} className="topbar__back" aria-label={backLabel}
              onNavigate={typeof back === 'object' ? back.onNavigate : undefined}>
              <ChevronLeftIcon size={26} strokeWidth={2.25} />
              <span className="topbar__back-label">{backLabel}</span>
            </Link>
          )}
        </div>
        <div className="topbar__title-wrap">
          <h1 className="topbar__title">{title}</h1>
          {subtitle !== undefined && <div className="topbar__subtitle">{subtitle}</div>}
        </div>
        <div className="topbar__side topbar__side--right">{right}</div>
      </div>
    </header>
  );
}

// --- Sheet -------------------------------------------------------------------

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export type SheetProps = {
  open: boolean;
  /** Opt-in entrance and retained, controlled exit for Quiet sheets. */
  quietClosing?: boolean;
  quietRootRef?: Ref<HTMLDivElement>;
  onClose: () => void;
  title?: ReactNode;
  /** Sticky area under the content, e.g. a primary Button. */
  footer?: ReactNode;
  /** id of an element that labels the sheet when no title is given. */
  labelledBy?: string;
  className?: string;
  children: ReactNode;
};

export function Sheet({ open, onClose, title, footer, labelledBy, className, children, quietClosing, quietRootRef }: SheetProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const titleId = useId();

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const html = document.documentElement;
    const prevOverflow = html.style.overflow;
    html.style.overflow = 'hidden';

    const panel = panelRef.current;
    const first = panel?.querySelector<HTMLElement>(FOCUSABLE);
    (first ?? panel)?.focus({ preventScroll: true });

    return () => {
      html.style.overflow = prevOverflow;
      previous?.focus?.({ preventScroll: true });
    };
  }, [open]);

  if (!open || typeof document === 'undefined') return null;

  function onKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.key === 'Escape') {
      e.stopPropagation();
      onCloseRef.current();
      return;
    }
    if (e.key !== 'Tab') return;
    const panel = panelRef.current;
    if (!panel) return;
    const items = [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
      (el) => el.offsetParent !== null || el === document.activeElement
    );
    if (items.length === 0) {
      e.preventDefault();
      panel.focus();
      return;
    }
    const firstEl = items[0]!;
    const lastEl = items[items.length - 1]!;
    const active = document.activeElement;
    if (e.shiftKey && (active === firstEl || active === panel)) {
      e.preventDefault();
      lastEl.focus();
    } else if (!e.shiftKey && active === lastEl) {
      e.preventDefault();
      firstEl.focus();
    }
  }

  return createPortal(
    <div ref={quietRootRef} className={cx("sheet-root", quietClosing !== undefined && "sheet-root--quiet", quietClosing && "sheet-root--quiet-exit")} onKeyDown={onKeyDown}>
      <div className="sheet-backdrop" onClick={() => onCloseRef.current()} aria-hidden="true" />
      <div
        ref={panelRef}
        className={cx('sheet', className)}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title !== undefined ? titleId : labelledBy}
        tabIndex={-1}
      >
        <div className="sheet__grabber" aria-hidden="true" />
        {title !== undefined && (
          <div className="sheet__header">
            <h2 id={titleId} className="sheet__title">
              {title}
            </h2>
            <IconButton aria-label="Close" variant="tinted" onClick={() => onCloseRef.current()}>
              <CloseIcon size={18} strokeWidth={2.5} />
            </IconButton>
          </div>
        )}
        <div className="sheet__body">{children}</div>
        {footer !== undefined && <div className="sheet__footer">{footer}</div>}
      </div>
    </div>,
    document.body
  );
}

// --- EmptyState ----------------------------------------------------------------

export type EmptyStateProps = {
  title: ReactNode;
  message?: ReactNode;
  icon?: ReactNode;
  action?: ReactNode;
  className?: string;
};

export function EmptyState({ title, message, icon, action, className }: EmptyStateProps) {
  return (
    <div className={cx('empty', className)}>
      {icon !== undefined && (
        <div className="empty__icon" aria-hidden="true">
          {icon}
        </div>
      )}
      <h2 className="empty__title">{title}</h2>
      {message !== undefined && <p className="empty__message">{message}</p>}
      {action !== undefined && <div className="empty__action">{action}</div>}
    </div>
  );
}

// --- ErrorBanner ---------------------------------------------------------------

export type ErrorBannerProps = {
  message: ReactNode;
  title?: ReactNode;
  onRetry?: () => void;
  retryLabel?: string;
  onDismiss?: () => void;
  className?: string;
};

export function ErrorBanner({ message, title, onRetry, retryLabel = 'Try again', onDismiss, className }: ErrorBannerProps) {
  return (
    <div role="alert" className={cx('error-banner', className)}>
      <div className="error-banner__text">
        {title !== undefined && <strong className="error-banner__title">{title}</strong>}
        <span className="error-banner__message">{message}</span>
      </div>
      {(onRetry || onDismiss) && (
        <div className="error-banner__actions">
          {onRetry && (
            <button type="button" className="error-banner__retry" onClick={onRetry}>
              {retryLabel}
            </button>
          )}
          {onDismiss && (
            <IconButton aria-label="Dismiss" onClick={onDismiss} className="error-banner__dismiss">
              <CloseIcon size={18} />
            </IconButton>
          )}
        </div>
      )}
    </div>
  );
}
