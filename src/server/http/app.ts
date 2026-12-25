import { createHash, timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';
import {
  ControlRequestSchema,
  GrabRequestSchema,
  PairRequestSchema,
  PushSubscribeRequestSchema,
  PushUnsubscribeRequestSchema,
  type PushSubscriptionInput
} from '../../shared/types.js';
import {
  clearDeviceCookie,
  clientIp,
  deviceCookie,
  requireDevice,
  requireOrigin,
  type AppEnv
} from '../auth/middleware.js';
import type { DeviceStore } from '../auth/devices.js';
import type { PairingCodes } from '../auth/pairing.js';
import type { RateLimiter } from '../auth/rateLimit.js';
import type { ControlService } from '../core/control.js';
import type { SessionsService } from '../core/sessions.js';
import { AppError, BadRequestError, NotFoundError } from '../errors.js';
import { httpError, sessionRoutes } from './api.js';

export interface PushApi {
  publicKey(): string;
  subscribe(deviceId: string, sub: PushSubscriptionInput): Promise<void>;
  unsubscribe(deviceId: string, endpoint: string): Promise<void>;
  sendTest(deviceId: string): Promise<{ sent: number }>;
}

export interface AppDeps {
  origins: readonly string[];
  serverVersion: string;
  sessions: SessionsService;
  control: Pick<ControlService, 'grab' | 'release' | 'act'>;
  devices: DeviceStore;
  pairing: PairingCodes;
  adminKey: string;
  push: PushApi;
  pairLimiter: RateLimiter;
  authFailLimiter: RateLimiter;
  secureCookie: boolean;
  web?: Hono;
}

const CSP =
  "default-src 'self'; img-src 'self' blob: data:; connect-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,256}$/;

const RevokeRequestSchema = z.object({ id: z.string().min(1).max(256) });

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

async function readJson(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    throw new BadRequestError('Invalid JSON');
  }
}

export function createApp(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use('*', async (c, next) => {
    await next();
    c.header('Content-Security-Policy', CSP);
    c.header('Referrer-Policy', 'no-referrer');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
  });

  app.onError((err, c) => {
    const { status, body } = httpError(err);
    if (status === 500) console.error('unhandled request error', err instanceof Error ? err.name : typeof err);
    return c.json(body, status as ContentfulStatusCode);
  });

  // --- Admin (local only: no Origin header, admin key required) ---------------
  app.use('/admin/*', async (c, next) => {
    if (c.req.header('origin') !== undefined) {
      return c.json({ error: { code: 'forbidden_origin', message: 'Origin not allowed' } }, 403);
    }
    const given = c.req.header('x-aside-pocket-admin');
    if (given === undefined || !safeEqual(given, deps.adminKey)) {
      return c.json({ error: { code: 'unauthorized', message: 'Unauthorized' } }, 401);
    }
    return next();
  });

  app.post('/admin/pair', (c) => {
    const { code, expiresAt } = deps.pairing.create();
    const origin = deps.origins.find((o) => o.startsWith('https://')) ?? deps.origins[0] ?? '';
    return c.json({ code, expiresAt, url: `${origin}/pair#code=${code}` });
  });

  app.get('/admin/devices', (c) => c.json(deps.devices.list()));

  app.post('/admin/revoke', async (c) => {
    const { id } = RevokeRequestSchema.parse(await readJson(c));
    const revoked = await deps.devices.revoke(id);
    if (!revoked) throw new NotFoundError('Device not found');
    return c.body(null, 204);
  });

  app.all('/admin/*', () => {
    throw new NotFoundError();
  });

  // --- Pairing (unauthenticated, origin-checked, rate-limited) -----------------
  app.post('/api/pair', requireOrigin(deps.origins), async (c) => {
    const ip = clientIp(c);
    if (!deps.pairLimiter.hit(ip)) {
      throw new AppError(429, 'rate_limited', 'Too many attempts');
    }
    const req = PairRequestSchema.parse(await readJson(c));
    const result = deps.pairing.consume(req.code);
    if (result === 'expired' || result === 'used') {
      throw new AppError(410, result, result === 'expired' ? 'Code expired' : 'Code already used');
    }
    if (result === 'invalid') {
      deps.authFailLimiter.hit(ip);
      throw new BadRequestError('Invalid code', 'invalid_code');
    }
    const { device, token } = await deps.devices.create(req.deviceName);
    c.header('Set-Cookie', deviceCookie(token, deps.secureCookie), { append: true });
    return c.json({ device: { id: device.id, name: device.name } });
  });

  // --- Authenticated API --------------------------------------------------------
  app.use('/api/*', requireOrigin(deps.origins));
  app.use('/api/*', requireDevice({ devices: deps.devices, authFailLimiter: deps.authFailLimiter }));

  app.get('/api/me', (c) => {
    const device = c.get('device');
    return c.json({ device: { id: device.id, name: device.name }, serverVersion: deps.serverVersion });
  });

  app.post('/api/logout', async (c) => {
    const device = c.get('device');
    await deps.devices.revoke(device.id);
    c.header('Set-Cookie', clearDeviceCookie(deps.secureCookie), { append: true });
    return c.body(null, 204);
  });

  app.post('/api/sessions/:id/control', async (c) => {
    const id = c.req.param('id');
    if (!ID_PATTERN.test(id)) throw new BadRequestError('Invalid id');
    const req = GrabRequestSchema.parse(await readJson(c));
    const device = c.get('device');
    if (req.action === 'grab') await deps.control.grab(device.id, id, req.targetId);
    else await deps.control.release(device.id, id, req.targetId);
    return c.body(null, 204);
  });

  app.post('/api/control', async (c) => {
    const req = ControlRequestSchema.parse(await readJson(c));
    const result = await deps.control.act(c.get('device').id, req);
    return c.json(result);
  });

  app.get('/api/push/key', (c) => c.json({ publicKey: deps.push.publicKey() }));

  app.post('/api/push/subscribe', async (c) => {
    const req = PushSubscribeRequestSchema.parse(await readJson(c));
    const deviceId = c.get('device').id;
    // The device may have been revoked while the body was arriving; never register a push
    // subscription for a revoked device (revocation already purged its subscriptions).
    if (!deps.devices.get(deviceId)) {
      return c.json({ error: { code: 'unauthorized', message: 'Device not authorized' } }, 401);
    }
    await deps.push.subscribe(deviceId, req.subscription);
    return c.body(null, 204);
  });

  app.post('/api/push/unsubscribe', async (c) => {
    const req = PushUnsubscribeRequestSchema.parse(await readJson(c));
    await deps.push.unsubscribe(c.get('device').id, req.endpoint);
    return c.body(null, 204);
  });

  app.post('/api/push/test', async (c) => {
    const result = await deps.push.sendTest(c.get('device').id);
    return c.json(result);
  });

  app.route('/api', sessionRoutes({ sessions: deps.sessions }));

  app.all('/api/*', () => {
    throw new NotFoundError();
  });

  if (deps.web) app.route('/', deps.web);

  return app;
}
