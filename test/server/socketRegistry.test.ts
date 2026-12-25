import { describe, expect, it, vi } from 'vitest';
import { Revocations } from '../../src/server/auth/revocations.js';
import { SocketRegistry, type ClosableSocket } from '../../src/server/http/socketRegistry.js';

function fakeSocket() {
  return {
    close: vi.fn<(code?: number, reason?: string) => void>(),
  } satisfies ClosableSocket;
}

describe('SocketRegistry', () => {
  it('adds, counts and removes sockets per device; remove is idempotent', () => {
    const registry = new SocketRegistry();
    const a1 = fakeSocket();
    const a2 = fakeSocket();
    const b1 = fakeSocket();

    const removeA1 = registry.add('a', a1);
    registry.add('a', a2);
    registry.add('b', b1);

    expect(registry.count('a')).toBe(2);
    expect(registry.count('b')).toBe(1);
    expect(registry.count('missing')).toBe(0);

    removeA1();
    removeA1();
    expect(registry.count('a')).toBe(1);
    expect(registry.count('b')).toBe(1);

    a1.close.mockClear();
    a2.close.mockClear();
    expect(registry.closeDevice('a')).toBe(1);
    expect(a1.close).not.toHaveBeenCalled();
    expect(a2.close).toHaveBeenCalledWith(4401, 'revoked');
    expect(registry.count('a')).toBe(0);
    expect(registry.count('b')).toBe(1);
  });

  it('closeDevice closes and removes only that device with 4401 revoked', () => {
    const registry = new SocketRegistry();
    const d1 = [fakeSocket(), fakeSocket()];
    const d2 = fakeSocket();
    for (const socket of d1) registry.add('d1', socket);
    registry.add('d2', d2);

    expect(registry.closeDevice('d1')).toBe(2);

    expect(d1[0].close).toHaveBeenCalledTimes(1);
    expect(d1[0].close).toHaveBeenCalledWith(4401, 'revoked');
    expect(d1[1].close).toHaveBeenCalledWith(4401, 'revoked');
    expect(d2.close).not.toHaveBeenCalled();
    expect(registry.count('d1')).toBe(0);
    expect(registry.count('d2')).toBe(1);
    expect(registry.closeDevice('d1')).toBe(0);
    expect(registry.closeDevice('unknown')).toBe(0);
  });

  it('closeDevice honours explicit code and reason', () => {
    const registry = new SocketRegistry();
    const socket = fakeSocket();
    registry.add('d1', socket);

    expect(registry.closeDevice('d1', 4000, 'custom')).toBe(1);
    expect(socket.close).toHaveBeenCalledWith(4000, 'custom');
  });

  it('closeAll closes and removes every socket with 1001 shutdown', () => {
    const registry = new SocketRegistry();
    const sockets = [fakeSocket(), fakeSocket(), fakeSocket()];
    registry.add('d1', sockets[0]);
    registry.add('d1', sockets[1]);
    registry.add('d2', sockets[2]);

    expect(registry.closeAll()).toBe(3);

    for (const socket of sockets) {
      expect(socket.close).toHaveBeenCalledTimes(1);
      expect(socket.close).toHaveBeenCalledWith(1001, 'shutdown');
    }
    expect(registry.count('d1')).toBe(0);
    expect(registry.count('d2')).toBe(0);
    expect(registry.closeAll()).toBe(0);
  });

  it('attach closes the revoked device sockets and unsubscribe detaches', () => {
    const registry = new SocketRegistry();
    const revocations = new Revocations();
    const d1 = fakeSocket();
    const d2 = fakeSocket();
    registry.add('d1', d1);
    registry.add('d2', d2);

    const detach = registry.attach(revocations);
    revocations.revoke('d1');

    expect(d1.close).toHaveBeenCalledWith(4401, 'revoked');
    expect(d2.close).not.toHaveBeenCalled();
    expect(registry.count('d1')).toBe(0);
    expect(registry.count('d2')).toBe(1);

    detach();
    d2.close.mockClear();
    revocations.revoke('d2');
    expect(d2.close).not.toHaveBeenCalled();
    expect(registry.count('d2')).toBe(1);
  });

  it('a throwing close still removes the socket and closes the rest', () => {
    const registry = new SocketRegistry();
    const bad: ClosableSocket = {
      close: vi.fn(() => {
        throw new Error('already gone');
      }),
    };
    const good = fakeSocket();
    registry.add('d1', bad);
    registry.add('d1', good);

    let closed = -1;
    expect(() => {
      closed = registry.closeDevice('d1');
    }).not.toThrow();
    expect(closed).toBe(2);
    expect(registry.closeDevice('d1')).toBe(0);
    expect(good.close).toHaveBeenCalledWith(4401, 'revoked');
    expect(registry.count('d1')).toBe(0);
  });

  it('closeAll continues past a throwing socket', () => {
    const registry = new SocketRegistry();
    const bad: ClosableSocket = {
      close: vi.fn(() => {
        throw new Error('already gone');
      }),
    };
    const good = fakeSocket();
    registry.add('d1', bad);
    registry.add('d2', good);

    let closed = 0;
    expect(() => {
      closed = registry.closeAll();
    }).not.toThrow();
    expect(closed).toBe(2);
    expect(good.close).toHaveBeenCalledWith(1001, 'shutdown');
    expect(registry.count('d1')).toBe(0);
    expect(registry.count('d2')).toBe(0);
  });
});
