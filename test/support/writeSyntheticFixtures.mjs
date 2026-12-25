/** Build original Pocket test records. No Aside installation, capture, or network is used. */
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import sharp from 'sharp';

const root = fileURLToPath(new URL('../fixtures/daemon/', import.meta.url));
await mkdir(root, { recursive: true });
const write = (name, value) => writeFile(path.join(root, name), JSON.stringify(value, null, 2) + '\n');
const lines = (name, rows) => writeFile(path.join(root, name), rows.map(x => JSON.stringify(x)).join('\n') + '\n');
const parent = 'demo-parent-id', child = 'demo-child-id', review = 'demo-review-id';
const target = 'demo-browser-tab', profile = 'demo-profile-id', approvalCall = 'demo-approval-tool', questionCall = 'demo-question-tool';
const transcriptTool = 'demo-transcript-tool';
const stamp = 1704067200000;
const when = ss => '2024-01-01T00:00:' + ss + '.000Z';
const title = 'Coastal waypoints';
const childTitle = 'Check sample waypoints';
const bodyText = 'A synthetic route note';
const model = { provider: 'claude-code', modelId: 'claude-haiku-5-5', thinkingLevel: 'low', speed: 'standard' };
const binding = { profileId: profile, browserMode: 'default' };
const top = { id: parent, title, status: 'idle', parentId: null, harnessId: 'v1', transcriptRevision: 0, createdAt: when(29), readAt: when(29),
  updatedAt: when(38), model, permissionMode: 'full-access', archivedAt: null };
const session = (isRunning = false) => ({
  ...top, status: isRunning ? 'running' : 'idle', updatedAt: isRunning ? when(31) : when(38),
  queuedMessages: [], steeringMessages: [], toolState: { subagent: { subagents: [
    { sessionId: child, description: childTitle, model, isRunning, isBackground: true }
  ] } }
});
const singleChild = { id: child, title: childTitle, parentId: parent, status: 'idle', updatedAt: when(33), model };
const tab = { targetId: target, sessionId: review, ownership: 'owned', url: 'https://example.com', data: { title: '' } };
const reviewBase = { ...top, id: review, status: 'suspended', permissionMode: 'guard', browserBinding: binding };
const approvalId = 'park:' + approvalCall + ':0';
const questionId = 'ask:' + questionCall + ':0';
const approvalBase = { accountId: 0, sessionId: review, toolCallId: approvalCall, suspensionId: approvalId };
const questionBase = { accountId: 0, sessionId: review, toolCallId: questionCall, suspensionId: questionId };
const syntheticPng = await sharp({ create: { width: 12, height: 8, channels: 3, background: '#197060' } }).png().toBuffer();
const attachments = [{ type: 'image', data: syntheticPng.toString('base64'), mimeType: 'image/png' }];
const catalog = [
  { provider: 'claude-code', id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', availableThinkingLevels: ['low','medium'] },
  { provider: 'opencode-go', id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', availableThinkingLevels: ['low','medium'] },
  { provider: 'claude-code', id: 'claude-opus-5-5', name: 'Claude Opus 5.5', availableThinkingLevels: ['high','xhigh'] },
  { provider: 'openai-codex', id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna', availableThinkingLevels: ['off','minimal','low','medium','high','xhigh','max'] }
];
const message = (id, role, content, timestamp = stamp + 500) => ({ id, role, content, timestamp });
const observations = [
  message('demo-user-first', 'user', 'Compare the coastal routes.'),
  message('demo-first-answer', 'assistant', [
    { type: 'toolCall', id: transcriptTool, name: 'repl', arguments: { label: 'openTab', mock: true } },
    { type: 'text', text: 'Checking the sample route.' }
  ], stamp + 391),
  { ...message('demo-tool-fail', 'toolResult', bodyText), toolCallId: transcriptTool, isError: true },
  { ...message('demo-tool-next', 'toolResult', 'The alternate route is available.'), toolCallId: 'demo-tool-next' },
  message('demo-user-second', 'user', 'What if it rains?'),
  message('demo-second-answer', 'assistant', [
    { type: 'thinking', thinking: 'Compare the example conditions' }, { type: 'text', text: bodyText }
  ]),
  { ...message('demo-tool-three', 'toolResult', 'Museum is open'), toolCallId: 'demo-tool-three' },
  { ...message('demo-tool-four', 'toolResult', 'The bus is on schedule'), toolCallId: 'demo-tool-four' },
  message('demo-system', 'system', 'A synthetic system event'),
  message('demo-lifecycle', 'turn-lifecycle', []),
  message('demo-final', 'assistant', bodyText)
];

const records = {
  'agent-message.json': message(undefined, 'user', [{ type: 'text', text: 'A synthetic prompt' }], 0),
  'capture.viewport.json': { dataUrl: 'data:image/png;base64,' + syntheticPng.toString('base64') },
  'cli.browserProfiles.json': [{ profileId: profile, label: 'Demo profile', connected: true }],
  'cli.replRun.json': { content: attachments, elapsedMs: 1 },
  'cli.resolveBrowserBinding.json': binding,
  'health.json': { service: 'aside-daemon', version: '0.0.0-fake', ready: true, status: 'idle', runningSessionCount: 0 },
  'model-selection.json': model,
  'models.listAvailable.json': catalog,
  'projects.list.json': [],
  'sessions.childSessions.json': [{ ...singleChild, model: undefined }],
  'sessions.create.json': { id: 'demo-new-session' },
  'sessions.get.child.json': singleChild,
  'sessions.get.json': session(),
  'sessions.get.queued.json': { ...session(), queuedMessages: [message('demo-queued', 'user', bodyText, stamp + 2937)] },
  'sessions.get.running.json': session(true),
  'sessions.listPreviewItems.json': [{ ...top, unread: true }],
  'sessions.queue.json': {},
  'sessions.tabs.list.json': [tab],
  'sessions.tabs.resolveByTarget.json': tab,
  'sessions.turns.list.json': { transcriptRevision: 0, nextCursor: null, turns: [
    { id: 'demo-turn', startedAt: stamp + 383, finishedAt: stamp + 8489, status: 'completed', finalMessage: observations.at(-1) }
  ] },
  'sessions.turns.messages.json': { revision: 0, bodyVersion: 12, nextCursor: null, messages: observations },
  'settings.get.json': { defaultModel: { provider: 'claude-code', modelId: 'claude-opus-5-5', thinkingLevel: 'xhigh', speed: 'standard' },
    defaultPermissionMode: 'full-access' },
  'suspension.approval.json': {
    session: { ...reviewBase, activeTabTargetId: target, suspension: { id: approvalId, toolCallId: approvalCall, kind: 'approval',
      request: { scope: { type: 'file', mode: 'write', path: '/tmp/synthetic-route-note.txt' } } } },
    resolve: { ...approvalBase, response: { verdict: 'allow', always: false } },
    resolveDeny: { ...approvalBase, response: { verdict: 'deny', always: false } },
    reject: { ...approvalBase, error: 'Dismissed from aside-pocket' }
  },
  'suspension.question.json': {
    session: { ...reviewBase, suspension: { id: questionId, toolCallId: questionCall, kind: 'ask-user-question',
      request: { questions: [{ header: 'route', question: 'Pick one', options: [{ label: 'Alpha' }, { label: 'Beta' }] }] } } },
    resolve: { ...questionBase, response: { answers: [{ header: 'route', answer: 'Alpha' }] } },
    reject: { ...questionBase, error: 'Dismissed from aside-pocket' }
  }
};
for (const [name, value] of Object.entries(records)) await write(name, value);
const asEvent = (type, rest = {}) => ({ type, ...rest });
const events = [
  asEvent('agent_start'),
  asEvent('message_update',{ assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Check synthetic data' } }),
  asEvent('tool_execution_start',{ toolCallId: transcriptTool, toolName: 'fixture', args: { sample: true } }),
  asEvent('tool_execution_end',{ toolCallId: transcriptTool, result: 'Complete' }),
  ...Array.from({length: 208}, (_, i) => asEvent('message_update',{
    assistantMessageEvent: { type: 'text_delta', contentIndex: i % 2, delta: 'Sample ' + i }
  })),
  asEvent('message_end',{ message: observations.at(-1) }), asEvent('agent_end')
];
await lines('ws.agent-chat.jsonl', [{ op: 'ready' }, ...events.map((event, seq) => ({ op: 'event', seq, runId: 'demo-run', event }))]);
await lines('ws.event-bus.jsonl', [
  { op: 'hello' }, { op: 'event', name: 'session:updated', data: { sessionId: parent, session: top } },
  { op: 'event', name: 'session:status-changed', data: { sessionId: parent, from: 'idle', to: 'running' } }
]);
