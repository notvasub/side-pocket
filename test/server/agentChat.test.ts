import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AgentChat,
  buildAgentMessage,
  ChatCommandError,
  type AgentChatOptions,
  type RawChatEvent
} from '../../src/server/daemon/agentChat.js';
import { DaemonSocket } from '../../src/server/daemon/socket.js';
import { FakeDaemon } from '../support/fakeDaemon.js';

const PATH = '/agents/chat/s1';

async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const ev = (runId: string, seq: number, type = 'message_update') => ({
  op: 'event',
  protocolVersion: 1,
  runId,
  seq,
  event: { type }
});

describe('buildAgentMessage', () => {
  it('matches the fixture except the timestamp value', () => {
    const fixture = JSON.parse(
      readFileSync(new URL('../fixtures/daemon/agent-message.json', import.meta.url), 'utf8')
    ) as Record<string, unknown>;
    const built = buildAgentMessage('A synthetic prompt') as Record<string, unknown>;
    expect(typeof built.timestamp).toBe('number');
    expect({ ...built, timestamp: 0 }).toEqual({ ...fixture, timestamp: 0 });
  });
});

describe('AgentChat', () => {
  let fake: FakeDaemon;
  let chat: AgentChat | undefined;

  beforeEach(async () => {
    fake = await FakeDaemon.start();
  });

  afterEach(async () => {
    chat?.close();
    chat = undefined;
    await fake.close();
  });

  const make = (extra: Partial<AgentChatOptions> = {}) =>
    new AgentChat({
      baseUrl: fake.url,
      sessionId: 's1',
      accountId: 0,
      tokens: {
        wsProtocol: async () => 'aside.daemon.auth.' + fake.token,
        invalidate: () => {}
      },
      createSocket: (o) => new DaemonSocket({ ...o, minBackoffMs: 20, maxBackoffMs: 80 }),
      ...extra
    });

  it('sends open and receives ready', async () => {
    chat = make();
    let ready: { running: boolean } | undefined;
    chat.onReady((info) => {
      ready = info;
    });
    chat.start();
    await waitFor(() => ready !== undefined);
    expect(ready).toEqual({ running: false });
    expect(fake.connections[0]?.path).toBe(PATH);
    expect(fake.connections[0]?.query.get('accountId')).toBe('0');
    expect(fake.connections[0]?.query.get('client')).toBe('cli');
    expect(fake.connections[0]?.query.has('runId')).toBe(false);
    expect(fake.connections[0]?.received[0]).toEqual({ op: 'open' });
  });

  it('delivers events in order, ignores ping and unknown ops', async () => {
    chat = make();
    const got: RawChatEvent[] = [];
    chat.onEvent((e) => got.push(e));
    let ready = false;
    chat.onReady(() => {
      ready = true;
    });
    chat.start();
    await waitFor(() => ready);
    fake.push(PATH, { op: 'ping' });
    fake.push(PATH, { op: 'mystery' });
    for (let i = 1; i <= 3; i++) fake.push(PATH, ev('r1', i));
    await waitFor(() => got.length === 3);
    expect(got.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(got[0]?.event.type).toBe('message_update');
    expect(chat.lastPosition).toEqual({ runId: 'r1', seq: 3 });
  });

  it('resumes with runId and afterSeq after a drop', async () => {
    chat = make();
    const got: RawChatEvent[] = [];
    chat.onEvent((e) => got.push(e));
    chat.start();
    await waitFor(() => fake.openSockets(PATH) === 1);
    await waitFor(() => fake.connections[0]?.received.length === 1);
    fake.push(PATH, ev('r1', 1));
    fake.push(PATH, ev('r1', 2));
    await waitFor(() => got.length === 2);
    fake.dropSockets(PATH);
    await waitFor(() => fake.connections.length === 2);
    const q = fake.connections[1]!.query;
    expect(q.get('runId')).toBe('r1');
    expect(q.get('afterSeq')).toBe('2');
    await waitFor(() => fake.connections[1]!.received.length === 1);
    expect(fake.connections[1]!.received[0]).toEqual({ op: 'open' });
  });

  it('drops duplicate seq and flags a seq jump once', async () => {
    chat = make();
    const got: RawChatEvent[] = [];
    let gaps = 0;
    chat.onEvent((e) => got.push(e));
    chat.onGap(() => {
      gaps++;
    });
    let ready = false;
    chat.onReady(() => {
      ready = true;
    });
    chat.start();
    await waitFor(() => ready);
    fake.push(PATH, ev('r1', 1));
    fake.push(PATH, ev('r1', 2));
    fake.push(PATH, ev('r1', 2)); // replay
    fake.push(PATH, ev('r1', 1)); // replay
    fake.push(PATH, ev('r1', 5)); // gap
    fake.push(PATH, ev('r1', 6));
    fake.push(PATH, ev('r2', 1)); // new run, no gap
    await waitFor(() => got.length === 5);
    expect(got.map((e) => `${e.runId}:${e.seq}`)).toEqual(['r1:1', 'r1:2', 'r1:5', 'r1:6', 'r2:1']);
    expect(gaps).toBe(1);
  });

  it('treats an error without commandId mentioning resync as a gap', async () => {
    chat = make();
    let gaps = 0;
    chat.onGap(() => {
      gaps++;
    });
    let ready = false;
    chat.onReady(() => {
      ready = true;
    });
    chat.start();
    await waitFor(() => ready);
    fake.push(PATH, { op: 'error', protocolVersion: 1, message: 'Reload session to resync' });
    fake.push(PATH, { op: 'error', protocolVersion: 1, message: 'something else' });
    await waitFor(() => gaps === 1);
    await new Promise((r) => setTimeout(r, 50));
    expect(gaps).toBe(1);
  });

  it('forces a fresh upstream connection without runId/afterSeq after a resync error', async () => {
    fake.ackCommands = false;
    chat = make({ commandTimeoutMs: 5000 });
    const got: RawChatEvent[] = [];
    let gaps = 0;
    let readies = 0;
    chat.onEvent((e) => got.push(e));
    chat.onGap(() => {
      gaps++;
    });
    chat.onReady(() => {
      readies++;
    });
    chat.start();
    await waitFor(() => readies === 1);
    fake.push(PATH, ev('r1', 1));
    fake.push(PATH, ev('r1', 2));
    await waitFor(() => got.length === 2);
    expect(chat.lastPosition).toEqual({ runId: 'r1', seq: 2 });

    const p = chat.send({ type: 'prompt', text: 'pending' });
    await waitFor(() => fake.connections[0]!.received.length === 2);
    const first = fake.connections[0]!.received[1] as { commandId: string };
    fake.ackCommands = true;

    fake.push(PATH, { op: 'error', protocolVersion: 1, message: 'Reload session to resync' });
    await waitFor(() => fake.connections.length === 2);
    expect(gaps).toBe(1);
    expect(chat.lastPosition).toBeNull();
    const q = fake.connections[1]!.query;
    expect(q.has('runId')).toBe(false);
    expect(q.has('afterSeq')).toBe(false);

    const res = await p;
    expect(res.commandId).toBe(first.commandId);
    await waitFor(() => readies === 2);
    expect(
      fake.connections[1]!.received.some((m) => (m as { commandId?: string }).commandId === first.commandId)
    ).toBe(true);

    // listeners survive the switch
    fake.push(PATH, ev('r2', 1));
    await waitFor(() => got.length === 3);
    expect(got[2]).toMatchObject({ runId: 'r2', seq: 1 });
    // a later drop reconnects with the new cursor, not the rejected one
    fake.dropSockets(PATH);
    await waitFor(() => fake.connections.length === 3);
    expect(fake.connections[2]!.query.get('runId')).toBe('r2');
  });

  it('a command-scoped error carrying the resync marker also rejects the command and reconnects without the cursor', async () => {
    chat = make();
    let readies = 0;
    let gaps = 0;
    chat.onReady(() => {
      readies++;
    });
    chat.onGap(() => {
      gaps++;
    });
    chat.start();
    await waitFor(() => readies === 1);
    fake.push(PATH, ev('r1', 1));
    await waitFor(() => chat!.lastPosition !== null);
    fake.ackCommands = false;
    const p = chat.send({ type: 'prompt', text: 'x' });
    await waitFor(() => fake.connections[0]!.received.length === 2);
    const cmd = fake.connections[0]!.received[1] as { commandId: string };
    fake.push(PATH, { op: 'error', protocolVersion: 1, commandId: cmd.commandId, message: 'Reload session to resync' });
    await expect(p).rejects.toMatchObject({ code: 'daemon_error' });
    await waitFor(() => fake.connections.length === 2);
    expect(gaps).toBe(1);
    expect(chat.lastPosition).toBeNull();
    expect(fake.connections[1]!.query.has('runId')).toBe(false);
  });

  it('resolves send on ack and sends the exact command envelope', async () => {
    chat = make();
    let ready = false;
    chat.onReady(() => {
      ready = true;
    });
    chat.start();
    await waitFor(() => ready);
    const res = await chat.send({ type: 'prompt', text: 'hi' });
    expect(res.commandId.startsWith('ap-')).toBe(true);
    expect(res.duplicate).toBe(false);
    const sent = fake.connections[0]!.received[1] as Record<string, unknown>;
    expect(sent.op).toBe('command');
    expect(sent.protocolVersion).toBe(1);
    expect(sent.commandId).toBe(res.commandId);
    const command = sent.command as { type: string; message: Record<string, unknown> };
    expect(command.type).toBe('prompt');
    expect(typeof command.message.timestamp).toBe('number');
    expect({ ...command.message, timestamp: 0 }).toEqual({
      ...(buildAgentMessage('hi') as Record<string, unknown>),
      timestamp: 0
    });
  });

  it('sends interrupt and continue without a message', async () => {
    chat = make();
    let ready = false;
    chat.onReady(() => {
      ready = true;
    });
    chat.start();
    await waitFor(() => ready);
    await chat.send({ type: 'interrupt' });
    await chat.send({ type: 'continue' });
    const cmds = fake.connections[0]!.received.slice(1).map((m) => (m as { command: unknown }).command);
    expect(cmds).toEqual([{ type: 'interrupt' }, { type: 'continue' }]);
  });

  it('rejects with daemon_error on an error frame for the command', async () => {
    fake.ackCommands = false;
    chat = make();
    let ready = false;
    chat.onReady(() => {
      ready = true;
    });
    chat.start();
    await waitFor(() => ready);
    const p = chat.send({ type: 'steer', text: 'x' });
    const caught = p.catch((e: unknown) => e);
    await waitFor(() => fake.connections[0]!.received.length === 2);
    const sent = fake.connections[0]!.received[1] as { commandId: string };
    fake.push(PATH, { op: 'error', protocolVersion: 1, commandId: sent.commandId, message: 'nope' });
    const err = await caught;
    expect(err).toBeInstanceOf(ChatCommandError);
    expect((err as ChatCommandError).code).toBe('daemon_error');
    expect((err as ChatCommandError).message).toBe('nope');
  });

  it('rejects with timeout when no answer arrives', async () => {
    fake.ackCommands = false;
    chat = make({ commandTimeoutMs: 200 });
    let ready = false;
    chat.onReady(() => {
      ready = true;
    });
    chat.start();
    await waitFor(() => ready);
    const err = await chat.send({ type: 'prompt', text: 'hi' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ChatCommandError);
    expect((err as ChatCommandError).code).toBe('timeout');
  });

  it('delivers a command sent before ready once ready arrives', async () => {
    chat = make();
    const p = chat.send({ type: 'prompt', text: 'early' });
    chat.start();
    const res = await p;
    expect(res.duplicate).toBe(false);
    const received = fake.connections[0]!.received;
    expect(received[0]).toEqual({ op: 'open' });
    expect((received[1] as { op: string }).op).toBe('command');
  });

  it('re-sends an unacked command with the same commandId after reconnect', async () => {
    fake.ackCommands = false;
    chat = make({ commandTimeoutMs: 5000 });
    let readies = 0;
    chat.onReady(() => {
      readies++;
    });
    chat.start();
    await waitFor(() => readies === 1);
    const p = chat.send({ type: 'prompt', text: 'again' });
    await waitFor(() => fake.connections[0]!.received.length === 2);
    const first = fake.connections[0]!.received[1] as { commandId: string };
    fake.ackCommands = true;
    fake.dropSockets(PATH);
    const res = await p;
    expect(res.commandId).toBe(first.commandId);
    expect(fake.connections[1]!.received.some((m) => (m as { commandId?: string }).commandId === first.commandId)).toBe(
      true
    );
  });

  it('close rejects pending commands with closed', async () => {
    fake.ackCommands = false;
    chat = make();
    let ready = false;
    chat.onReady(() => {
      ready = true;
    });
    chat.start();
    await waitFor(() => ready);
    const caught = chat.send({ type: 'prompt', text: 'hi' }).catch((e: unknown) => e);
    chat.close();
    const err = await caught;
    expect(err).toBeInstanceOf(ChatCommandError);
    expect((err as ChatCommandError).code).toBe('closed');
    const after = await chat.send({ type: 'continue' }).catch((e: unknown) => e);
    expect((after as ChatCommandError).code).toBe('closed');
  });
});
