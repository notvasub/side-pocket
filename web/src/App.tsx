import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { EmptyState, LinkButton, Spinner } from './components/primitives.js';
import { api } from './lib/app.js';
import { ApiError } from './lib/api.js';
import { matchRoute, navigate, usePath, useSearch, type Route } from './lib/router.js';
import { Browser } from './screens/Browser.js';
import { Pair } from './screens/Pair.js';
import { Session } from './screens/Session.js';
import { Sessions } from './screens/Sessions.js';
import { Settings } from './screens/Settings.js';
import { useWorkspaceLayout } from './lib/useWorkspaceLayout.js';
import { mountTapFeedback } from './lib/tapFeedback.js';
import './Workspace.css';
import './QuietMotion.css';

type AuthState = 'checking' | 'ok' | 'unauth';

/**
 * Checks the device cookie with /api/me. 401 sends the user to /pair.
 * After an unauthenticated user leaves /pair (pairing done), it checks again.
 * Other failures (offline, server down) let the app render so screens can show their own errors.
 */
function useAuthGate(onPair: boolean): AuthState {
  const [state, setState] = useState<AuthState>('checking');

  useEffect(() => {
    if (state === 'ok') return;
    if (state === 'unauth') {
      if (!onPair) setState('checking');
      return;
    }
    let cancelled = false;
    api.me().then(
      () => {
        if (!cancelled) setState('ok');
      },
      (err: unknown) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 401) {
          setState('unauth');
          if (matchRoute(location.pathname).name !== 'pair') navigate('/pair', { replace: true });
        } else {
          setState('ok');
        }
      }
    );
    return () => {
      cancelled = true;
    };
  }, [state, onPair]);

  return state;
}

function Screen({ route }: { route: Route }) {
  switch (route.name) {
    case 'pair':
      return <Pair />;
    case 'sessions':
    case 'new':
      return <main className="workspace__empty"><h1>Select a session</h1></main>;
    case 'session':
      return <Session key={route.id} id={route.id} />;
    case 'browser':
      return <Browser key={route.id} id={route.id} />;
    case 'settings':
      return <Settings />;
    case 'notFound':
      return (
        <main className="screen">
          <EmptyState
            title="Page not found"
            message="This link doesn't go anywhere."
            action={
              <LinkButton to="/" variant="primary" replace>
                Go to sessions
              </LinkButton>
            }
          />
        </main>
      );
  }
}

function Workspace({ route, path, draft, onDraft }: { route: Route; path: string; draft: string; onDraft: (draft: string) => void }) {
  const split = useWorkspaceLayout();
  const params = new URLSearchParams(useSearch());
  const onList = route.name === 'sessions' || route.name === 'new';
  const sessionId = route.name === 'session' || route.name === 'browser' ? route.id : null;
  const threadComposer = route.name === 'session' && params.get('compose') === 'new';
  params.delete('compose');
  const returnToThread = path + (params.size ? '?' + params.toString() : '');
  params.set('compose', 'new');
  const composeTo = split && route.name === 'session' ? path + '?' + params.toString() : '/new';
  const motionRoot = useRef<HTMLDivElement>(null);
  const previous = useRef({ path, onList, sessionId });
  useLayoutEffect(() => {
    const older = previous.current;
    previous.current = { path, onList, sessionId };
    const element = motionRoot.current;
    if (!element || older.path === path) return;
    const motion = split && sessionId && older.sessionId !== sessionId ? 'detail' :
      !split && older.onList && route.name === 'session' ? 'forward' :
      !split && older.sessionId && route.name === 'sessions' ? 'back' : null;
    if (!motion) return;
    element.dataset.quietRoute = motion;
    // Ignore query-only changes and orientation. CSS limits this to inner, non-sticky content.
    const timer = window.setTimeout(() => { delete element.dataset.quietRoute; }, 190);
    return () => { window.clearTimeout(timer); delete element.dataset.quietRoute; };
  }, [path, onList, route.name, sessionId, split]);
  return (
    <div className="workspace" ref={motionRoot} data-view={route.name} data-layout={split ? 'split' : 'compact'}>
      <div className="workspace__master" hidden={!split && !onList}>
        <Sessions composing={route.name === 'new' || threadComposer} draft={draft} onDraft={onDraft}
          composeTo={composeTo} dismissTo={threadComposer ? returnToThread : '/'}
          sidebar={split} selectedId={split ? sessionId : null} settingsOpen={route.name === 'settings'} />
      </div>
      <div className="workspace__detail" hidden={!split && onList}>
        <Screen route={route} />
      </div>
    </div>
  );
}

export function App() {
  const path = usePath();
  const route = matchRoute(path);
  const onPair = route.name === 'pair';
  const auth = useAuthGate(onPair);
  const [draft, setDraft] = useState('');

  useEffect(() => mountTapFeedback(document), []);
  useEffect(() => { if (onPair) setDraft(''); }, [onPair]);

  // Opening the composer is not a new page; leave the underlying list in place.
  const scrollKey = route.name === 'sessions' || route.name === 'new' ? '/' : path;
  useLayoutEffect(() => { window.scrollTo(0, 0); }, [scrollKey]);

  if (auth !== 'ok' && !onPair) {
    return <Spinner fullScreen size="lg" label="Connecting" />;
  }

  return (
    <div className="app">
      {onPair || route.name === 'notFound' ? <Screen route={route} /> : (
        <Workspace route={route} path={path} draft={draft} onDraft={setDraft} />
      )}
    </div>
  );
}
