// @vitest-environment node
/**
 * 自实现 Gateway 客户端的握手/请求/事件三条线：不起真端口，用假 WebSocket 喂帧。
 * 真 wire 由真机用例守；这里判「帧怎么被解释」。
 */
import { describe, expect, it } from 'vitest';
import { createOpenClawGatewayClient } from './gateway-client';

interface FakeSocket {
  readyState: number;
  sent: string[];
  send: (data: string) => void;
  close: () => void;
  addEventListener: (type: string, listener: (event: unknown) => void) => void;
  emit: (type: string, event: unknown) => void;
}

function fakeSocket(protocol = 4): FakeSocket {
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const socket: FakeSocket = {
    readyState: 0,
    sent: [],
    send: (data) => {
      socket.sent.push(data);
      const frame = JSON.parse(data) as { id: string; method: string };
      if (frame.method === 'connect') {
        queueMicrotask(() => {
          socket.emit('message', {
            data: JSON.stringify({
              type: 'res',
              id: frame.id,
              ok: true,
              payload: {
                type: 'hello-ok',
                protocol,
                server: { version: '2026.11.2', connId: 'c1' },
                features: { methods: ['sessions.create'], events: ['chat'] },
                snapshot: { presence: [], health: {}, stateVersion: {}, uptimeMs: 1 },
                auth: {},
                policy: {},
              },
            }),
          });
        });
        return;
      }
      queueMicrotask(() => {
        socket.emit('message', {
          data: JSON.stringify({ type: 'res', id: frame.id, ok: true, payload: { ok: true } }),
        });
      });
    },
    close: () => {
      socket.readyState = 3;
    },
    addEventListener: (type, listener) => {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
    },
    emit: (type, event) => {
      for (const listener of listeners.get(type) ?? []) listener(event);
    },
  };
  // 让 `open` 在构造后异步到达
  queueMicrotask(() => {
    socket.readyState = 1;
    socket.emit('open', {});
  });
  return socket;
}

describe('openclaw gateway client', () => {
  it('connect 握手 + 请求关联 + 事件分发', async () => {
    const socket = fakeSocket();
    const events: string[] = [];
    const client = createOpenClawGatewayClient({
      url: 'ws://fake',
      token: 't',
      onEvent: (event) => events.push(event.event),
      createSocket: () => socket as unknown as WebSocket,
    });
    const hello = await client.start();
    expect(hello.protocol).toBe(4);
    expect(hello.version).toBe('2026.11.2');
    await expect(client.request('sessions.create', { key: 'k' })).resolves.toEqual({ ok: true });
    socket.emit('message', { data: JSON.stringify({ type: 'event', event: 'chat', payload: { state: 'final' } }) });
    expect(events).toEqual(['chat']);
    client.close();
  });

  it('协议版本不匹配时响亮失败', async () => {
    const socket = fakeSocket(3);
    const client = createOpenClawGatewayClient({
      url: 'ws://fake',
      token: 't',
      onEvent: () => {},
      createSocket: () => socket as unknown as WebSocket,
    });
    await expect(client.start()).rejects.toThrow(/wire 版本不匹配/);
  });
});
