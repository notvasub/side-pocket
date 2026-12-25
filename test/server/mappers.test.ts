import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  extractText,
  findRawQueuedMessage,
  mapChildSession,
  mapOptions,
  mapPreviewItem,
  mapPreviewItems,
  mapQueuedMessages,
  mapSessionDetail,
  mapSessionSummary,
  mapStatus,
  mapSuspension,
  mapTabs,
  tabRowIsOpen,
  toDaemonModelSelection,
  toDaemonSuspensionInput,
  toEpochMs
} from '../../src/server/daemon/mappers.js';
import type { SuspensionRequest } from '../../src/shared/types.js';
import { BadRequestError } from '../../src/server/errors.js';

const FIXTURES = fileURLToPath(new URL('../fixtures/daemon/', import.meta.url));

function fixture(name: string): any {
  return JSON.parse(readFileSync(join(FIXTURES, name), 'utf8'));
}

function withoutSessionFields(obj: Record<string, unknown>): Record<string, unknown> {
  const { accountId: _accountId, sessionId: _sessionId, ...rest } = obj;
  return rest;
}

const WEIRD_VALUES: unknown[] = [null, undefined, 42, 'str', {}, [], { status: 'weird' }, { id: 5 }];

describe('mapStatus / toEpochMs / extractText', () => {
  it('maps the six daemon statuses and falls back to unknown', () => {
    for (const s of ['idle', 'running', 'suspended', 'errored', 'interrupted', 'aborted']) {
      expect(mapStatus(s)).toBe(s);
    }
    expect(mapStatus('weird')).toBe('unknown');
    expect(mapStatus(null)).toBe('unknown');
    expect(mapStatus(42)).toBe('unknown');
    expect(mapStatus({ status: 'running' })).toBe('unknown');
  });

  it('normalizes seconds, ms, ISO strings and invalid values', () => {
    expect(toEpochMs(1704067200)).toBe(1704067200000);
    expect(toEpochMs(1704067200015)).toBe(1704067200015);
    expect(toEpochMs('2024-01-01T00:00:29.000Z')).toBe(Date.parse('2024-01-01T00:00:29.000Z'));
    expect(toEpochMs(null)).toBeNull();
    expect(toEpochMs({})).toBeNull();
    expect(toEpochMs('not a date')).toBeNull();
    expect(toEpochMs(Number.NaN)).toBeNull();
  });

  it('extracts text from strings and content arrays', () => {
    expect(extractText('hello')).toBe('hello');
    expect(
      extractText([
        { type: 'text', text: 'a' },
        { type: 'image', data: 'x' },
        { type: 'text', text: 'b' }
      ])
    ).toBe('ab');
    expect(extractText([])).toBe('');
    expect(extractText(null)).toBe('');
    expect(extractText({ type: 'text', text: 'x' })).toBe('');
  });
});

describe('session summaries and previews', () => {
  it('maps a wire session summary', () => {
    const raw = fixture('sessions.get.json');
    expect(mapSessionSummary(raw)).toEqual({
      id: 'demo-parent-id',
      parentId: null,
      title: 'Coastal waypoints',
      status: 'idle',
      modelLabel: 'claude-haiku-5-5',
      createdAt: Date.parse('2024-01-01T00:00:29.000Z'),
      updatedAt: Date.parse('2024-01-01T00:00:38.000Z'),
      // wire sessions carry no `unread`: derived from readAt (11:10:29) < updatedAt (11:10:38)
      unread: true,
      subagentCount: 1,
      archived: false
    });
  });

  it('derives unread for wire sessions and keeps the preview flag when present', () => {
    const base = { id: 'a', status: 'idle', updatedAt: '2026-12-21T11:00:00.000Z' };
    expect(mapSessionSummary({ ...base, readAt: '2026-12-21T11:00:00.000Z' })?.unread).toBe(false);
    expect(mapSessionSummary({ ...base, readAt: '2026-12-21T10:00:00.000Z' })?.unread).toBe(true);
    expect(mapSessionSummary({ ...base, readAt: null })?.unread).toBe(true);
    expect(mapSessionSummary({ ...base, readAt: '2026-12-21T10:00:00.000Z', unread: false })?.unread).toBe(false);
  });

  it('maps a preview item list and single preview item', () => {
    const raw = fixture('sessions.listPreviewItems.json');
    const summaries = mapPreviewItems(raw);
    expect(summaries).toHaveLength(raw.length);
    expect(summaries.length).toBeGreaterThan(0);
    for (const summary of summaries) {
      expect(typeof summary.id).toBe('string');
      expect(summary.id.length).toBeGreaterThan(0);
      expect(summary.parentId).toBeNull();
      expect(summary.subagentCount).toBe(0);
    }
    expect(summaries[0]).toMatchObject({
      id: 'demo-parent-id',
      title: 'Coastal waypoints',
      status: 'idle',
      modelLabel: 'claude-haiku-5-5',
      unread: true,
      archived: false
    });
    expect(mapPreviewItem(raw[0])).toEqual(summaries[0]);
    expect(mapPreviewItems({ items: raw })).toEqual(summaries);
    expect(mapPreviewItems({ sessions: raw })).toEqual(summaries);
    expect(mapPreviewItems([null, 42, ...raw])).toEqual(summaries);
  });

  it('maps title fallbacks, archived and missing fields', () => {
    expect(mapSessionSummary({ id: 's1' })).toMatchObject({
      id: 's1',
      parentId: null,
      title: 'Untitled',
      status: 'unknown',
      modelLabel: null,
      createdAt: 0,
      updatedAt: 0,
      unread: false,
      subagentCount: 0,
      archived: false
    });
    expect(mapSessionSummary({ id: 's1', title: '', archivedAt: '2026-01-01T00:00:00Z' })).toMatchObject({
      title: 'Untitled',
      archived: true
    });
    expect(mapSessionSummary({ id: 's1', archivedAt: null })).toMatchObject({ archived: false });
    expect(mapSessionSummary(null)).toBeNull();
    expect(mapSessionSummary({})).toBeNull();
  });
});

describe('session detail', () => {
  it('maps idle and running details', () => {
    const idle = mapSessionDetail(fixture('sessions.get.json'));
    expect(idle).not.toBeNull();
    expect(idle).toMatchObject({
      id: 'demo-parent-id',
      status: 'idle',
      permissionMode: 'full-access',
      queued: [],
      steering: [],
      suspension: null,
      browser: null,
      subagents: [
        {
          id: 'demo-child-id',
          parentId: 'demo-parent-id',
          description: 'Check sample waypoints',
          modelLabel: 'claude-haiku-5-5',
          status: 'idle',
          isRunning: false,
          isBackground: true,
          updatedAt: null
        }
      ]
    });

    const running = mapSessionDetail(fixture('sessions.get.running.json'));
    expect(running).not.toBeNull();
    expect(running).toMatchObject({
      status: 'running',
      updatedAt: Date.parse('2024-01-01T00:00:31.000Z'),
      subagents: [
        {
          id: 'demo-child-id',
          status: 'running',
          isRunning: true,
          isBackground: true
        }
      ]
    });
  });

  it('maps queued messages and finds the raw queued object', () => {
    const raw = fixture('sessions.get.queued.json');
    const detail = mapSessionDetail(raw);
    expect(detail?.queued).toEqual([{ timestamp: 1704067202937, text: 'A synthetic route note' }]);
    expect(detail?.steering).toEqual([]);
    const found = findRawQueuedMessage(raw, 1704067202937);
    expect(found).toEqual(raw.queuedMessages[0]);
    expect(found).toBe(raw.queuedMessages[0]);
    expect(findRawQueuedMessage(raw, 1)).toBeNull();
    expect(findRawQueuedMessage(raw, 1704067202938)).toBeNull();
    expect(findRawQueuedMessage(null, 1704067202937)).toBeNull();
    expect(
      mapQueuedMessages([
        { role: 'user', content: 'plain text', timestamp: 100 },
        { role: 'user', content: [{ type: 'text', text: 'parts' }], timestamp: 200 },
        { role: 'user', content: 'bad' }
      ])
    ).toEqual([
      { timestamp: 100, text: 'plain text' },
      { timestamp: 200, text: 'parts' }
    ]);
  });

  it('maps suspended details with suspension and browser binding', () => {
    const approval = fixture('suspension.approval.json');
    const approvalDetail = mapSessionDetail(approval.session);
    expect(approvalDetail).not.toBeNull();
    expect(approvalDetail).toMatchObject({
      status: 'suspended',
      permissionMode: 'guard',
      suspension: {
        kind: 'approval',
        toolCallId: 'demo-approval-tool',
        suspensionId: 'park:demo-approval-tool:0',
        title: 'Allow this action?',
        detail: 'write: /tmp/synthetic-route-note.txt'
      },
      browser: {
        profileId: 'demo-profile-id',
        incognito: false,
        activeTargetId: 'demo-browser-tab'
      }
    });
    expect(approvalDetail?.suspension).not.toHaveProperty('requestId');

    const question = fixture('suspension.question.json');
    const questionDetail = mapSessionDetail(question.session);
    expect(questionDetail).not.toBeNull();
    expect(questionDetail).toMatchObject({
      status: 'suspended',
      permissionMode: 'guard',
      suspension: {
        kind: 'question',
        toolCallId: 'demo-question-tool',
        suspensionId: 'ask:demo-question-tool:0',
        question: 'Pick one',
        options: [
          { id: '0', label: 'Alpha' },
          { id: '1', label: 'Beta' }
        ],
        multiSelect: false,
        allowFreeText: true
      },
      browser: {
        profileId: 'demo-profile-id',
        incognito: false,
        activeTargetId: null
      }
    });
  });

  it('maps unknown permission modes to null and incognito bindings', () => {
    const detail = mapSessionDetail({
      id: 's1',
      permissionMode: 'weird',
      incognito: true,
      browserBinding: { profileId: 'p1', browserMode: 'default' },
      activeTabTargetId: 't1'
    });
    expect(detail?.permissionMode).toBeNull();
    expect(detail?.browser).toEqual({ profileId: 'p1', incognito: true, activeTargetId: 't1' });
    const detail2 = mapSessionDetail({
      id: 's2',
      browserBinding: { profileId: 'p2', browserMode: 'incognito' }
    });
    expect(detail2?.browser).toEqual({ profileId: 'p2', incognito: true, activeTargetId: null });
    expect(mapSessionDetail(null)).toBeNull();
    expect(mapSessionDetail({})).toBeNull();
  });
});

describe('mapSuspension', () => {
  it('maps approval scopes and question options', () => {
    expect(
      mapSuspension({
        id: 's',
        kind: 'approval',
        toolCallId: 'tc',
        request: { scope: { type: 'file', path: '/tmp/x', mode: 'write', removes: true } }
      })
    ).toEqual({
      kind: 'approval',
      toolCallId: 'tc',
      suspensionId: 's',
      title: 'Allow this action?',
      detail: 'remove: /tmp/x'
    });

    const scopes: Array<[unknown, string | null]> = [
      [{ type: 'file', path: '/a', mode: 'read' }, 'read: /a'],
      [{ type: 'tool', tool: 'bash' }, 'Tool: bash'],
      [{ type: 'browser', action: 'click' }, 'Browser: click'],
      [{ type: 'browser', action: 'open', url: 'https://example.com' }, 'Browser: open https://example.com'],
      [{ type: 'network', url: 'https://example.com' }, 'Network: https://example.com'],
      [{ type: 'mystery' }, null],
      [undefined, null]
    ];
    for (const [scope, detail] of scopes) {
      const mapped = mapSuspension({
        kind: 'approval',
        toolCallId: 'tc',
        request: { scope }
      });
      expect(mapped).toEqual({
        kind: 'approval',
        toolCallId: 'tc',
        title: 'Allow this action?',
        detail
      });
    }

    // computer access can only be approved on the Mac (cli credential may only deny)
    expect(
      mapSuspension({ kind: 'approval', toolCallId: 'tc', request: { scope: { type: 'computer', app: { name: 'Safari' }, actions: [] } } })
    ).toEqual({ kind: 'other', toolCallId: 'tc', summary: 'Computer: Safari needs approval on your Mac' });

    // and the resolve path refuses them server-side too (defence in depth)
    const multiRaw = {
      suspension: {
        id: 'm1',
        kind: 'ask-user-question',
        toolCallId: 'tc',
        request: { questions: [{ question: 'A?', header: 'a', options: [{ label: 'x' }] }, { question: 'B?', header: 'b', options: [] }] }
      }
    };
    expect(() =>
      toDaemonSuspensionInput({ action: 'resolve', toolCallId: 'tc', response: { kind: 'question', optionIds: ['0'] } }, multiRaw)
    ).toThrow(BadRequestError);
    expect(
      toDaemonSuspensionInput({ action: 'reject', toolCallId: 'tc', error: 'Dismissed from aside-pocket' }, multiRaw)
    ).toMatchObject({ error: 'Dismissed from aside-pocket' });
    const computerRaw = {
      suspension: { id: 'c1', kind: 'approval', toolCallId: 'tc', request: { scope: { type: 'computer', app: { name: 'Safari' } } } }
    };
    expect(() =>
      toDaemonSuspensionInput({ action: 'resolve', toolCallId: 'tc', response: { kind: 'approval', approved: true } }, computerRaw)
    ).toThrow(BadRequestError);
    expect(
      toDaemonSuspensionInput({ action: 'resolve', toolCallId: 'tc', response: { kind: 'approval', approved: false } }, computerRaw)
    ).toMatchObject({ response: { verdict: 'deny', always: false } });

    // multi-question requests are not answered partially from the phone
    const multi = mapSuspension({
      kind: 'ask-user-question',
      toolCallId: 'tc',
      request: { questions: [{ question: 'A?', header: 'a', options: [] }, { question: 'B?', header: 'b', options: [] }] }
    });
    expect(multi).toMatchObject({ kind: 'other', toolCallId: 'tc' });

    expect(
      mapSuspension({
        id: 'q1',
        kind: 'ask-user-question',
        toolCallId: 'tc',
        requestId: 'req-1',
        request: {
          questions: [
            {
              question: 'Which?',
              header: 'hdr',
              multiple: true,
              options: [{ label: 'One' }, { label: 'Two' }]
            }
          ]
        }
      })
    ).toEqual({
      kind: 'question',
      toolCallId: 'tc',
      suspensionId: 'q1',
      requestId: 'req-1',
      question: 'Which?',
      options: [
        { id: '0', label: 'One' },
        { id: '1', label: 'Two' }
      ],
      multiSelect: true,
      allowFreeText: true
    });
  });

  it('maps other kinds and rejects answered suspensions', () => {
    expect(
      mapSuspension({
        id: 'o1',
        kind: 'action-confirmation',
        toolCallId: 'tc',
        request: { title: 'Confirm it', message: 'details', artifact: {} }
      })
    ).toEqual({
      kind: 'other',
      toolCallId: 'tc',
      suspensionId: 'o1',
      summary: 'Confirm it'
    });
    expect(
      mapSuspension({
        kind: 'secure-form',
        toolCallId: 'tc2',
        request: { message: 'Fill this' }
      })
    ).toEqual({ kind: 'other', toolCallId: 'tc2', summary: 'Fill this' });
    expect(
      mapSuspension({ kind: 'secure-form', toolCallId: 'tc2', request: {} })
    ).toEqual({ kind: 'other', toolCallId: 'tc2', summary: 'secure-form' });

    const answered = {
      ...fixture('suspension.approval.json').session.suspension,
      response: { verdict: 'allow', always: false }
    };
    expect(mapSuspension(answered)).toBeNull();
    expect(mapSuspension({ ...answered, response: undefined, error: 'nope' })).toBeNull();
    expect(mapSuspension(null)).toBeNull();
    expect(mapSuspension({ kind: 'approval' })).toBeNull();
  });
});

describe('subagent children', () => {
  it('maps child sessions from get and childSessions fixtures', () => {
    const child = mapChildSession(fixture('sessions.get.child.json'));
    expect(child).toEqual({
      id: 'demo-child-id',
      parentId: 'demo-parent-id',
      description: 'Check sample waypoints',
      modelLabel: 'claude-haiku-5-5',
      status: 'idle',
      isRunning: false,
      isBackground: false,
      updatedAt: Date.parse('2024-01-01T00:00:33.000Z')
    });
    const rows = fixture('sessions.childSessions.json');
    expect(rows.map((row: unknown) => mapChildSession(row))).toEqual([
      { ...child, modelLabel: null }
    ]);
  });

  it('strips only a leading Subagent prefix and falls back to title', () => {
    const base = {
      id: 'c1',
      parentId: 'p1',
      status: 'running',
      updatedAt: '2024-01-01T00:00:33.000Z'
    };
    expect(
      mapChildSession({ ...base, title: 'T', trigger: { type: 'subagent', label: 'Subagent: Task' } })
    ).toMatchObject({ description: 'Task', isRunning: true, status: 'running' });
    expect(
      mapChildSession({ ...base, title: 'T', trigger: { type: 'subagent', label: 'Plain label' } })
    ).toMatchObject({ description: 'Plain label' });
    expect(mapChildSession({ ...base, title: 'Title', trigger: { type: 'subagent' } })).toMatchObject({
      description: 'Title'
    });
    expect(mapChildSession({ ...base, title: 'Title' })).toMatchObject({ description: 'Title' });
    expect(mapChildSession(null)).toBeNull();
    expect(mapChildSession({ id: 'c1' })).toBeNull();
  });
});

describe('tabs', () => {
  it('maps tab rows and marks the active one', () => {
    const rows = fixture('sessions.tabs.list.json');
    const active = 'demo-browser-tab';
    expect(mapTabs(rows, active)).toEqual([
      {
        targetId: 'demo-browser-tab',
        sessionId: 'demo-review-id',
        url: 'https://example.com',
        title: '',
        ownership: 'owned',
        isActive: true
      }
    ]);
    expect(mapTabs(rows, null)[0]?.isActive).toBe(false);
    expect(
      mapTabs(
        [
          { sessionId: 's', url: 'u' },
          { targetId: 't2', sessionId: 's', ownership: undefined, data: null },
          { targetId: 't3', sessionId: 's', url: undefined, data: { title: 'T3' } }
        ],
        't2'
      )
    ).toEqual([
      {
        targetId: 't2',
        sessionId: 's',
        url: '',
        title: null,
        ownership: 'unknown',
        isActive: true
      },
      {
        targetId: 't3',
        sessionId: 's',
        url: '',
        title: 'T3',
        ownership: 'unknown',
        isActive: false
      }
    ]);
  });

  it('treats any row with a targetId as open', () => {
    const row = fixture('sessions.tabs.list.json')[0];
    expect(tabRowIsOpen(row)).toBe(true);
    expect(tabRowIsOpen({ targetId: 'x' })).toBe(true);
    expect(tabRowIsOpen(null)).toBe(false);
    expect(tabRowIsOpen({})).toBe(false);
    expect(tabRowIsOpen({ targetId: '' })).toBe(false);
  });
});

describe('mapOptions', () => {
  it('maps the options fixtures', () => {
    const modelsRaw = fixture('models.listAvailable.json');
    const profilesRaw = fixture('cli.browserProfiles.json');
    const projectsRaw = fixture('projects.list.json');
    const settings = fixture('settings.get.json');
    const options = mapOptions({
      models: modelsRaw,
      profiles: profilesRaw,
      projects: projectsRaw,
      settings
    });

    expect(options.models).toHaveLength(modelsRaw.length);
    const ids = options.models.map((m) => m.id);
    expect(new Set(ids).size).toBe(modelsRaw.length);
    expect(ids).toContain('claude-code/claude-haiku-5-5');
    expect(ids).toContain('opencode-go/claude-haiku-5-5');

    const haiku = options.models.find((m) => m.id === 'claude-code/claude-haiku-5-5');
    const haikuRow = modelsRaw.find(
      (r: any) => r.provider === 'claude-code' && r.id === 'claude-haiku-5-5'
    );
    expect(haiku).toEqual({
      id: 'claude-code/claude-haiku-5-5',
      label: 'Claude Haiku 5.5 · claude-code',
      efforts: haikuRow.availableThinkingLevels,
      isDefault: false
    });

    const defaults = options.models.filter((m) => m.isDefault);
    expect(defaults).toHaveLength(1);
    expect(defaults[0]?.id).toBe('claude-code/claude-opus-5-5');

    expect(options.profiles).toEqual([
      {
        id: 'demo-profile-id',
        label: 'Demo profile',
        connected: true
      }
    ]);
    expect(options.projects).toEqual([]);
    expect(options.defaults).toEqual({
      modelId: 'claude-code/claude-opus-5-5',
      effort: 'xhigh',
      permissionMode: 'full-access',
      profileId: 'demo-profile-id'
    });
  });

  it('handles defaults fallbacks and project rows', () => {
    const options = mapOptions({
      models: [
        { id: 'm1', name: 'M1', provider: 'p1', availableThinkingLevels: ['low', 2, 'high'] },
        { id: 'm2', name: 'M2' },
        { id: 5, name: 'bad' }
      ],
      profiles: [
        { profileId: 'p-dis', label: 'Disconnected', connected: false },
        { profileId: 'p-con', label: 'Connected', connected: true }
      ],
      projects: [
        { id: 7, name: 'Alpha' },
        { id: 'p2', title: 'Beta' },
        { id: 'p3' }
      ],
      settings: { defaultModel: null, defaultPermissionMode: 'bogus' }
    });

    expect(options.models).toEqual([
      { id: 'p1/m1', label: 'M1 · p1', efforts: ['low', 'high'], isDefault: false },
      { id: '/m2', label: 'M2 · ', efforts: [], isDefault: false }
    ]);
    expect(options.defaults).toEqual({
      modelId: null,
      effort: null,
      permissionMode: 'guard',
      profileId: 'p-con'
    });
    expect(options.projects).toEqual([
      { id: '7', name: 'Alpha' },
      { id: 'p2', name: 'Beta' },
      { id: 'p3', name: 'p3' }
    ]);

    const noConnected = mapOptions({
      models: [],
      profiles: [
        { profileId: 'p1', label: 'One', connected: false },
        { profileId: 'p2', label: 'Two' }
      ],
      projects: [],
      settings: {}
    });
    expect(noConnected.profiles).toEqual([
      { id: 'p1', label: 'One', connected: false },
      { id: 'p2', label: 'Two', connected: false }
    ]);
    expect(noConnected.defaults).toEqual({
      modelId: null,
      effort: null,
      permissionMode: 'guard',
      profileId: 'p1'
    });

    expect(mapOptions({ models: null, profiles: null, projects: null, settings: null })).toEqual({
      models: [],
      profiles: [],
      projects: [],
      defaults: { modelId: null, effort: null, permissionMode: 'guard', profileId: null }
    });
  });
});

describe('toDaemonModelSelection', () => {
  it('matches the model-selection fixture', () => {
    const expected = fixture('model-selection.json');
    expect(toDaemonModelSelection('claude-code/claude-haiku-5-5', 'low')).toEqual(expected);
  });

  it('defaults effort to medium and splits on the first slash', () => {
    expect(toDaemonModelSelection('opencode-go/claude-haiku-5-5')).toEqual({
      provider: 'opencode-go',
      modelId: 'claude-haiku-5-5',
      thinkingLevel: 'medium',
      speed: 'standard'
    });
    expect(toDaemonModelSelection('a/b/c', 'high')).toEqual({
      provider: 'a',
      modelId: 'b/c',
      thinkingLevel: 'high',
      speed: 'standard'
    });
  });

  it('throws BadRequestError without a provider/model split', () => {
    expect(() => toDaemonModelSelection('claude-haiku-5-5')).toThrow(BadRequestError);
    expect(() => toDaemonModelSelection('claude-haiku-5-5')).toThrow('Unknown model id');
    expect(() => toDaemonModelSelection('/model')).toThrow(BadRequestError);
    expect(() => toDaemonModelSelection('provider/')).toThrow(BadRequestError);
  });
});

describe('toDaemonSuspensionInput', () => {
  const approval = fixture('suspension.approval.json');
  const question = fixture('suspension.question.json');

  it('matches the approval resolve, resolveDeny and reject fixtures', () => {
    const toolCallId = approval.session.suspension.toolCallId;
    const suspensionId = approval.session.suspension.id;

    expect(
      toDaemonSuspensionInput(
        { action: 'resolve', toolCallId, suspensionId, response: { kind: 'approval', approved: true } },
        approval.session
      )
    ).toEqual(withoutSessionFields(approval.resolve));

    expect(
      toDaemonSuspensionInput(
        { action: 'resolve', toolCallId, suspensionId, response: { kind: 'approval', approved: false } },
        approval.session
      )
    ).toEqual(withoutSessionFields(approval.resolveDeny));

    expect(
      toDaemonSuspensionInput(
        { action: 'reject', toolCallId, suspensionId, error: 'Dismissed from aside-pocket' },
        approval.session
      )
    ).toEqual(withoutSessionFields(approval.reject));
  });

  it('matches the question resolve fixture and option/text handling', () => {
    const toolCallId = question.session.suspension.toolCallId;
    const suspensionId = question.session.suspension.id;

    expect(
      toDaemonSuspensionInput(
        { action: 'resolve', toolCallId, suspensionId, response: { kind: 'question', optionIds: ['0'] } },
        question.session
      )
    ).toEqual(withoutSessionFields(question.resolve));

    expect(
      toDaemonSuspensionInput(
        { action: 'resolve', toolCallId, response: { kind: 'question', optionIds: ['1'] } },
        question.session
      )
    ).toEqual({
      toolCallId,
      suspensionId,
      response: { answers: [{ header: 'route', answer: 'Beta' }] }
    });

    expect(
      toDaemonSuspensionInput(
        { action: 'resolve', toolCallId, response: { kind: 'question', text: 'custom reply' } },
        question.session
      )
    ).toEqual({
      toolCallId,
      suspensionId,
      response: {
        answers: [{ header: 'route', answer: 'custom reply', writtenText: 'custom reply' }]
      }
    });

    expect(
      toDaemonSuspensionInput(
        {
          action: 'resolve',
          toolCallId,
          response: { kind: 'question', text: '  ', optionIds: ['1'] }
        },
        question.session
      )
    ).toEqual({
      toolCallId,
      suspensionId,
      response: { answers: [{ header: 'route', answer: 'Beta' }] }
    });

    expect(
      toDaemonSuspensionInput(
        {
          action: 'resolve',
          toolCallId,
          response: { kind: 'question', text: 'typed', optionIds: ['0'] }
        },
        question.session
      )
    ).toEqual({
      toolCallId,
      suspensionId,
      response: { answers: [{ header: 'route', answer: 'typed', writtenText: 'typed' }] }
    });

    expect(
      toDaemonSuspensionInput(
        {
          action: 'reject',
          toolCallId,
          suspensionId,
          error: 'Dismissed from aside-pocket'
        },
        question.session
      )
    ).toEqual(withoutSessionFields(question.reject));
  });

  it('passes through requestId and joins multiple options', () => {
    const session = {
      suspension: {
        id: 'ask:tc:0',
        kind: 'ask-user-question',
        toolCallId: 'tc',
        requestId: 'req-9',
        request: {
          questions: [
            {
              header: 'hdr',
              question: 'Pick',
              multiple: true,
              options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }]
            }
          ]
        }
      }
    };
    expect(
      toDaemonSuspensionInput(
        { action: 'resolve', toolCallId: 'tc', response: { kind: 'question', optionIds: ['0', '2'] } },
        session
      )
    ).toEqual({
      toolCallId: 'tc',
      suspensionId: 'ask:tc:0',
      requestId: 'req-9',
      response: { answers: [{ header: 'hdr', answer: 'A, C' }] }
    });
  });

  it('allows reject for other daemon kinds but rejects resolve', () => {
    const session = {
      suspension: {
        id: 'other:tc:0',
        kind: 'action-confirmation',
        toolCallId: 'tc',
        request: { title: 'Confirm', message: 'msg' }
      }
    };
    expect(
      toDaemonSuspensionInput(
        { action: 'reject', toolCallId: 'tc', error: 'Dismissed from aside-pocket' },
        session
      )
    ).toEqual({
      toolCallId: 'tc',
      suspensionId: 'other:tc:0',
      error: 'Dismissed from aside-pocket'
    });
    expect(() =>
      toDaemonSuspensionInput(
        { action: 'resolve', toolCallId: 'tc', response: { kind: 'approval', approved: true } },
        session
      )
    ).toThrow(BadRequestError);
    expect(() =>
      toDaemonSuspensionInput(
        { action: 'resolve', toolCallId: 'tc', response: { kind: 'question', optionIds: ['0'] } },
        session
      )
    ).toThrow(BadRequestError);
  });

  it('throws BadRequestError for missing or mismatched suspensions and answers', () => {
    const toolCallId = question.session.suspension.toolCallId;
    const suspensionId = question.session.suspension.id;
    const resolve = (overrides: Record<string, unknown>, raw: unknown = question.session) =>
      toDaemonSuspensionInput(
        {
          action: 'resolve',
          toolCallId,
          suspensionId,
          response: { kind: 'question', optionIds: ['0'] },
          ...overrides
        } as SuspensionRequest,
        raw
      );

    expect(() => resolve({}, null)).toThrow(BadRequestError);
    expect(() => resolve({}, {})).toThrow(BadRequestError);
    expect(() => resolve({}, { suspension: null })).toThrow(BadRequestError);
    expect(() => resolve({ toolCallId: 'other' })).toThrow('Suspension tool call does not match');
    expect(() => resolve({ suspensionId: 'other' })).toThrow('Suspension id does not match');
    expect(() =>
      resolve({ response: { kind: 'approval', approved: true } })
    ).toThrow(BadRequestError);
    expect(() =>
      toDaemonSuspensionInput(
        { action: 'resolve', toolCallId: 'tc', response: { kind: 'question', optionIds: ['0'] } },
        approval.session
      )
    ).toThrow(BadRequestError);
    expect(() => resolve({ response: undefined })).toThrow(BadRequestError);
    expect(() => resolve({ response: { kind: 'question' } })).toThrow(BadRequestError);
    expect(() =>
      resolve({ response: { kind: 'question', text: '   ', optionIds: ['9'] } })
    ).toThrow(BadRequestError);
    expect(() =>
      resolve({ response: { kind: 'question', optionIds: ['abc'] } })
    ).toThrow(BadRequestError);
    expect(() =>
      resolve({ response: { kind: 'question', text: '', optionIds: [] } })
    ).toThrow(BadRequestError);
  });
});

describe('never-throw mappers', () => {
  it('returns safe fallbacks for weird inputs', () => {
    for (const value of WEIRD_VALUES) {
      expect(mapStatus(value)).toBe('unknown');
      expect(() => toEpochMs(value)).not.toThrow();
      expect(typeof extractText(value)).toBe('string');
      expect(() => mapSessionSummary(value)).not.toThrow();
      expect(mapPreviewItem(value)).toBeNull();
      expect(mapPreviewItems(value)).toEqual([]);
      expect(() => mapQueuedMessages(value)).not.toThrow();
      expect(Array.isArray(mapQueuedMessages(value))).toBe(true);
      expect(findRawQueuedMessage(value, 1)).toBeNull();
      expect(mapSuspension(value)).toBeNull();
      expect(mapSessionDetail(value)).toBeNull();
      expect(mapChildSession(value)).toBeNull();
      expect(mapTabs(value, null)).toEqual([]);
      expect(typeof tabRowIsOpen(value)).toBe('boolean');
      const options = mapOptions({
        models: value,
        profiles: value,
        projects: value,
        settings: value
      });
      expect(options.models).toEqual([]);
      expect(options.profiles).toEqual([]);
      expect(options.projects).toEqual([]);
      expect(options.defaults).toEqual({
        modelId: null,
        effort: null,
        permissionMode: 'guard',
        profileId: null
      });
    }
    expect(mapPreviewItem(null)).toBeNull();
    expect(mapPreviewItems(null)).toEqual([]);
  });
});
