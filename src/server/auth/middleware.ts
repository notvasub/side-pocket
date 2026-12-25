import type { Context, MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import type { DeviceStore, PublicDevice } from './devices.js';
import type { RateLimiter } from './rateLimit.js';

export const DEVICE_COOKIE = 'ap_dev';
const COOKIE_MAX_AGE = 15_552_000;

export type AppEnv = { Variables: { device: PublicDevice } };

export function checkOrigin(origin: string | undefined | null, allowed: readonly string[]): boolean {
  if (origin === undefined || origin === null) return false;
  return allowed.includes(origin);
}

function parseCookieHeader(header: string, name: string): string | undefined {
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    let value = part.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1);
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return undefined;
}

export function deviceFromCookieHeader(
  cookieHeader: string | undefined,
  devices: Pick<DeviceStore, 'authenticate'>,
): PublicDevice | null {
  if (!cookieHeader) return null;
  const token = parseCookieHeader(cookieHeader, DEVICE_COOKIE);
  if (!token) return null;
  return devices.authenticate(token);
}

export function deviceCookie(token: string, secure: boolean): string {
  return `${DEVICE_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${COOKIE_MAX_AGE}${secure ? '; Secure' : ''}`;
}

export function clearDeviceCookie(secure: boolean): string {
  return `${DEVICE_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`;
}

function isLoopback(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === '::1' || addr.startsWith('127.') || addr.startsWith('::ffff:127.');
}

export function clientIp(c: Context): string {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const peer: string | undefined = (c.env as any)?.incoming?.socket?.remoteAddress;
  if (isLoopback(peer)) {
    // Trusted loopback proxy (tailscale serve) appends the real client as the LAST entry;
    // earlier entries are client-controlled and must not be trusted.
    const xff = c.req.header('x-forwarded-for');
    if (xff) {
      const parts = xff
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s !== '');
      const last = parts[parts.length - 1];
      if (last) return last;
    }
  }
  return peer || 'unknown';
}

export function requireOrigin(allowed: readonly string[]): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const method = c.req.method;
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return next();
    if (!checkOrigin(c.req.header('origin'), allowed)) {
      return c.json({ error: { code: 'forbidden_origin', message: 'Origin not allowed' } }, 403);
    }
    return next();
  };
}

export function requireDevice(deps: {
  devices: Pick<DeviceStore, 'authenticate'>;
  authFailLimiter: RateLimiter;
}): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const token = getCookie(c, DEVICE_COOKIE);
    const device = token ? deps.devices.authenticate(token) : null;
    if (!device) {
      if (!deps.authFailLimiter.hit(clientIp(c))) {
        return c.json({ error: { code: 'rate_limited', message: 'Too many failed attempts' } }, 429);
      }
      return c.json({ error: { code: 'unauthorized', message: 'Device not authorized' } }, 401);
    }
    c.set('device', device);
    return next();
  };
}
