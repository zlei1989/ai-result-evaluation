/**
 * Gateway 的最小 WebSocket 客户端：只做本适配器用得到的三件事——握手、请求/响应关联、事件分发。
 *
 * 为什么自己写而不引 `@openclaw/gateway-client`：本仓按「宿主外部 CLI」接入，`openclaw` 本体
 * 不进依赖；这个客户端的全部依赖只是 Node 24 内置的 `WebSocket`（全局，DOM 类型面）。协议是
 * 固定 v4 的 JSON 线格式，握手只有 `connect` 一条请求，请求/响应用 `id` 关联，事件是 `event` 帧；
 * 引一个包只为省这几百行，会把包版本与 wire 版本的耦合再抬一层。
 *
 * 三条硬约束：
 *   1. **不做自动重连**：host 池负责「崩了重启」，单次 run 的客户端断线就是失败，不静默换连接；
 *   2. **请求超时必抛**：`sessions.create` / `chat.send` 挂住时不能把整行拖到看门狗；
 *   3. **事件回调抛错必须吞掉**：一条投影失败不该打崩 socket（与骨架 `onEvent` 的吞错口径同源）。
 */
import { randomUUID } from 'node:crypto';
import { createLogger } from '@aieval/core';
import { asRecord, readNumber, readString } from '../../json';
import {
  OPENCLAW_CLIENT_ID,
  OPENCLAW_CLIENT_VERSION,
  OPENCLAW_CONNECT_TIMEOUT_MS,
  OPENCLAW_PROTOCOL_VERSION,
  OPENCLAW_REQUEST_TIMEOUT_MS,
  type OpenClawGatewayEvent,
  type OpenClawHello,
  type OpenClawResponseFrame,
} from './protocol';

const logger = createLogger('agents/openclaw/gateway-client');

export interface OpenClawGatewayClientOptions {
  url: string;
  token: string;
  onEvent: (event: OpenClawGatewayEvent) => void;
  /** 测试注入点：替换全局 WebSocket（假客户端走这里，不必起真端口） */
  createSocket?: (url: string) => WebSocket;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
}

interface PendingRequest {
  resolve: (payload: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** 一次连接的生命周期；只有 `start()` 成功之后 `request()` 才可用 */
export interface OpenClawGatewayClient {
  readonly connected: boolean;
  readonly hello: OpenClawHello | null;
  start: () => Promise<OpenClawHello>;
  request: <T = unknown>(method: string, params?: unknown) => Promise<T>;
  close: () => void;
}

/** Gateway 的响应错误：带 code，便于上层按 `INVALID_REQUEST` / `UNAVAILABLE` 分类 */
export class OpenClawGatewayRequestError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly details: unknown;

  constructor(error: { code: string; message: string; retryable?: boolean; details?: unknown }) {
    super(error.message);
    this.name = 'OpenClawGatewayRequestError';
    this.code = error.code;
    this.retryable = error.retryable === true;
    this.details = error.details;
  }
}

/**
 * 收窄 `hello-ok`：版本、协议与两张某能力表。缺格一律视为握手失败——
 * 「连上了但不知道对面是不是 v4」比「没连上」更危险（后面每条 RPC 都可能在猜）。
 */
function readHello(payload: unknown): OpenClawHello | null {
  const record = asRecord(payload);
  if (readString(record, 'type') !== 'hello-ok') return null;
  const protocol = readNumber(record, 'protocol');
  const server = asRecord(record?.['server']);
  const features = asRecord(record?.['features']);
  const version = readString(server, 'version');
  const methods = features?.['methods'];
  const events = features?.['events'];
  if (protocol === null || version === null || !Array.isArray(methods) || !Array.isArray(events)) return null;
  return {
    protocol,
    version,
    methods: methods.filter((value): value is string => typeof value === 'string'),
    events: events.filter((value): value is string => typeof value === 'string'),
  };
}

/** 收窄 `res` 帧；不是 res 返回 null */
function readResponseFrame(value: unknown): OpenClawResponseFrame | null {
  const record = asRecord(value);
  if (readString(record, 'type') !== 'res') return null;
  const id = readString(record, 'id');
  if (id === null) return null;
  const error = asRecord(record?.['error']);
  return {
    id,
    ok: record?.['ok'] === true,
    payload: record?.['payload'],
    error: error === null
      ? null
      : {
        code: readString(error, 'code') ?? 'UNKNOWN',
        message: readString(error, 'message') ?? 'Gateway 请求失败',
        retryable: error['retryable'] === true,
        details: error['details'],
      },
  };
}

export function createOpenClawGatewayClient(options: OpenClawGatewayClientOptions): OpenClawGatewayClient {
  const connectTimeoutMs = options.connectTimeoutMs ?? OPENCLAW_CONNECT_TIMEOUT_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? OPENCLAW_REQUEST_TIMEOUT_MS;
  const pending = new Map<string, PendingRequest>();
  let socket: WebSocket | null = null;
  let hello: OpenClawHello | null = null;
  let connected = false;

  const failAll = (error: Error): void => {
    for (const [id, request] of pending) {
      clearTimeout(request.timer);
      pending.delete(id);
      request.reject(error);
    }
  };

  const send = (payload: unknown): void => {
    if (socket === null || socket.readyState !== 1) throw new Error('Gateway 连接已关闭，无法发送请求');
    socket.send(JSON.stringify(payload));
  };

  const requestRaw = (method: string, params: unknown, timeoutMs: number): Promise<unknown> => new Promise((resolve, reject) => {
    if (socket === null || socket.readyState !== 1) {
      reject(new Error('Gateway 连接尚未建立'));
      return;
    }
    const id = randomUUID();
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Gateway 请求超时：${method}（${timeoutMs} ms）`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    try {
      send({ type: 'req', id, method, params });
    } catch (error) {
      clearTimeout(timer);
      pending.delete(id);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });

  const handleEvent = (frame: Record<string, unknown>): void => {
    const event = readString(frame, 'event');
    if (event === null) return;
    const seq = readNumber(frame, 'seq');
    try {
      options.onEvent({ event, payload: frame['payload'], seq });
    } catch (error) {
      // 投影失败不能打崩 socket：与骨架 `onEvent` 的「抛错被吞」同一条口径
      logger.warn('Gateway 事件回调抛错（已吞掉，连接继续）', { event, error });
    }
  };

  const handleMessage = (raw: unknown): void => {
    if (typeof raw !== 'string') {
      // Node 的全局 WebSocket 文本帧是 string；收到非字符串说明协议形态变了，留一条证据
      logger.debug('Gateway 收到非文本帧，按未识别负载丢弃', { kind: typeof raw });
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      logger.debug('Gateway 收到非 JSON 帧，按未识别负载丢弃', { sample: raw.slice(0, 160) });
      return;
    }
    const frame = asRecord(parsed);
    if (frame === null) return;
    if (readString(frame, 'type') === 'event') {
      handleEvent(frame);
      return;
    }
    const response = readResponseFrame(parsed);
    if (response === null) return;
    const request = pending.get(response.id);
    if (request === undefined) return;
    clearTimeout(request.timer);
    pending.delete(response.id);
    if (response.ok) {
      request.resolve(response.payload);
      return;
    }
    const error = response.error ?? { code: 'UNKNOWN', message: 'Gateway 请求失败' };
    request.reject(new OpenClawGatewayRequestError(error));
  };

  /** 开 socket 并等 open；错误/提前关闭都折成一条可读错误 */
  const openSocket = (): Promise<void> => new Promise((resolve, reject) => {
    const createSocket = options.createSocket ?? ((url: string) => new WebSocket(url));
    let opened: WebSocket;
    try {
      opened = createSocket(options.url);
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    socket = opened;
    let settled = false;
    const settle = (error?: Error): void => {
      if (settled) return;
      settled = true;
      if (error !== undefined) reject(error);
      else resolve();
    };
    opened.addEventListener('open', () => settle());
    opened.addEventListener('message', (event: MessageEvent) => {
      handleMessage(event.data);
    });
    opened.addEventListener('error', (event: Event) => {
      const message = asRecord(event)?.['message'];
      settle(new Error(typeof message === 'string' ? message : 'Gateway WebSocket 连接失败'));
    });
    opened.addEventListener('close', (event: CloseEvent) => {
      connected = false;
      const error = new Error(`Gateway 连接已关闭（code ${event.code}${event.reason ? `，${event.reason}` : ''}）`);
      if (!settled) settle(error);
      failAll(error);
    });
  });

  return {
    get connected() {
      return connected;
    },
    get hello() {
      return hello;
    },
    start: async () => {
      await openSocket();
      const payload = await requestRaw('connect', {
        minProtocol: OPENCLAW_PROTOCOL_VERSION,
        maxProtocol: OPENCLAW_PROTOCOL_VERSION,
        client: {
          id: OPENCLAW_CLIENT_ID,
          version: OPENCLAW_CLIENT_VERSION,
          platform: process.platform,
          mode: 'backend',
        },
        auth: { token: options.token },
        // 参考客户端缺省 `role:"operator"` + `scopes:["operator.admin"]`；不带它们时
        // `sessions.create` 会回 `missing scope: operator.admin`（真机读数）。
        role: 'operator',
        scopes: ['operator.admin'],
      }, connectTimeoutMs);
      const parsed = readHello(payload);
      if (parsed === null) throw new Error('Gateway 握手失败：connect 响应不是 hello-ok');
      if (parsed.protocol !== OPENCLAW_PROTOCOL_VERSION) {
        throw new Error(`Gateway wire 版本不匹配：期望 v${OPENCLAW_PROTOCOL_VERSION}，实测 v${parsed.protocol}`);
      }
      hello = parsed;
      connected = true;
      return parsed;
    },
    request: <T = unknown>(method: string, params?: unknown): Promise<T> => requestRaw(method, params, requestTimeoutMs) as Promise<T>,
    close: () => {
      connected = false;
      failAll(new Error('Gateway 客户端已关闭'));
      if (socket !== null) {
        try {
          socket.close();
        } catch {
          // 关闭失败不再制造第二次失败；host 会兜底杀进程
        }
        socket = null;
      }
    },
  };
}
