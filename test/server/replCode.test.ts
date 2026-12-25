import { describe, expect, it } from 'vitest';
import {
  ATTACH_TIMEOUT_MS,
  ReplCodeError,
  buildActionCode,
  isWebUrl,
  parseReplResult
} from '../../src/server/daemon/replCode.js';
import { CONTROL_KEYS, type ControlAction } from '../../src/shared/types.js';

const base = { targetId: 'target-123', frameW: 900, frameH: 562 };

function build(action: ControlAction, overrides: Partial<typeof base> = {}): string {
  return buildActionCode({ ...base, ...overrides, action });
}

function expectReplError(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ReplCodeError);
    expect((err as ReplCodeError).code).toBe(code);
    return;
  }
  throw new Error('Expected ReplCodeError');
}

function compile(script: string): void {
  expect(() =>
    new Function('attachBrowserTab', 'console', 'return (async () => {' + script + '\n})')
  ).not.toThrow();
}

describe('isWebUrl', () => {
  it('accepts http and https URLs with a host', () => {
    expect(isWebUrl('https://example.com/')).toBe(true);
    expect(isWebUrl('http://localhost:3000/path?q=1#x')).toBe(true);
  });

  it('rejects non-web, malformed and over-long URLs', () => {
    expect(isWebUrl('javascript:alert(1)')).toBe(false);
    expect(isWebUrl('file:///etc/passwd')).toBe(false);
    expect(isWebUrl('ftp://x')).toBe(false);
    expect(isWebUrl('')).toBe(false);
    expect(isWebUrl('not a url')).toBe(false);
    expect(isWebUrl('https://')).toBe(false);
    expect(isWebUrl('https://example.com/' + 'a'.repeat(2050))).toBe(false);
  });
});

describe('buildActionCode', () => {
  it('wraps the whole script in one block', () => {
    const script = build({ action: 'reload' });
    expect(script.startsWith('{')).toBe(true);
    expect(script.endsWith('}')).toBe(true);
    expect(script.trim().startsWith('{')).toBe(true);
    expect(script.trim().endsWith('}')).toBe(true);
    expect(script).toContain(String(ATTACH_TIMEOUT_MS));
    expect(script).toContain('pg.viewportSize()');
    expect(script).toContain("code: 'stale_frame'");
    expect(script).toContain('console.log(JSON.stringify({ ok: true, url: pg.url(), viewport: vp }));');
    compile(script);
  });

  it('emits the expected line for click with scaling', () => {
    const script = build({ action: 'click', x: 450, y: 281 });
    expect(script).toContain('await pg.mouse.click(450 * sx, 281 * sy);');
  });

  it('emits the expected line for scroll with scaled move and wheel', () => {
    const script = build({ action: 'scroll', x: 100, y: 200, dx: -120, dy: 340 });
    expect(script).toContain('await pg.mouse.move(100 * sx, 200 * sy); await pg.mouse.wheel(-120 * sx, 340 * sy);');
  });

  it('emits the expected line for type', () => {
    const script = build({ action: 'type', text: 'hello world' });
    expect(script).toContain('await pg.keyboard.insertText("hello world");');
  });

  it('emits the expected line for every allowed key', () => {
    for (const key of CONTROL_KEYS) {
      const script = build({ action: 'key', key });
      expect(script).toContain(`await pg.keyboard.press(${JSON.stringify(key)});`);
    }
  });

  it('emits the expected lines for navigate, back, forward and reload', () => {
    expect(build({ action: 'navigate', url: 'https://example.com/a' })).toContain(
      `await pg.goto("https://example.com/a", { waitUntil: 'domcontentloaded', timeout: 20000 });`
    );
    expect(build({ action: 'back' })).toContain(
      `await pg.goBack({ waitUntil: 'domcontentloaded', timeout: 15000 });`
    );
    expect(build({ action: 'forward' })).toContain(
      `await pg.goForward({ waitUntil: 'domcontentloaded', timeout: 15000 });`
    );
    expect(build({ action: 'reload' })).toContain(
      `await pg.reload({ waitUntil: 'domcontentloaded', timeout: 15000 });`
    );
  });

  it('escapes injected text inside JSON string literals only', () => {
    const text = '"); process.exit(1); ("';
    const script = build({ action: 'type', text });
    expect(script).toContain(`await pg.keyboard.insertText(${JSON.stringify(text)});`);
    expect(script).toContain(JSON.stringify(text));
    compile(script);
    expect(() => new Function('attachBrowserTab', 'console', 'return (async () => {' + script + '\n})')).not.toThrow();
  });

  it('escapes injected target ids inside JSON string literals only', () => {
    const targetId = "x'); alert(1); ('";
    const script = build({ action: 'reload' }, { targetId });
    expect(script).toContain(`const pg = await __attach(${JSON.stringify(targetId)});`);
    expect(script).toContain(JSON.stringify(targetId));
    compile(script);
  });

  it('keeps two concatenated scripts valid in the same REPL (block-scoped declarations)', () => {
    const s1 = build({ action: 'click', x: 10, y: 20 });
    const s2 = build({ action: 'type', text: 'again' });
    expect(() =>
      new Function(
        'attachBrowserTab',
        'console',
        'return (async () => {' + s1 + '\n' + s2 + '\n})'
      )
    ).not.toThrow();
  });

  it('clamps and rounds scroll deltas to [-5000, 5000]', () => {
    const huge = build({ action: 'scroll', x: 0, y: 0, dx: 99999, dy: -99999 });
    expect(huge).toContain('await pg.mouse.wheel(5000 * sx, -5000 * sy);');
    const rounded = build({ action: 'scroll', x: 0, y: 0, dx: 12.6, dy: -12.4 });
    expect(rounded).toContain('await pg.mouse.wheel(13 * sx, -12 * sy);');
  });

  it('rejects unsafe URLs', () => {
    for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'ftp://x']) {
      expectReplError(() => build({ action: 'navigate', url }), 'invalid_url');
    }
  });

  it('rejects keys outside CONTROL_KEYS', () => {
    expectReplError(() => build({ action: 'key', key: 'F5' as never }), 'invalid_key');
  });

  it('rejects empty and over-long text', () => {
    expectReplError(() => build({ action: 'type', text: '' }), 'text_too_long');
    expectReplError(() => build({ action: 'type', text: 'a'.repeat(2001) }), 'text_too_long');
    expect(() => build({ action: 'type', text: 'a'.repeat(2000) })).not.toThrow();
  });

  it('rejects coordinates outside the frame or non-finite', () => {
    expectReplError(() => build({ action: 'click', x: 901, y: 10 }), 'invalid_coordinates');
    expectReplError(() => build({ action: 'click', x: 10, y: 563 }), 'invalid_coordinates');
    expectReplError(() => build({ action: 'click', x: -1, y: 10 }), 'invalid_coordinates');
    expectReplError(() => build({ action: 'click', x: Number.NaN, y: 10 }), 'invalid_coordinates');
    expectReplError(
      () => build({ action: 'scroll', x: 10, y: 10, dx: 0, dy: Number.POSITIVE_INFINITY }),
      'invalid_coordinates'
    );
    expect(() => build({ action: 'click', x: 900, y: 562 })).not.toThrow();
  });

  it('rejects invalid frame dimensions', () => {
    expectReplError(() => build({ action: 'reload' }, { frameW: 0 }), 'invalid_coordinates');
    expectReplError(() => build({ action: 'reload' }, { frameH: -5 }), 'invalid_coordinates');
    expectReplError(() => build({ action: 'reload' }, { frameW: Number.NaN }), 'invalid_coordinates');
  });
});

describe('parseReplResult', () => {
  it('parses an ok result from text content', () => {
    const result = {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ ok: true, url: 'https://example.com/', viewport: { width: 1440, height: 900 } })
        }
      ],
      elapsedMs: 120
    };
    expect(parseReplResult(result)).toEqual({
      ok: true,
      url: 'https://example.com/',
      viewport: { width: 1440, height: 900 }
    });
  });

  it('parses a stale_frame result', () => {
    const result = {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ ok: false, code: 'stale_frame', viewport: { width: 1280, height: 800 } })
        }
      ]
    };
    expect(parseReplResult(result)).toEqual({
      ok: false,
      code: 'stale_frame',
      message: 'Tab viewport changed'
    });
  });

  it('parses a top-level repl error and truncates the message', () => {
    const result = {
      content: [{ type: 'text', text: '' }],
      error: 'Error: probe error\n at repl.js:1:16',
      elapsedMs: 5
    };
    expect(parseReplResult(result)).toEqual({
      ok: false,
      code: 'repl_error',
      message: 'Error: probe error\n at repl.js:1:16'
    });

    const long = parseReplResult({ error: 'x'.repeat(500) });
    expect(long.ok).toBe(false);
    if (!long.ok) {
      expect(long.code).toBe('repl_error');
      expect(long.message.length).toBe(300);
    }
  });

  it('returns repl_error for empty content', () => {
    expect(parseReplResult({ content: [], elapsedMs: 1 })).toEqual({
      ok: false,
      code: 'repl_error',
      message: 'No result from REPL'
    });
    expect(parseReplResult({ content: [{ type: 'text', text: 'hello' }] })).toEqual({
      ok: false,
      code: 'repl_error',
      message: 'No result from REPL'
    });
    expect(parseReplResult(null)).toEqual({
      ok: false,
      code: 'repl_error',
      message: 'No result from REPL'
    });
  });

  it('uses the last JSON line with a boolean ok across text items', () => {
    const result = {
      content: [
        { type: 'text', text: JSON.stringify({ ok: true, url: 'https://old.example/', viewport: { width: 1, height: 1 } }) },
        {
          type: 'text',
          text: 'not json\n' + JSON.stringify({ ok: true, url: 'https://new.example/', viewport: { width: 1440, height: 900 } })
        },
        { type: 'text', text: 'trailing log' }
      ]
    };
    expect(parseReplResult(result)).toEqual({
      ok: true,
      url: 'https://new.example/',
      viewport: { width: 1440, height: 900 }
    });
  });

  it('maps an ok:false payload with another code to repl_error', () => {
    const result = {
      content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'failed', message: 'boom' }) }]
    };
    expect(parseReplResult(result)).toEqual({ ok: false, code: 'repl_error', message: 'boom' });
  });
});
