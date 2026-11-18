/**
 * OpenClaw Gateway 协议的**窄声明**：只收本适配器真正消费的字段。
 *
 * 为什么不用 `@openclaw/gateway-protocol` 的类型：本仓的口径是「厂商包不进口径、不把厂商类型
 * 带进编译面」——协议是线格式，`asRecord` + `readString` 收窄之后，版本漂移只会让某一格读成
 * `null`，不会让整包 typecheck 失败。Gateway 的 wire version 固定为 4，握手时**显式校验**，
 * 不认识的版本直接报 `AGENT_LOAD_FAILED`，而不是猜字段还在不在。
 *
 * 这里只放**形状**与常量；投影（事件 → 契约）在 `events.ts` / `message.ts`。
 */

/** 本适配器唯一支持并校验的 wire 版本 */
export const OPENCLAW_PROTOCOL_VERSION = 4;

/** 客户端标识：Gateway 的 `client.id` 是闭集，`gateway-client` 是后端客户端那一档 */
export const OPENCLAW_CLIENT_ID = 'gateway-client';

/** 客户端版本号：只进 `connect.client.version`，不参与协议判断 */
export const OPENCLAW_CLIENT_VERSION = 'aieval-1';

/** 连接与握手预算：Gateway 冷启动实测 4–6 s，这里给 3 倍余量 */
export const OPENCLAW_CONNECT_TIMEOUT_MS = 20_000;

/** 单条 RPC 的缺省预算：最重的是 `chat.history` 与 `question.list`，都不该超过 60 s */
export const OPENCLAW_REQUEST_TIMEOUT_MS = 60_000;

/** 一帧 `event`：名字 + 原样负载 */
export interface OpenClawGatewayEvent {
  event: string;
  payload: unknown;
  seq: number | null;
}

/** 一次 RPC 的响应错误（Gateway 的 `res.error`） */
export interface OpenClawGatewayErrorShape {
  code: string;
  message: string;
  retryable?: boolean;
  details?: unknown;
}

/** `hello-ok` 里本适配器要核的几格 */
export interface OpenClawHello {
  protocol: number;
  version: string;
  methods: readonly string[];
  events: readonly string[];
}

/** 会话行（`sessions.create` / `sessions.describe` / `sessions.list` 的公共窄形状） */
export interface OpenClawSessionRow {
  key: string;
  sessionId: string | null;
  agentId: string | null;
  permissionMode: string | null;
  cwd: string | null;
  model: string | null;
  provider: string | null;
  status: string | null;
  hasActiveRun: boolean;
  parentSessionKey: string | null;
  updatedAt: number | null;
}

/** `chat.history` 的一条消息：信封四格 + 原样的 content / usage */
export interface OpenClawHistoryMessage {
  role: string;
  content: unknown;
  usage: unknown;
  provider: string | null;
  model: string | null;
  stopReason: string | null;
  timestamp: number | null;
  id: string | null;
  /** 本次运行归属：`runId` 在 `__openclaw` 下 */
  runId: string | null;
  /** 用户消息的来源：`external_user` 之类 */
  provenance: string | null;
  /** 工具结果条目的配对 id / 工具名 / 是否错误（`role:"toolResult"` 才有） */
  toolCallId?: string | null;
  toolName?: string | null;
  isError?: boolean;
}

/** `chat.history` 的结果 */
export interface OpenClawHistory {
  sessionKey: string;
  sessionId: string | null;
  messages: OpenClawHistoryMessage[];
  hasMore: boolean;
  totalMessages: number | null;
}

/** 一条提问（`question.list` / `question.get` 的 `question` 那一格） */
export interface OpenClawQuestion {
  id: string;
  sessionKey: string | null;
  runId: string | null;
  agentId: string | null;
  createdAtMs: number | null;
  expiresAtMs: number | null;
  status: string | null;
  questions: OpenClawQuestionItem[];
}

/** 提问里的一问 */
export interface OpenClawQuestionItem {
  questionId: string;
  header: string;
  question: string;
  options: Array<{ label: string; description: string | null }>;
  multiSelect: boolean;
  isOther: boolean;
  isSecret: boolean;
}

/** `sessions.list` 的结果里本适配器要的几格 */
export interface OpenClawSessionList {
  sessions: OpenClawSessionRow[];
}

/** 一帧 `res` 的公共窄形状（错误也走这里） */
export interface OpenClawResponseFrame {
  id: string;
  ok: boolean;
  payload: unknown;
  error: OpenClawGatewayErrorShape | null;
}

/** Gateway 的 `auth.token` 在 connect 里的位置（只收本适配器会写的两格） */
export interface OpenClawConnectParams {
  minProtocol: number;
  maxProtocol: number;
  client: {
    id: string;
    version: string;
    platform: string;
    mode: 'backend';
  };
  auth: { token: string };
}

/** 本适配器要调的 RPC 名（集中一处，便于握手时逐条核 features.methods） */
export const OPENCLAW_REQUIRED_METHODS = [
  'sessions.create',
  'sessions.describe',
  'sessions.list',
  'sessions.messages.subscribe',
  'sessions.messages.unsubscribe',
  'sessions.abort',
  'chat.send',
  'chat.history',
  'question.list',
  'question.resolve',
  'skills.status',
] as const;

/** 本适配器要消费的事件名（只用于诊断日志，缺了不阻断——事件是推送面不是请求面） */
export const OPENCLAW_CONSUMED_EVENTS = ['chat', 'agent', 'question.resolved'] as const;
