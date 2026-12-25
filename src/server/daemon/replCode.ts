import { CONTROL_KEYS, type ControlAction } from '../../shared/types.js';

export const ATTACH_TIMEOUT_MS = 10000;

export type ReplCodeErrorCode = 'invalid_url' | 'invalid_key' | 'text_too_long' | 'invalid_coordinates';

export class ReplCodeError extends Error {
  readonly code: ReplCodeErrorCode;

  constructor(code: ReplCodeErrorCode, message: string) {
    super(message);
    this.name = 'ReplCodeError';
    this.code = code;
  }
}

export function isWebUrl(url: string): boolean {
  if (typeof url !== 'string' || url.length === 0 || url.length > 2048) {
    return false;
  }
  try {
    const parsed = new URL(url);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

const CONTROL_KEY_SET: ReadonlySet<string> = new Set(CONTROL_KEYS);

const MAX_TEXT_LENGTH = 2000;
const MAX_SCROLL_DELTA = 5000;

function assertFiniteNumber(value: number, label: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ReplCodeError('invalid_coordinates', `${label} must be a finite number`);
  }
}

function clampScrollDelta(value: number, label: string): number {
  assertFiniteNumber(value, label);
  const rounded = Math.round(value);
  return Math.max(-MAX_SCROLL_DELTA, Math.min(MAX_SCROLL_DELTA, rounded));
}

function buildActionLine(
  action: ControlAction,
  frameW: number,
  frameH: number
): string {
  if (typeof action !== 'object' || action === null) {
    throw new ReplCodeError('invalid_coordinates', 'Invalid control action');
  }

  switch (action.action) {
    case 'click': {
      const { x, y } = action;
      assertFiniteNumber(x, 'x');
      assertFiniteNumber(y, 'y');
      if (x < 0 || x > frameW || y < 0 || y > frameH) {
        throw new ReplCodeError('invalid_coordinates', 'Click coordinates are outside the frame');
      }
      return `await pg.mouse.click(${JSON.stringify(x)} * sx, ${JSON.stringify(y)} * sy);`;
    }
    case 'scroll': {
      const { x, y } = action;
      assertFiniteNumber(x, 'x');
      assertFiniteNumber(y, 'y');
      if (x < 0 || x > frameW || y < 0 || y > frameH) {
        throw new ReplCodeError('invalid_coordinates', 'Scroll coordinates are outside the frame');
      }
      const dx = clampScrollDelta(action.dx, 'dx');
      const dy = clampScrollDelta(action.dy, 'dy');
      return `await pg.mouse.move(${JSON.stringify(x)} * sx, ${JSON.stringify(y)} * sy); await pg.mouse.wheel(${JSON.stringify(dx)} * sx, ${JSON.stringify(dy)} * sy);`;
    }
    case 'type': {
      if (typeof action.text !== 'string' || action.text.length < 1 || action.text.length > MAX_TEXT_LENGTH) {
        throw new ReplCodeError('text_too_long', `Text length must be between 1 and ${MAX_TEXT_LENGTH}`);
      }
      return `await pg.keyboard.insertText(${JSON.stringify(action.text)});`;
    }
    case 'key': {
      if (typeof action.key !== 'string' || !CONTROL_KEY_SET.has(action.key)) {
        throw new ReplCodeError('invalid_key', 'Unsupported control key');
      }
      return `await pg.keyboard.press(${JSON.stringify(action.key)});`;
    }
    case 'navigate': {
      if (!isWebUrl(action.url)) {
        throw new ReplCodeError('invalid_url', 'Navigation URL must be http(s)');
      }
      return `await pg.goto(${JSON.stringify(action.url)}, { waitUntil: 'domcontentloaded', timeout: 20000 });`;
    }
    case 'back':
      return `await pg.goBack({ waitUntil: 'domcontentloaded', timeout: 15000 });`;
    case 'forward':
      return `await pg.goForward({ waitUntil: 'domcontentloaded', timeout: 15000 });`;
    case 'reload':
      return `await pg.reload({ waitUntil: 'domcontentloaded', timeout: 15000 });`;
    default: {
      const unknown: never = action;
      throw new ReplCodeError('invalid_key', `Unsupported action: ${String((unknown as { action?: unknown }).action)}`);
    }
  }
}

export function buildActionCode(input: {
  targetId: string;
  frameW: number;
  frameH: number;
  action: ControlAction;
}): string {
  const { targetId, frameW, frameH, action } = input;
  if (typeof frameW !== 'number' || !Number.isFinite(frameW) || frameW <= 0) {
    throw new ReplCodeError('invalid_coordinates', 'frameW must be a positive finite number');
  }
  if (typeof frameH !== 'number' || !Number.isFinite(frameH) || frameH <= 0) {
    throw new ReplCodeError('invalid_coordinates', 'frameH must be a positive finite number');
  }
  if (typeof targetId !== 'string' || targetId.length === 0) {
    throw new ReplCodeError('invalid_coordinates', 'targetId is required');
  }

  const actionLine = buildActionLine(action, frameW, frameH);

  return `{
  const __attach = async (tid) => {
    let timer;
    try {
      return await Promise.race([
        attachBrowserTab(tid),
        new Promise((_, rj) => { timer = setTimeout(() => rj(new Error('ATTACH_TIMEOUT')), ${ATTACH_TIMEOUT_MS}); })
      ]);
    } finally { clearTimeout(timer); }
  };
  await (async () => {
    const pg = await __attach(${JSON.stringify(targetId)});
    const vp = (await pg.viewportSize()) ?? (await pg.evaluate(() => ({ width: innerWidth, height: innerHeight })));
    const fw = ${JSON.stringify(frameW)}, fh = ${JSON.stringify(frameH)};
    if (Math.abs(vp.height - (vp.width * fh) / fw) > 2) {
      console.log(JSON.stringify({ ok: false, code: 'stale_frame', viewport: vp }));
      return;
    }
    const sx = vp.width / fw, sy = vp.height / fh;
    ${actionLine}
    console.log(JSON.stringify({ ok: true, url: pg.url(), viewport: vp }));
  })();
}`;
}

export type ReplOutcome =
  | { ok: true; url?: string; viewport?: { width: number; height: number } }
  | { ok: false; code: 'stale_frame' | 'repl_error'; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonLine(line: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(line);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function outcomeFromPayload(payload: Record<string, unknown>): ReplOutcome {
  if (payload.ok === true) {
    const outcome: { ok: true; url?: string; viewport?: { width: number; height: number } } = { ok: true };
    if (typeof payload.url === 'string') {
      outcome.url = payload.url;
    }
    const viewport = payload.viewport;
    if (
      isRecord(viewport) &&
      typeof viewport.width === 'number' &&
      Number.isFinite(viewport.width) &&
      typeof viewport.height === 'number' &&
      Number.isFinite(viewport.height)
    ) {
      outcome.viewport = { width: viewport.width, height: viewport.height };
    }
    return outcome;
  }
  if (payload.code === 'stale_frame') {
    return { ok: false, code: 'stale_frame', message: 'Tab viewport changed' };
  }
  const message =
    typeof payload.message === 'string' && payload.message.length > 0
      ? payload.message.slice(0, 300)
      : typeof payload.error === 'string' && payload.error.length > 0
        ? payload.error.slice(0, 300)
        : 'REPL action failed';
  return { ok: false, code: 'repl_error', message };
}

export function parseReplResult(result: unknown): ReplOutcome {
  if (isRecord(result) && result.error) {
    return { ok: false, code: 'repl_error', message: String(result.error).slice(0, 300) };
  }

  const content = isRecord(result) && Array.isArray(result.content) ? result.content : [];
  for (let i = content.length - 1; i >= 0; i--) {
    const item = content[i];
    if (!isRecord(item) || item.type !== 'text' || typeof item.text !== 'string') {
      continue;
    }
    const lines = item.text.split(/\r?\n/);
    for (let j = lines.length - 1; j >= 0; j--) {
      const payload = parseJsonLine(lines[j]);
      if (!payload || typeof payload.ok !== 'boolean') {
        continue;
      }
      return outcomeFromPayload(payload);
    }
  }

  return { ok: false, code: 'repl_error', message: 'No result from REPL' };
}
