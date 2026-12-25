import { useEffect, useId, useState, type ChangeEvent, type FormEvent } from 'react';
import { ApiError } from '../lib/api.js';
import { api, restartLive } from '../lib/app.js';
import { navigate } from '../lib/router.js';
import { Button, ErrorBanner, TopBar } from '../components/primitives.js';
import './Pair.css';

const CODE_MAX = 16;
const NAME_MAX = 60;

/** Uppercase, keep letters, digits, spaces and dashes (the server ignores spaces and dashes). */
function cleanCode(raw: string): string {
  return raw
    .toUpperCase()
    .replace(/[^A-Z0-9 -]/g, '')
    .slice(0, CODE_MAX);
}

/** Reads `#code=XXXX` from the current URL. */
function codeFromHash(): string {
  if (typeof location === 'undefined' || location.hash.length < 2) return '';
  try {
    return cleanCode(new URLSearchParams(location.hash.slice(1)).get('code') ?? '');
  } catch {
    return '';
  }
}

/** Drops the hash so the one-time code does not stay in history or get shared by accident. */
function clearCodeFromUrl(): void {
  if (typeof location === 'undefined' || !location.hash) return;
  if (!new URLSearchParams(location.hash.slice(1)).has('code')) return;
  history.replaceState(history.state, '', `${location.pathname}${location.search}`);
}

/** A friendly default like "iPhone Safari" or "Mac Chrome". */
function defaultDeviceName(): string {
  if (typeof navigator === 'undefined') return 'My phone';
  const ua = navigator.userAgent;

  let device = 'Phone';
  if (/iPhone|iPod/.test(ua)) device = 'iPhone';
  else if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) device = 'iPad';
  else if (/Android/.test(ua)) device = /Mobile/.test(ua) ? 'Android phone' : 'Android tablet';
  else if (/Macintosh|Mac OS X/.test(ua)) device = 'Mac';
  else if (/Windows/.test(ua)) device = 'Windows PC';
  else if (/CrOS/.test(ua)) device = 'Chromebook';
  else if (/Linux/.test(ua)) device = 'Linux PC';

  let browser = '';
  if (/EdgiOS|EdgA|Edg\//.test(ua)) browser = 'Edge';
  else if (/FxiOS|Firefox\//.test(ua)) browser = 'Firefox';
  else if (/SamsungBrowser/.test(ua)) browser = 'Samsung Internet';
  else if (/CriOS|Chrome\//.test(ua)) browser = 'Chrome';
  else if (/Safari\//.test(ua) || /iPhone|iPad|iPod|Macintosh/.test(ua)) browser = 'Safari';

  return (browser ? `${device} ${browser}` : device).slice(0, NAME_MAX);
}

type PairError = { title: string; message: string };

function describeError(err: unknown): PairError {
  const code = err instanceof ApiError ? err.code : 'unknown';
  switch (code) {
    case 'expired':
      return {
        title: 'Code expired',
        message: 'Run aside-pocket pair on your Mac again and use the new code.'
      };
    case 'used':
      return {
        title: 'Code already used',
        message: 'Each code works once. Run aside-pocket pair on your Mac for a new one.'
      };
    case 'rate_limited':
      return {
        title: 'Too many tries',
        message: 'Wait a minute, then try again.'
      };
    case 'invalid_code':
      return {
        title: 'Code not recognised',
        message: 'Check the code on your Mac and type it again.'
      };
    case 'network':
      return {
        title: "Can't reach your Mac",
        message: 'Check your connection and that aside-pocket is running, then try again.'
      };
    default:
      return {
        title: "Couldn't pair",
        message: 'Something went wrong. Try again, or run aside-pocket pair for a new code.'
      };
  }
}

export function Pair() {
  const [code, setCode] = useState(codeFromHash);
  const [deviceName, setDeviceName] = useState(defaultDeviceName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<PairError | null>(null);
  const codeId = useId();
  const nameId = useId();
  const hintId = useId();

  useEffect(() => {
    clearCodeFromUrl();
  }, []);

  const trimmedCode = code.trim();
  const trimmedName = deviceName.trim();
  const canSubmit = trimmedCode.length > 0 && trimmedName.length > 0 && !busy;

  function onCodeChange(e: ChangeEvent<HTMLInputElement>) {
    setCode(cleanCode(e.target.value));
    if (error) setError(null);
  }

  function onNameChange(e: ChangeEvent<HTMLInputElement>) {
    setDeviceName(e.target.value.slice(0, NAME_MAX));
    if (error) setError(null);
  }

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      await api.pair(trimmedCode, trimmedName);
      restartLive();
      navigate('/', { replace: true });
    } catch (err) {
      setError(describeError(err));
      setBusy(false);
    }
  }

  return (
    <main className="screen pair">
      <TopBar title="Pair this phone" />
      <div className="screen-body pair__body">
        <p className="pair__lead">
          Run <code className="pair__cmd">aside-pocket pair</code> on your Mac to get a code.
        </p>

        <form className="pair__form" onSubmit={onSubmit} noValidate>
          <div className="pair__field">
            <label className="pair__label" htmlFor={codeId}>
              Pairing code
            </label>
            <input
              id={codeId}
              className="pair__code-input"
              type="text"
              value={code}
              onChange={onCodeChange}
              placeholder="XXXXXXXX"
              maxLength={CODE_MAX}
              autoComplete="one-time-code"
              autoCapitalize="characters"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="next"
              disabled={busy}
              required
            />
          </div>

          <div className="pair__field">
            <label className="pair__label" htmlFor={nameId}>
              Device name
            </label>
            <input
              id={nameId}
              type="text"
              value={deviceName}
              onChange={onNameChange}
              maxLength={NAME_MAX}
              autoComplete="off"
              autoCapitalize="words"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="go"
              aria-describedby={hintId}
              disabled={busy}
              required
            />
            <p id={hintId} className="pair__hint">
              Shown on your Mac so you can tell devices apart.
            </p>
          </div>

          {error && <ErrorBanner title={error.title} message={error.message} />}

          <Button type="submit" variant="primary" size="lg" block loading={busy} disabled={!canSubmit}>
            Pair
          </Button>
        </form>
      </div>
    </main>
  );
}
