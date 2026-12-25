import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { MeResponse } from '../../../src/shared/index.js';
import { ApiError } from '../lib/api.js';
import { api } from '../lib/app.js';
import { disablePush, enablePush, getPushState, type PushState } from '../lib/push.js';
import { goBackToSessions, navigate } from '../lib/router.js';
import type { ConnectionState, StoreState } from '../lib/store.js';
import { useStore } from '../lib/useStore.js';
import { Button, ErrorBanner, Sheet, Spinner, TopBar } from '../components/primitives.js';
import { chooseAppearance, getAppearance, subscribeAppearance } from '../lib/appearance.js';
import './Settings.css';

const selectConnection = (s: StoreState) => s.connection;
const selectHasSessions = (s: StoreState) => Object.keys(s.sessions).length > 0;

const CONNECTION_COPY: Record<ConnectionState, string> = {
  open: 'Connected',
  connecting: 'Connecting…',
  closed: 'Offline',
  paused: 'Paused'
};

function errorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'network') return "Can't reach your Mac. Check your connection and try again.";
    return err.message || 'Something went wrong. Try again.';
  }
  if (err instanceof Error && err.message) return err.message;
  return 'Something went wrong. Try again.';
}

export function Settings() {
  return (
    <main className="screen settings">
      <TopBar title="Settings" back={{ to: '/', label: 'Sessions', onNavigate: goBackToSessions }} />
      <div className="screen-body settings__body">
        <AppearanceSection />
        <ConnectionSection />
        <NotificationsSection />
        <SignOutSection />
      </div>
    </main>
  );
}

function AppearanceSection() {
  const value = useSyncExternalStore(subscribeAppearance, getAppearance, getAppearance);
  return (
    <fieldset className="appearance">
      <legend className="st-section__title">Appearance</legend>
      <div className="appearance__options">
        {(['system', 'light', 'dark'] as const).map(option => (
          <label key={option}>
            <input type="radio" name="appearance" value={option} checked={value === option}
              onChange={() => chooseAppearance(option)} />
            <span>{option === 'system' ? 'System' : option === 'light' ? 'Light' : 'Dark'}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

// --- Layout helpers ------------------------------------------------------------

function Section({ title, footer, children }: { title: string; footer?: ReactNode; children: ReactNode }) {
  return (
    <section className="st-section">
      <h2 className="st-section__title">{title}</h2>
      <div className="st-group">{children}</div>
      {footer && <div className="st-section__footer">{footer}</div>}
    </section>
  );
}

type Tone = 'ok' | 'warn' | 'bad' | 'muted';

function Row({ label, value, tone }: { label: string; value: ReactNode; tone?: Tone }) {
  return (
    <div className="st-row">
      <span className="st-row__label">{label}</span>
      <span className={`st-row__value${tone ? ` st-row__value--${tone}` : ''}`}>
        {tone && <span className="st-dot" aria-hidden="true" />}
        {value}
      </span>
    </div>
  );
}

// --- Connection ----------------------------------------------------------------

function connectionTone(c: ConnectionState): Tone {
  if (c === 'open') return 'ok';
  if (c === 'closed') return 'bad';
  if (c === 'connecting') return 'warn';
  return 'muted';
}

function ConnectionSection() {
  const connection = useStore(selectConnection);
  const hasSessions = useStore(selectHasSessions);
  const asideKnown = connection === 'open' && hasSessions;

  const [me, setMe] = useState<MeResponse | null>(null);
  const [meError, setMeError] = useState<string | null>(null);

  const load = useCallback(() => {
    let cancelled = false;
    setMeError(null);
    api.me().then(
      (res) => {
        if (!cancelled) setMe(res);
      },
      (err: unknown) => {
        if (!cancelled) setMeError(errorMessage(err));
      }
    );
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => load(), [load]);

  const pending = !me && !meError;

  return (
    <>
      <Section title="Connection">
        <Row label="Mac" value={CONNECTION_COPY[connection]} tone={connectionTone(connection)} />
        <Row
          label="Aside"
          value={asideKnown ? 'Connected' : 'Unknown'}
          tone={asideKnown ? 'ok' : 'muted'}
        />
        <Row
          label="Bridge version"
          value={me ? me.serverVersion : pending ? <Spinner size="sm" label="Loading version" /> : '—'}
        />
      </Section>

      <Section title="This device">
        <Row
          label="Name"
          value={me ? me.device.name : pending ? <Spinner size="sm" label="Loading device" /> : '—'}
        />
      </Section>

      {meError && <ErrorBanner title="Couldn't load details" message={meError} onRetry={load} />}
    </>
  );
}

// --- Notifications -------------------------------------------------------------

function NotificationsSection() {
  const [state, setState] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);
  const mounted = useRef(true);

  const refresh = useCallback(() => {
    getPushState().then(
      (next) => {
        if (mounted.current) setState(next);
      },
      () => {
        if (mounted.current) setState('unsupported');
      }
    );
  }, []);

  useEffect(() => {
    mounted.current = true;
    refresh();
    // Re-check when the app comes back, e.g. after changing permission in iOS Settings.
    const onVisible = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      mounted.current = false;
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refresh]);

  async function onEnable() {
    setBusy(true);
    setError(null);
    setTestResult(null);
    try {
      const next = await enablePush();
      if (!mounted.current) return;
      setState(next);
      if (next === 'default') setError('Permission was not granted. Tap Turn on to try again.');
    } catch (err) {
      if (mounted.current) setError(errorMessage(err));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function onDisable() {
    setBusy(true);
    setError(null);
    setTestResult(null);
    try {
      await disablePush();
      if (!mounted.current) return;
      setState(await getPushState());
    } catch (err) {
      if (mounted.current) setError(errorMessage(err));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function onTest() {
    setTesting(true);
    setError(null);
    setTestResult(null);
    try {
      const { sent } = await api.pushTest();
      if (!mounted.current) return;
      setTestResult(
        sent === 0 ? 'No devices to send to.' : `Sent to ${sent} ${sent === 1 ? 'device' : 'devices'}.`
      );
    } catch (err) {
      if (mounted.current) setError(errorMessage(err));
    } finally {
      if (mounted.current) setTesting(false);
    }
  }

  let body: ReactNode;
  switch (state) {
    case null:
      body = (
        <div className="st-row st-row--center">
          <Spinner size="sm" label="Checking notifications" />
        </div>
      );
      break;
    case 'needs-install':
      body = (
        <div className="st-note">
          <p className="st-note__title">Add to Home Screen first</p>
          <p>
            iPhone only sends notifications to installed apps. In Safari, tap Share, then Add to Home Screen.
            Open the app from your Home Screen and come back here.
          </p>
        </div>
      );
      break;
    case 'denied':
      body = (
        <div className="st-note">
          <p className="st-note__title">Notifications are blocked</p>
          <p>Turn them back on in iOS Settings → Notifications → Pocket, then come back here.</p>
        </div>
      );
      break;
    case 'unsupported':
      body = (
        <div className="st-note">
          <p className="st-note__title">Not available</p>
          <p>This browser can't receive notifications.</p>
        </div>
      );
      break;
    case 'default':
      body = (
        <div className="st-action">
          <p className="st-action__text">Get a notification when a session needs you or finishes.</p>
          <Button variant="primary" block loading={busy} onClick={() => void onEnable()}>
            Turn on notifications
          </Button>
        </div>
      );
      break;
    case 'enabled':
      body = (
        <>
          <Row label="Status" value="On" tone="ok" />
          <div className="st-action">
            <Button block loading={testing} disabled={busy} onClick={() => void onTest()}>
              Send test notification
            </Button>
            <Button variant="ghost" block loading={busy} disabled={testing} onClick={() => void onDisable()}>
              Turn off notifications
            </Button>
          </div>
        </>
      );
      break;
  }

  return (
    <>
      <Section title="Notifications" footer={testResult && <span role="status">{testResult}</span>}>
        {body}
      </Section>
      {error && <ErrorBanner title="Notifications" message={error} onDismiss={() => setError(null)} />}
    </>
  );
}

// --- Sign out --------------------------------------------------------------------

function SignOutSection() {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function signOut() {
    setBusy(true);
    setError(null);
    try {
      await api.logout();
    } catch (err) {
      // Already signed out on the bridge: carry on to pairing.
      if (!(err instanceof ApiError && err.status === 401)) {
        setError(errorMessage(err));
        setBusy(false);
        return;
      }
    }
    setConfirming(false);
    navigate('/pair', { replace: true });
  }

  return (
    <section className="st-section">
      <Button className="st-sign-out" onClick={() => setConfirming(true)}>
        Sign out
      </Button>
      <Sheet
        open={confirming}
        onClose={() => {
          if (!busy) {
            setConfirming(false);
            setError(null);
          }
        }}
        title="Sign out?"
        footer={
          <div className="st-confirm__actions">
            <Button variant="danger" block size="lg" loading={busy} onClick={() => void signOut()}>
              Sign out
            </Button>
            <Button
              variant="ghost"
              block
              disabled={busy}
              onClick={() => {
                setConfirming(false);
                setError(null);
              }}
            >
              Cancel
            </Button>
          </div>
        }
      >
        <div className="st-confirm">
          <p>This phone will need a new pairing code from your Mac to connect again.</p>
          {error && <ErrorBanner title="Couldn't sign out" message={error} />}
        </div>
      </Sheet>
    </section>
  );
}
