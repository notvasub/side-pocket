// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  FrameStream,
  frameUrl,
  toFramePoint,
  type Frame
} from '../../web/src/lib/frames.js';

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  url: string;
  binaryType = '';
  closed: { code?: number; reason?: string } | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  close(code?: number, reason?: string): void {
    this.closed = { code, reason };
  }

  // test helpers
  sendText(data: string): void {
    this.onmessage?.({ data });
  }
  sendJson(value: unknown): void {
    this.onmessage?.({ data: JSON.stringify(value) });
  }
  sendBinary(data: Blob): void {
    this.onmessage?.({ data });
  }
  serverClose(code: number, reason: string): void {
    this.onclose?.({ code, reason });
  }
}

function makeStream() {
  FakeWebSocket.instances = [];
  const stream = new FrameStream({
    targetId: 'tgt 1',
    sessionId: 'sess/1',
    WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket
  });
  stream.start();
  const ws = FakeWebSocket.instances[0]!;
  return { stream, ws };
}

describe('frameUrl', () => {
  it('uses ws for http and wss for https, encoding target and session', () => {
    expect(frameUrl({ protocol: 'http:', host: 'phone.local:4310' }, 'a/b', 's 1')).toBe(
      'ws://phone.local:4310/api/frames/a%2Fb?sessionId=s%201'
    );
    expect(frameUrl({ protocol: 'https:', host: 'pocket.example' }, 't1', 's1')).toBe(
      'wss://pocket.example/api/frames/t1?sessionId=s1'
    );
  });
});

describe('FrameStream', () => {
  it('opens the default url, sets binaryType and pairs meta with the next binary frame', () => {
    const { stream, ws } = makeStream();
    expect(ws.url).toBe(frameUrl(location, 'tgt 1', 'sess/1'));
    expect(ws.binaryType).toBe('blob');
    expect(stream.lastMeta).toBeNull();

    const frames: Frame[] = [];
    stream.onFrame((f) => frames.push(f));

    const blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' });
    ws.sendJson({ t: 'meta', w: 900, h: 562, at: 1234 });
    expect(stream.lastMeta).toBeNull();
    ws.sendBinary(blob);

    expect(frames).toHaveLength(1);
    expect(frames[0]).toEqual({ blob, w: 900, h: 562, at: 1234 });
    expect(stream.lastMeta).toEqual({ w: 900, h: 562, at: 1234 });

    // lastMeta updates on the next paired frame
    const blob2 = new Blob([new Uint8Array([4])], { type: 'image/jpeg' });
    ws.sendJson({ t: 'meta', w: 450, h: 281, at: 5678 });
    ws.sendBinary(blob2);
    expect(frames).toHaveLength(2);
    expect(frames[1]).toEqual({ blob: blob2, w: 450, h: 281, at: 5678 });
    expect(stream.lastMeta).toEqual({ w: 450, h: 281, at: 5678 });
    stream.stop();
  });

  it('drops a binary message without pending meta', () => {
    const { stream, ws } = makeStream();
    const frames: Frame[] = [];
    stream.onFrame((f) => frames.push(f));

    ws.sendBinary(new Blob([new Uint8Array([9])], { type: 'image/jpeg' }));
    expect(frames).toHaveLength(0);
    expect(stream.lastMeta).toBeNull();

    // meta is consumed by the first binary; a second binary is dropped
    ws.sendJson({ t: 'meta', w: 10, h: 10, at: 1 });
    ws.sendBinary(new Blob([new Uint8Array([1])], { type: 'image/jpeg' }));
    ws.sendBinary(new Blob([new Uint8Array([2])], { type: 'image/jpeg' }));
    expect(frames).toHaveLength(1);
    stream.stop();
  });

  it('ignores invalid text messages', () => {
    const { stream, ws } = makeStream();
    const frames: Frame[] = [];
    const errors: unknown[] = [];
    stream.onFrame((f) => frames.push(f));
    stream.onError((e) => errors.push(e));

    ws.sendText('not json');
    ws.sendText('null');
    ws.sendJson({ t: 'meta', w: 'wide', h: 10, at: 1 });
    ws.sendJson({ t: 'other', x: 1 });
    ws.sendBinary(new Blob([new Uint8Array([1])], { type: 'image/jpeg' }));

    expect(frames).toHaveLength(0);
    expect(errors).toHaveLength(0);
    stream.stop();
  });

  it('routes error messages to onError and supports unsubscribe', () => {
    const { stream, ws } = makeStream();
    const errors: Array<{ code: string; message: string }> = [];
    const off = stream.onError((e) => errors.push(e));

    ws.sendJson({ t: 'error', code: 'target_gone', message: 'Target disconnected' });
    expect(errors).toEqual([{ code: 'target_gone', message: 'Target disconnected' }]);

    off();
    ws.sendJson({ t: 'error', code: 'again', message: 'Second' });
    expect(errors).toHaveLength(1);
    stream.stop();
  });

  it('reports server close and does not reconnect', () => {
    const { stream, ws } = makeStream();
    const onClose = vi.fn();
    stream.onClose(onClose);
    ws.serverClose(1006, 'lost');
    expect(onClose).toHaveBeenCalledWith({ code: 1006, reason: 'lost' });
    expect(FakeWebSocket.instances).toHaveLength(1);
    stream.stop();
  });

  it('stop closes with 1000 and removes listeners', () => {
    const { stream, ws } = makeStream();
    const onFrame = vi.fn();
    const onError = vi.fn();
    const onClose = vi.fn();
    stream.onFrame(onFrame);
    stream.onError(onError);
    stream.onClose(onClose);

    stream.stop();
    expect(ws.closed).toEqual({ code: 1000, reason: 'stop' });
    expect(ws.onmessage).toBeNull();
    expect(ws.onclose).toBeNull();
    expect(ws.onerror).toBeNull();

    // Late events after stop do nothing.
    ws.serverClose(1006, 'late');
    expect(onClose).not.toHaveBeenCalled();
    stream.stop();
  });
});

describe('toFramePoint', () => {
  const rect = { left: 100, top: 50, width: 300, height: 187.5 };

  it('maps a tap inside the rect to frame coordinates scaled and rounded', () => {
    // rect origin (100, 50): tap (250, 143.75) is (150, 93.75) into the rect
    expect(toFramePoint(250, 143.75, rect, { w: 900, h: 562 })).toEqual({ x: 450, y: 281 });
    expect(toFramePoint(100, 50, rect, { w: 900, h: 562 })).toEqual({ x: 0, y: 0 });
    expect(toFramePoint(400, 237.5, rect, { w: 900, h: 562 })).toEqual({ x: 900, y: 562 });
  });

  it('rounds to one decimal and clamps to frame bounds', () => {
    expect(toFramePoint(101, 51, { left: 100, top: 50, width: 300, height: 150 }, { w: 1000, h: 500 })).toEqual({
      x: 3.3,
      y: 3.3
    });
    expect(toFramePoint(400, 237.5, rect, { w: 1, h: 1 })).toEqual({ x: 1, y: 1 });
  });

  it('returns null when outside the rect', () => {
    expect(toFramePoint(99.9, 100, rect, { w: 900, h: 562 })).toBeNull();
    expect(toFramePoint(400.1, 100, rect, { w: 900, h: 562 })).toBeNull();
    expect(toFramePoint(150, 49.9, rect, { w: 900, h: 562 })).toBeNull();
    expect(toFramePoint(150, 237.6, rect, { w: 900, h: 562 })).toBeNull();
  });

  it('returns null for a zero-size rect', () => {
    expect(toFramePoint(0, 0, { left: 0, top: 0, width: 0, height: 100 }, { w: 900, h: 562 })).toBeNull();
    expect(toFramePoint(0, 0, { left: 0, top: 0, width: 100, height: 0 }, { w: 900, h: 562 })).toBeNull();
  });
});
