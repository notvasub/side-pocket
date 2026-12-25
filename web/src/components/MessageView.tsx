import { createContext, memo, useContext, useMemo } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { MessagePart, SessionArtifact, TranscriptMessage } from '../../../src/shared/index.js';
import { linkedArtifact, remarkArtifactLinks } from '../lib/artifactLinks.js';
import type { LiveRunState } from '../lib/store.js';
import { ToolCallView, type ToolStatus } from './ToolCallView.js';
import './MessageView.css';

export type LiveTools = LiveRunState['tools'];
type ToolResultPart = Extract<MessagePart, { type: 'toolResult' }>;

// --- Markdown ------------------------------------------------------------------

const REMARK_PLUGINS = [remarkGfm];

const LINK_PROPS = { target: '_blank', rel: 'noopener noreferrer' } as const;

const MD_COMPONENTS: Components = {
  a: ({ node: _node, ...props }) => <a {...props} {...LINK_PROPS} />,
  // Never load remote images from model output; show a link instead.
  img: ({ src, alt }) =>
    typeof src === 'string' && src ? (
      <a href={src} {...LINK_PROPS}>
        {alt || 'Image'}
      </a>
    ) : (
      <span>{alt}</span>
    ),
  table: ({ node: _node, ...props }) => (
    <div className="md__table-wrap">
      <table {...props} />
    </div>
  )
};

const PREVIEW_COMPONENTS: Components = {
  ...MD_COMPONENTS,
  a: ({ children }) => <span>{children}</span>,
  img: ({ alt }) => alt ? <span>{alt}</span> : null
};

export const ArtifactLinks = createContext<{
  files: SessionArtifact[];
  open: (id: string) => void;
} | null>(null);

/** GitHub-flavoured markdown. File previews have no active links, images or HTML. */
export const Markdown = memo(function Markdown({ text, preview = false }: { text: string; preview?: boolean }) {
  const links = useContext(ArtifactLinks);
  const config = useMemo(() => {
    if (preview) return { plugins: REMARK_PLUGINS, components: PREVIEW_COMPONENTS };
    if (!links?.files.length) return { plugins: REMARK_PLUGINS, components: MD_COMPONENTS };
    const components: Components = {
      ...MD_COMPONENTS,
      a: ({ node: _node, href, children, ...props }) => {
        const file = linkedArtifact(href, links.files);
        return file ? (
          <button type="button" className="md__artifact" onClick={e => {
            e.currentTarget.focus({ preventScroll: true });
            links.open(file.id);
          }}>{children}</button>
        ) : <a {...props} href={href} {...LINK_PROPS}>{children}</a>;
      }
    };
    return { plugins: [...REMARK_PLUGINS, () => remarkArtifactLinks(links.files)], components };
  }, [links, preview]);
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={config.plugins} components={config.components} skipHtml>
        {text}
      </ReactMarkdown>
    </div>
  );
});

// --- Thinking ------------------------------------------------------------------

/** Model reasoning, collapsed by default. */
export function ThinkingView({ text, streaming }: { text: string; streaming?: boolean }) {
  return (
    <details className="thinking">
      <summary className="thinking__summary">
        <span className="thinking__label">{streaming ? 'Thinking…' : 'Thinking'}</span>
        <span className="thinking__chevron" aria-hidden="true" />
      </summary>
      <div className="thinking__body">{text}</div>
    </details>
  );
}

// --- Messages ------------------------------------------------------------------

type ToolContext = {
  results: Map<string, ToolResultPart>;
  callIds: Set<string>;
  liveTools?: LiveTools;
};

function toolState(toolCallId: string, ctx: ToolContext): { status: ToolStatus; result?: string } {
  const res = ctx.results.get(toolCallId);
  if (res) return { status: res.isError ? 'error' : 'done', result: res.textPreview };
  const live = ctx.liveTools?.[toolCallId];
  if (live) return { status: live.status, result: live.textPreview };
  return { status: 'unknown' };
}

function PartView({ part, ctx, role }: { part: MessagePart; ctx: ToolContext; role: TranscriptMessage['role'] }) {
  switch (part.type) {
    case 'text':
      if (!part.text.trim()) return null;
      return role === 'user' ? <div className="msg__plain">{part.text}</div> : <Markdown text={part.text} />;
    case 'thinking':
      if (!part.text.trim()) return null;
      return <ThinkingView text={part.text} />;
    case 'toolCall': {
      const { status, result } = toolState(part.toolCallId, ctx);
      return <ToolCallView name={part.name} status={status} args={part.argsPreview} result={result} />;
    }
    case 'toolResult':
      // Shown with its call when the call is in view.
      if (ctx.callIds.has(part.toolCallId)) return null;
      return <ToolCallView name="Tool result" status={part.isError ? 'error' : 'done'} result={part.textPreview} />;
    case 'image':
      return <div className="msg__note">Image</div>;
    case 'other':
      return <div className="msg__note">{part.label}</div>;
  }
}

function hasVisiblePart(message: TranscriptMessage, ctx: ToolContext): boolean {
  return message.parts.some((part) => {
    if (part.type === 'text' || part.type === 'thinking') return part.text.trim() !== '';
    if (part.type === 'toolResult') return !ctx.callIds.has(part.toolCallId);
    return true;
  });
}

const messageTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

function MessageView({ message, ctx }: { message: TranscriptMessage; ctx: ToolContext }) {
  if (!hasVisiblePart(message, ctx)) return null;
  const role = message.role;
  return (
    <div className={`msg msg--${role}`} data-own-message={role === 'user' ? message.id : undefined}>
      <div className="msg__body">
        {message.parts.map((part, i) => (
          <PartView key={i} part={part} ctx={ctx} role={role} />
        ))}
      </div>
      {role === 'user' && message.at && <time className="msg__time" dateTime={new Date(message.at).toISOString()}>
        {messageTime.format(message.at)}
      </time>}
    </div>
  );
}

/** Messages in order. Tool results are paired with their calls; live tool state fills in missing results. */
export function MessageList({ messages, liveTools }: { messages: TranscriptMessage[]; liveTools?: LiveTools }) {
  const base = useMemo(() => {
    const results = new Map<string, ToolResultPart>();
    const callIds = new Set<string>();
    for (const msg of messages) {
      for (const part of msg.parts) {
        if (part.type === 'toolResult') results.set(part.toolCallId, part);
        else if (part.type === 'toolCall') callIds.add(part.toolCallId);
      }
    }
    return { results, callIds };
  }, [messages]);
  const ctx = useMemo<ToolContext>(() => ({ ...base, liveTools }), [base, liveTools]);

  return (
    <>
      {messages.map((message, i) => (
        <MessageView key={`${message.id}:${i}`} message={message} ctx={ctx} />
      ))}
    </>
  );
}
