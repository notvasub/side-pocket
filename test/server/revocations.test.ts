import { afterEach, describe, expect, it, vi } from 'vitest';
import { Revocations } from '../../src/server/auth/revocations.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Revocations', () => {
  it('notifies two listeners with the device id in registration order', () => {
    const revocations = new Revocations();
    const calls: string[] = [];
    revocations.onRevoke((id) => calls.push(`first:${id}`));
    revocations.onRevoke((id) => calls.push(`second:${id}`));

    revocations.revoke('device-1');

    expect(calls).toEqual(['first:device-1', 'second:device-1']);
  });

  it('unregistering stops delivery to that listener only', () => {
    const revocations = new Revocations();
    const first = vi.fn();
    const second = vi.fn();
    const offFirst = revocations.onRevoke(first);
    revocations.onRevoke(second);

    revocations.revoke('a');
    offFirst();
    revocations.revoke('b');

    expect(first).toHaveBeenCalledTimes(1);
    expect(first).toHaveBeenCalledWith('a');
    expect(second).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenNthCalledWith(1, 'a');
    expect(second).toHaveBeenNthCalledWith(2, 'b');
  });

  it('calling unsubscribe twice is harmless', () => {
    const revocations = new Revocations();
    const first = vi.fn();
    const second = vi.fn();
    const offFirst = revocations.onRevoke(first);
    revocations.onRevoke(second);

    offFirst();
    offFirst();
    revocations.revoke('a');

    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith('a');
  });

  it('a throwing listener is caught and does not block the next listener', () => {
    const revocations = new Revocations();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const seen: string[] = [];
    revocations.onRevoke(() => {
      throw new Error('boom');
    });
    revocations.onRevoke((id) => seen.push(id));

    expect(() => revocations.revoke('device-2')).not.toThrow();
    expect(seen).toEqual(['device-2']);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const logged = errorSpy.mock.calls[0].map((part) => String(part)).join(' ');
    expect(logged).toContain('device-2');
    expect(logged).not.toContain('boom');
  });

  it('revoke with no listeners is a no-op', () => {
    const revocations = new Revocations();
    expect(() => revocations.revoke('device-3')).not.toThrow();
  });
});
