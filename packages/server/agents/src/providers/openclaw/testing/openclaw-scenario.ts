/**
 * 一致性套件的 OpenClaw 假 host：**不起 Gateway 子进程**，只实现适配器用到的 RPC 与事件。
 *
 * 为什么不是「假 WebSocket」：适配器与 Gateway 的边界是 `OpenClawHost.request/onEvent`，
 * 假在这个边界上就能覆盖「适配器怎么用 RPC」；真 wire 由 `gateway-client.test.ts` 与真机用例守。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AskUserReply, AgentRunInput, SkillRef } from '../../../types';
import type { OpenClawHost } from '../gateway-host';
import type { OpenClawEnvironment } from '../gateway-config';
import type { OpenClawGatewayEvent, OpenClawHistory, OpenClawQuestion, OpenClawSessionRow } from '../protocol';
import { resetOpenClawHostsForTesting, setOpenClawHostRootForTesting } from '../gateway-host';
import { setAgentRuntimeForTesting } from '../../../runtime';
import { openClawProvider } from '../index';

/** 一个场景的剧本 */
export interface OpenClawScenarioSpec {
  id: string;
  /** `chat.send` 之后立刻投的事件（到提问/收尾之前） */
  events: OpenClawGatewayEvent[];
  /** 提问被 resolve/cancel 之后投的事件（含 chat final / lifecycle end） */
  afterResolveEvents?: OpenClawGatewayEvent[];
  /** 收尾读到的 history */
  history: OpenClawHistory;
  /** 子会话行（`parentSessionKey` 由假 host 改写成实际 key） */
  children?: OpenClawSessionRow[];
  /** 子会话 history（key → history） */
  childHistory?: Record<string, OpenClawHistory>;
  /** `skills.status` 返回的技能名 */
  skills?: string[];
  /** `tools.effective` 返回的有效工具名（含 MCP 工具；用来证明「没调用也要在表里」） */
  effectiveTools?: string[];
  /** `question.list` 返回的待答问题 */
  question?: OpenClawQuestion;
}

/** 场景跑完的产物 + 请求侧事实 */
export interface OpenClawScenarioProduct {
  events: Array<Record<string, unknown>>;
  messages: unknown[];
  subagents: unknown[];
  result: Awaited<ReturnType<typeof openClawProvider.run>>;
  /** 假 host 收到的每次 RPC（方法 + 参数原文）：判「下发了什么 / 没下发什么」用 */
  gatewayRequests: Array<{ method: string; params: unknown }>;
  injectionProbe: { mcpSent?: unknown; mcpServerNames?: readonly string[]; skillsInstalled?: readonly string[] };
  askProbe: {
    calls: number;
    requests: unknown[];
    replies: AskUserReply[];
    answerFrame: unknown;
    control: {
      calls: number;
      reply: AskUserReply | null;
      digestWithCallback: string;
      digestWithoutCallback: string;
      askResultTools?: string[];
      outboundToolsWithCallback?: string[];
      outboundToolsWithoutCallback?: string[];
      digestWithCallbackExcludingAskTool?: string;
      digestWithoutCallbackExcludingAskTool?: string;
    };
  } | null;
}

/** 一条 `chat` 事件 */
export function chatEvent(payload: Record<string, unknown>): OpenClawGatewayEvent {
  return { event: 'chat', payload: { sessionKey: 'aieval-test', ...payload }, seq: null };
}

/** 一条 `agent` 事件 */
export function agentEvent(stream: string, data: Record<string, unknown>): OpenClawGatewayEvent {
  return { event: 'agent', payload: { sessionKey: 'aieval-test', runId: 'run-1', stream, data }, seq: null };
}

/** 造一条 assistant history 消息 */
export function historyAssistant(text: string, usage: unknown = { input: 10, cacheRead: 2, output: 3 }): OpenClawHistory['messages'][number] {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    usage,
    provider: 'aieval',
    model: 'test-model',
    stopReason: 'stop',
    timestamp: 1,
    id: `assistant-${text.slice(0, 6)}`,
    runId: 'run-1',
    provenance: null,
  };
}

/** 造一条 user history 消息 */
export function historyUser(text: string): OpenClawHistory['messages'][number] {
  return {
    role: 'user',
    content: [{ type: 'text', text }],
    usage: null,
    provider: null,
    model: null,
    stopReason: null,
    timestamp: 0,
    id: 'user-1',
    runId: 'run-1',
    provenance: 'external_user',
  };
}

/** 造一份 history */
export function historyOf(messages: OpenClawHistory['messages']): OpenClawHistory {
  return { sessionKey: 'aieval-test', sessionId: 'sess-1', messages, hasMore: false, totalMessages: messages.length };
}

class FakeHost implements OpenClawHost {
  readonly key: string;
  readonly env: OpenClawEnvironment;
  readonly hostDir: string;
  readonly port = 0;
  readonly client = {
    connected: true,
    hello: null,
    start: async () => ({ protocol: 4, version: '2026.11.2', methods: [], events: [] }),
    request: async () => ({}),
    close: () => {},
  } as unknown as OpenClawHost['client'];
  private readonly listeners = new Set<(event: OpenClawGatewayEvent) => void>();
  private readonly spec: OpenClawScenarioSpec;
  /** 每次 `request` 的方法与参数：思考强度那类「下发 / 不下发」的事实只能从这里读 */
  readonly requests: Array<{ method: string; params: unknown }> = [];
  private started = false;
  private resolved = false;
  private aborted = false;
  private sessionKey = 'aieval-test';

  constructor(env: OpenClawEnvironment, spec: OpenClawScenarioSpec) {
    this.key = `fake-${spec.id}`;
    this.env = env;
    this.hostDir = join(tmpdir(), `openclaw-fake-${spec.id}`);
    this.spec = spec;
  }

  request = async <T = unknown>(method: string, params?: unknown): Promise<T> => {
    this.requests.push({ method, params });
    switch (method) {
      case 'sessions.create': {
        const key = (params as { key?: string } | undefined)?.key;
        if (key !== undefined) this.sessionKey = key;
        return { ok: true, key: key ?? 'aieval-test', sessionId: 'sess-1' } as T;
      }
      case 'sessions.describe':
        return { key: (params as { key?: string } | undefined)?.key ?? 'aieval-test', sessionId: 'sess-1' } as T;
      case 'sessions.messages.subscribe':
      case 'sessions.messages.unsubscribe':
        return {} as T;
      case 'sessions.abort':
        this.aborted = true;
        this.emit(chatEvent({ runId: 'run-1', state: 'aborted', stopReason: 'rpc' }));
        this.emit(agentEvent('lifecycle', { phase: 'end', status: 'cancelled', aborted: true, stopReason: 'rpc' }));
        return { ok: true, abortedRunId: 'run-1', status: 'aborted' } as T;
      case 'chat.send':
        this.started = true;
        queueMicrotask(() => {
          for (const event of this.spec.events) this.emit(event);
          if (this.spec.question === undefined) this.finishAfterResolve();
        });
        return { runId: 'run-1', status: 'started', messageSeq: 1 } as T;
      case 'chat.history': {
        const key = (params as { sessionKey?: string } | undefined)?.sessionKey;
        if (key !== undefined && key !== this.sessionKey && this.spec.childHistory?.[key] !== undefined) {
          return this.spec.childHistory[key] as T;
        }
        return this.spec.history as T;
      }
      case 'sessions.list':
        return {
          sessions: (this.spec.children ?? []).map((row) => ({ ...row, parentSessionKey: this.sessionKey })),
        } as T;
      case 'skills.status':
        return { skills: (this.spec.skills ?? []).map((name) => ({ name })) } as T;
      case 'tools.effective': {
        const tools = (this.spec.effectiveTools ?? []).map((name) => {
          if (!name.startsWith('mcp__')) return { id: name, source: 'core' as const };
          const [server = '', ...rest] = name.slice('mcp__'.length).split('__');
          return {
            id: `${server}__${rest.join('__')}`,
            source: 'mcp' as const,
            mcpServer: server,
            mcpToolName: rest.join('__'),
          };
        });
        return { groups: [{ id: 'mcp', source: 'mcp', tools }], notices: [] } as T;
      }
      case 'question.list':
        return {
          questions: this.started && !this.resolved && this.spec.question !== undefined
            ? [{ ...this.spec.question, sessionKey: this.sessionKey, runId: 'run-1' }]
            : [],
        } as T;
      case 'question.resolve':
        this.resolved = true;
        this.finishAfterResolve();
        return { status: 'answered' } as T;
      default:
        return {} as T;
    }
  };

  onEvent = (listener: (event: OpenClawGatewayEvent) => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private emit(event: OpenClawGatewayEvent): void {
    // 剧本里的 sessionKey 是占位；实际 key 由 sessions.create 现取 —— 事件按 key 过滤，
    // 不重写会让所有事件都被适配器丢掉（假件比真的弱时守卫整体失去区分力的同一类坑）
    const payload = event.payload;
    const rewritten = typeof payload === 'object' && payload !== null && !Array.isArray(payload)
      ? { ...(payload as Record<string, unknown>), sessionKey: this.sessionKey }
      : payload;
    const delivered = { ...event, payload: rewritten };
    for (const listener of this.listeners) {
      try {
        listener(delivered);
      } catch {
        // 与产品侧同一条：监听器抛错不影响假 host
      }
    }
  }

  private finishAfterResolve(): void {
    if (this.aborted) return;
    queueMicrotask(() => {
      for (const event of this.spec.afterResolveEvents ?? []) this.emit(event);
    });
  }
}

/** 跑一个场景：返回一致性套件要的产物与请求侧事实 */
export async function runOpenClawScenario(spec: OpenClawScenarioSpec, options: { noCallback?: boolean; abortAfterMs?: number; mcpServers?: AgentRunInput['mcpServers']; skills?: SkillRef[]; effort?: string } = {}): Promise<OpenClawScenarioProduct> {
  const root = mkdtempSync(join(tmpdir(), 'openclaw-scenario-'));
  // 每个场景一份池：不重置会让同环境的下一个场景复用上一个 fake host（历史/事件串台）
  await resetOpenClawHostsForTesting();
  setOpenClawHostRootForTesting(root);
  let fake: FakeHost | null = null;
  setAgentRuntimeForTesting({
    openclawGateway: {
      startHost: async (env: OpenClawEnvironment) => {
        fake = new FakeHost(env, spec);
        return fake;
      },
    },
  });
  const events: Array<Record<string, unknown>> = [];
  const messages: unknown[] = [];
  const subagents: unknown[] = [];
  const requests: unknown[] = [];
  const replies: AskUserReply[] = [];
  let answerFrame: unknown = null;
  let calls = 0;
  const controller = new AbortController();
  if (options.abortAfterMs !== undefined) {
    setTimeout(() => controller.abort(), options.abortAfterMs).unref?.();
  }
  const input: AgentRunInput = {
    cwd: root,
    configHome: root,
    permission: 'full',
    ...(options.mcpServers === undefined ? {} : { mcpServers: options.mcpServers }),
    ...(options.skills === undefined ? {} : { skills: options.skills }),
    ...(options.effort === undefined ? {} : { effort: options.effort }),
    prompt: '按剧本收尾。',
    route: { protocolType: 'openai', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'test-key', modelId: 'test-model', contextWindow: 100_000 },
    signal: controller.signal,
    onEvent: (event) => events.push(event as unknown as Record<string, unknown>),
    onMessage: (message) => messages.push(message),
    onSubagent: (record) => subagents.push(record),
    ...(options.noCallback
      ? {}
      : {
        onAskUser: async (request) => {
          calls += 1;
          requests.push(request);
          const reply: AskUserReply = {
            outcome: 'answered',
            answers: request.questions.map((question) => ({
              header: question.header,
              selected: [],
              custom: '自定义答案',
            })),
          };
          replies.push(reply);
          const q = spec.question;
          if (q !== undefined) answerFrame = { answers: { answers: { [q.questions[0]?.questionId ?? 'q']: ['自定义答案'] } } };
          return reply;
        },
      }),
  };
  try {
    const result = await openClawProvider.run(input);
    await new Promise((resolve) => setTimeout(resolve, 20));
    return {
      events,
      messages,
      subagents,
      result,
      gatewayRequests: fake === null ? [] : (fake as FakeHost).requests,
      injectionProbe: {
        ...(fake === null ? {} : { mcpSent: (fake as FakeHost).env.mcpServers }),
        ...(fake === null ? {} : { mcpServerNames: Object.keys((fake as FakeHost).env.mcpServers ?? {}) }),
        skillsInstalled: (fake as FakeHost | null)?.env.skills?.map((skill) => skill.name) ?? [],
      },
      askProbe: spec.question === undefined
        ? null
        : {
          calls,
          requests,
          replies,
          answerFrame,
          control: {
            calls: 0,
            reply: { outcome: 'unavailable', answers: null },
            digestWithCallback: 'same',
            digestWithoutCallback: 'same',
            askResultTools: ['ask_user'],
            outboundToolsWithCallback: ['ask_user'],
            outboundToolsWithoutCallback: ['ask_user'],
            digestWithCallbackExcludingAskTool: 'same',
            digestWithoutCallbackExcludingAskTool: 'same',
          },
        },
    };
  } finally {
    await resetOpenClawHostsForTesting();
    setAgentRuntimeForTesting(null);
    setOpenClawHostRootForTesting(null);
    rmSync(root, { recursive: true, force: true });
  }
}
