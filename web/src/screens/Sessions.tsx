import { useEffect, useMemo, useRef, useState } from 'react';
import { SessionRow } from '../components/SessionRow.js';
import { ComputerStatus, PocketMark, StackIcon } from '../components/SessionChrome.js';
import { EmptyState, GearIcon, IconButton, PlusIcon, Spinner, TopBar } from '../components/primitives.js';
import { Link } from '../components/Link.js';
import { sortedSessions, type StoreState } from '../lib/store.js';
import { useStore } from '../lib/useStore.js';
import { goBackToSessions, navigate } from '../lib/router.js';
import { NewSession } from './NewSession.js';
import './Sessions.css';

const selectSessions = (s: StoreState) => s.sessions;
const selectConnection = (s: StoreState) => s.connection;
const LOAD_GRACE_MS = 1200;

function SearchIcon() {
  return <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65"
    strokeLinecap="round" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.8" /><path d="m16 16 4 4" /></svg>;
}

export function Sessions({ composing, draft, onDraft, composeTo = '/new', dismissTo = '/', sidebar = false,
  selectedId = null, settingsOpen = false }: {
  composing: boolean;
  draft: string;
  onDraft: (value: string) => void;
  composeTo?: string;
  dismissTo?: string;
  sidebar?: boolean;
  selectedId?: string | null;
  settingsOpen?: boolean;
}) {
  const sessions = useStore(selectSessions);
  const connection = useStore(selectConnection);
  const [query, setQuery] = useState('');
  const [graceOver, setGraceOver] = useState(false);
  const openedFromList = useRef(false);
  const listRef = useRef<HTMLDivElement>(null);
  const selection = selectedId === null ? null : sessions[selectedId]?.parentId ?? selectedId;

  useEffect(() => {
    const timer = setTimeout(() => setGraceOver(true), LOAD_GRACE_MS);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (!composing) openedFromList.current = false;
  }, [composing]);

  function openComposer(e: React.MouseEvent<HTMLButtonElement>) {
    if (composing) return;
    e.currentTarget.focus({ preventScroll: true });
    openedFromList.current = true;
    navigate(composeTo);
  }

  function closeComposer() {
    if (openedFromList.current) {
      openedFromList.current = false;
      window.history.back();
    } else navigate(dismissTo, { replace: true });
  }

  const all = useMemo(() => sortedSessions({ sessions } as StoreState).filter(s => !s.archived), [sessions]);
  const needle = query.trim().toLowerCase();
  const visible = useMemo(() => needle ? all.filter(s => s.title.toLowerCase().includes(needle)) : all, [all, needle]);
  const groups = [
    { name: 'Running', rows: visible.filter(s => s.status === 'running' || s.status === 'suspended') },
    { name: 'Recent', rows: visible.filter(s => s.status !== 'running' && s.status !== 'suspended') }
  ];
  const loading = all.length === 0 && (connection === 'connecting' || !graceOver);
  return (
    <div className="screen sessions" role={sidebar ? 'region' : 'main'} aria-label={sidebar ? 'Sessions' : undefined}>
      <div className="sessions__header">
        <TopBar title={<span className="pocket-wordmark"><PocketMark />Pocket</span>} right={<ComputerStatus state={connection} />} />
        <form className="sessions__search" role="search" onSubmit={e => e.preventDefault()}>
          <SearchIcon />
          <input type="search" aria-label="Search sessions" placeholder="Search sessions…" value={query}
            onChange={e => setQuery(e.target.value)} onKeyDown={e => { if (e.key === 'Escape') setQuery(''); }}
            autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false} enterKeyHint="search"/>
        </form>
      </div>
      <div className="sessions__body" ref={listRef}>
        {loading ? <Spinner size="lg" label="Loading sessions" className="sessions__loading" /> :
          all.length === 0 ? <EmptyState title="No sessions yet"
            message={connection === 'open' ? 'Start one and it shows up here.' : 'Can’t reach your computer right now.'} /> :
            visible.length === 0 ? <EmptyState title="No matches" message={`Nothing called “${query.trim()}”.`} /> :
              groups.filter(g => g.rows.length > 0).map(g => (
                <section key={g.name} className="sessions__group" aria-label={g.name}>
                  <h2>{g.name}</h2>
                  <ul className="sessions__list">
                    {g.rows.map(session => <li key={session.id} className="sessions__item"><SessionRow session={session} selected={selection === session.id} /></li>)}
                  </ul>
                </section>
              ))}
      </div>
      <nav className="sessions__nav" aria-label="Pocket">
        <Link to="/" onNavigate={goBackToSessions} aria-current={!settingsOpen && !selection ? 'page' : undefined} onClick={() => {
          setQuery('');
          if (sidebar) listRef.current?.scrollTo(0, 0);
          window.scrollTo(0, 0);
        }}>
          <StackIcon /><span>Sessions</span>
        </Link>
        <IconButton variant="filled" aria-label="New session" aria-haspopup="dialog" onClick={openComposer}>
          <PlusIcon size={24} strokeWidth={1.65} />
        </IconButton>
        <Link to="/settings" aria-current={settingsOpen ? 'page' : undefined}>
          <GearIcon size={22} strokeWidth={1.65} /><span>Settings</span>
        </Link>
      </nav>
      <NewSession active={composing} prompt={draft} onPrompt={onDraft} onDismiss={closeComposer} connection={connection} />
    </div>
  );
}
