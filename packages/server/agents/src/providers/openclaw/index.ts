/**
 * OpenClaw 适配器：宿主 `openclaw gateway` + Gateway RPC（wire v4）。
 *
 * 为什么不是 `agent exec`：那是批式入口——没有流式事件、没有会话 id 入参、没有 ask_user / 人工注入，
 * 对齐不了 `AgentRunInput` 的交互面。Gateway 的 `sessions.create` / `chat.send` / `agent` 事件 /
 * `chat.history` / `question.*` / `sessions.abort` 覆盖了运行、消息、提问、终止四条主通路。
 *
 * 三条与另外四家**形态不同**的地方，先读再改：
 *   1. **host 是跨 run 复用的**：一个默认 Gateway RSS 约 1.6 GB，每 run 一个会 OOM；池按环境键复用，
 *      同环境的 run 只多一条 session。`configHome` 因此**不是每 run 独立目录**（本仓契约的明确偏离，
 *      登记在 `docs/protocols/openclaw.md`）。
 *   2. **权限档靠工具 deny 列表表达**：只读档用 `permissionMode:"full"` 放开读边界（要读 cwd 之外的
 *      执行记录），再用 deny 把写 / 执行 / 派发 / ask_user 全部拿掉；原生 `read-only` 读不到
 *      `extraReadPaths`，不采用。
 *   3. **结构化输出没有原生通道**：首轮提示词追加 schema，修正轮用 `TurnStart.continue` 在同一
 *      session 里 `chat.send`；`applied.structuredOutput` 恒 false。
 */
import { randomUUID } from 'node:crypto';
import { createLogger } from '@aieval/core';
import type { SubagentRecord, VendorSkill } from '@aieval/contracts';
import { namedVendorSkill } from '@aieval/contracts';
import { logDraft, vendorSystemDraft, type AgentEventDraft } from '../../emit';
import { createDisposer } from '../../release';
import { runTurn, type TurnContext, type TurnFinalize, type TurnProjection, type TurnStart } from '../../turn';
import type { AgentProvider, AgentRunInput, AgentRunResult } from '../../types';
import { asRecord, readNumber, readString } from '../../json';
import { startOpenClawAskUserPolling, type OpenClawAskUserPoller } from './ask-user';
import { startOpenClawInjection, type OpenClawInjectionDriver } from './injection';
import { collectOpenClawChildren, startOpenClawChildPolling, type OpenClawChildPoller, type OpenClawChildrenSummary } from './subagents';
import {
  createOpenClawRunState,
  projectOpenClawEvent,
  type OpenClawRawEvent,
  type OpenClawRunState,
} from './events';
import {
  projectHistory,
  type OpenClawHistoryProjection,
} from './message';
import {
  OPENCLAW_PROVIDER_ID,
  type OpenClawEnvironment,
} from './gateway-config';
import { acquireOpenClawHost, releaseOpenClawHost, disposeOpenClawHosts, type OpenClawHost } from './gateway-host';
import { openClawPermissionOptions } from './permission';
import { openClawPromptWithSchema } from './structured-output';
import { registerAgentHostDisposer } from '../../host-hooks';
import {
  type OpenClawHistory,
  type OpenClawHistoryMessage,
  type OpenClawSessionRow,
} from './protocol';

const logger = createLogger('agents/oc');

/** `sessions.create` 等 agent 数据库启动检查的预算（毫秒）：Gateway 的 listener 先于 sessions 就绪 */
export const OPENCLAW_SESSION_READY_TIMEOUT_MS = 30_000;

/** 宿主停机时回收全部 Gateway（跨 run 池，不在任何一次 run 的句柄里） */
registerAgentHostDisposer(disposeOpenClawHosts);

/** 一次 run 收尾时已落定的历史 / 子任务 / 技能事实 */
interface OpenClawFinalFacts {
  projection: OpenClawHistoryProjection;
  children: OpenClawChildrenSummary;
  skills: VendorSkill[];
  /** 厂商**有效工具表**（含 MCP 工具）；null = 这次没采到，不能拿调用历史冒充 */
  effectiveToolNames: string[] | null;
}

/** 本次 run 的跨 segment 状态 */
interface OpenClawRunContext {
  host: OpenClawHost;
  sessionKey: string;
  state: OpenClawRunState;
  final: OpenClawFinalFacts | null;
  /** 已实时投出的子任务行（`subagentId` → 最后一条）：收尾只补**带新事实**的那一份 */
  liveSubagents: Map<string, SubagentRecord>;
  /** 第一段才释放 host；续接段共用 */
  release: () => void;
}

/** 一条异步队列：`agent`/`chat` 事件由 socket 回调推入，`TurnStart.stream` 消费 */
interface AsyncQueue<T> {
  push: (item: T) => void;
  close: () => void;
  iterate: () => AsyncGenerator<T>;
}

function createAsyncQueue<T>(): AsyncQueue<T> {
  const items: T[] = [];
  let waiter: ((result: IteratorResult<T>) => void) | null = null;
  let closed = false;
  const flush = (): void => {
    if (waiter === null) return;
    const next = items.shift();
    if (next !== undefined) {
      const resolve = waiter;
      waiter = null;
      resolve({ value: next, done: false });
      return;
    }
    if (closed) {
      const resolve = waiter;
      waiter = null;
      resolve({ value: undefined, done: true });
    }
  };
  return {
    push: (item) => {
      if (closed) return;
      items.push(item);
      flush();
    },
    close: () => {
      closed = true;
      flush();
    },
    iterate: async function* () {
      while (true) {
        if (items.length > 0) {
          const next = items.shift() as T;
          yield next;
          continue;
        }
        if (closed) return;
        const result = await new Promise<IteratorResult<T>>((resolve) => {
          waiter = resolve;
          flush();
        });
        if (result.done === true) return;
        yield result.value;
      }
    },
  };
}

/** 收窄 `chat.history` 的一条消息 */
function readHistoryMessage(raw: unknown): OpenClawHistoryMessage | null {
  const record = asRecord(raw);
  const role = readString(record, 'role');
  if (role === null) return null;
  const meta = asRecord(record?.['__openclaw']);
  return {
    role,
    content: record?.['content'],
    usage: record?.['usage'],
    provider: readString(record, 'provider'),
    model: readString(record, 'model'),
    stopReason: readString(record, 'stopReason'),
    timestamp: readNumber(record, 'timestamp'),
    id: readString(meta, 'id') ?? readString(record, 'id'),
    runId: readString(meta, 'runId'),
    provenance: readString(asRecord(record?.['provenance']), 'kind'),
    toolCallId: readString(record, 'toolCallId'),
    toolName: readString(record, 'toolName'),
    isError: record?.['isError'] === true,
  };
}

/** 读一份 history；失败给 null（收尾失败不改变结论） */
async function readHistory(host: OpenClawHost, sessionKey: string): Promise<OpenClawHistory | null> {
  try {
    const payload = await host.request('chat.history', { sessionKey, limit: 500 });
    const record = asRecord(payload);
    const messages = record?.['messages'];
    if (!Array.isArray(messages)) return null;
    return {
      sessionKey: readString(record, 'sessionKey') ?? sessionKey,
      sessionId: readString(record, 'sessionId'),
      messages: messages.flatMap((raw) => {
        const message = readHistoryMessage(raw);
        return message === null ? [] : [message];
      }),
      hasMore: record?.['hasMore'] === true,
      totalMessages: readNumber(record, 'totalMessages'),
    };
  } catch (error) {
    logger.warn('读取会话历史失败（本次运行的消息/用量按未采到处置）', { sessionKey, error });
    return null;
  }
}

/** 读厂商侧技能清单；失败给空数组（不编来源） */
async function readSkills(host: OpenClawHost): Promise<VendorSkill[]> {
  try {
    const payload = await host.request('skills.status', {});
    const record = asRecord(payload);
    const list = Array.isArray(record?.['skills']) ? record['skills'] : Array.isArray(payload) ? payload : [];
    const names = new Set<string>();
    for (const item of list) {
      const entry = asRecord(item);
      const name = readString(entry, 'name');
      if (name !== null && name !== '') names.add(name);
    }
    return [...names].map((name) => namedVendorSkill(name));
  } catch (error) {
    logger.debug('skills.status 读取失败（技能清单按未采到处置）', { error });
    return [];
  }
}

/**
 * 读厂商**有效工具表**（`tools.effective`）：这是候选级 MCP 观测格的判据通道。
 *
 * 为什么不能拿 `chat.history` 里的调用名：模型没调用过的 MCP 工具不会出现在历史里，而观测格
 * 把「表在、里面没有它」读成失败 ⇒ 配了但这一轮没用到的 context7 / playwright 会被误判成
 * `AGENT_MCP_UNAVAILABLE`。`tools.effective` 给的是**这一 session 当前可用的工具**（含已发现的
 * MCP 工具），与「用没用过」无关。
 *
 * 返回 null 的两种情形：RPC 失败；响应明确说 MCP 还没连上 / 还没列出来（`notices` 里的
 * `mcp-not-*`）。后者是**判据不足**，不是「没有」——宁可记 unverified，也不能让整行失败。
 */
async function readEffectiveTools(host: OpenClawHost, sessionKey: string): Promise<string[] | null> {
  try {
    const payload = await host.request('tools.effective', { sessionKey });
    const record = asRecord(payload);
    const notices = Array.isArray(record?.['notices']) ? record['notices'] : [];
    for (const notice of notices) {
      const id = readString(asRecord(notice), 'id') ?? '';
      if (id.startsWith('mcp-not-')) return null;
    }
    const groups = Array.isArray(record?.['groups']) ? record['groups'] : [];
    const names = new Set<string>();
    for (const group of groups) {
      const rawTools = asRecord(group)?.['tools'];
      const tools = Array.isArray(rawTools) ? rawTools : [];
      for (const raw of tools) {
        const tool = asRecord(raw);
        if (tool?.['deniedBySession'] === true) continue;
        const id = readString(tool, 'id');
        if (id === null || id === '') continue;
        // OpenClaw 的 MCP 工具 id 是 `server__tool`（不带 `mcp__`）；候选级观测格的共享匹配器
        // 认的是 `mcp__<server>__<tool>`。这里补回统一前缀，核心工具保持原 id。
        if (readString(tool, 'source') === 'mcp') {
          const server = readString(tool, 'mcpServer');
          const toolName = readString(tool, 'mcpToolName');
          names.add(server !== null && toolName !== null
            ? `mcp__${server}__${toolName}`
            : id.startsWith('mcp__') ? id : `mcp__${id}`);
        } else {
          names.add(id);
        }
      }
    }
    return [...names].sort();
  } catch (error) {
    logger.warn('tools.effective 读取失败（MCP 观测按未验证处置，不冒充工具表）', { sessionKey, error });
    return null;
  }
}

/** 收窄一行会话（resume 校验用） */
function readSessionRow(raw: unknown): OpenClawSessionRow | null {
  const record = asRecord(raw);
  const key = readString(record, 'key');
  if (key === null) return null;
  return {
    key,
    sessionId: readString(record, 'sessionId'),
    agentId: readString(record, 'agentId'),
    permissionMode: readString(record, 'permissionMode'),
    cwd: readString(record, 'spawnedCwd') ?? readString(record, 'sessionRoot'),
    model: readString(record, 'model'),
    provider: readString(record, 'modelProvider') ?? readString(record, 'provider'),
    status: readString(record, 'status'),
    hasActiveRun: record?.['hasActiveRun'] === true,
    parentSessionKey: readString(record, 'parentSessionKey'),
    updatedAt: readNumber(record, 'updatedAt'),
  };
}

/** resume 校验：会话必须存在，否则抛中文错（不静默开新会话） */
async function assertResumable(host: OpenClawHost, sessionKey: string): Promise<void> {
  try {
    const payload = await host.request('sessions.describe', { key: sessionKey });
    const row = readSessionRow(asRecord(payload)?.['row'] ?? payload);
    if (row !== null) return;
  } catch {
    // describe 不可用/会话缺失：退到列表里找
  }
  try {
    const payload = await host.request('sessions.list', { limit: 500 });
    const rows = Array.isArray(asRecord(payload)?.['sessions']) ? asRecord(payload)?.['sessions'] as unknown[] : [];
    if (rows.some((raw) => readString(asRecord(raw), 'key') === sessionKey)) return;
  } catch {
    // 列表也读不到：按不可续接处理
  }
  throw new Error(
    `[agents] OpenClaw 的续接会话不存在：${sessionKey}——`
    + '本次运行不静默开新会话；请确认上一轮的 host state 目录仍在，或去掉 resume 重跑',
  );
}

/** 一段活动区间（首轮或修正轮）的构造 */
async function startSegment(
  input: AgentRunInput,
  context: TurnContext,
  run: OpenClawRunContext,
  prompt: string,
  options: { first: boolean; queueMode?: 'steer' | 'followup' | 'interrupt' },
): Promise<TurnStart> {
  const host = run.host;
  const state = run.state;
  const queue = createAsyncQueue<OpenClawRawEvent>();
  let finished = false;
  let finishedResolve: (() => void) | null = null;
  const finishedPromise = new Promise<void>((resolve) => {
    finishedResolve = resolve;
  });
  let poller: OpenClawAskUserPoller | null = null;
  let childPoller: OpenClawChildPoller | null = null;
  let injection: OpenClawInjectionDriver | null = null;
  /** 本段的 runId：收尾读 history 时用它把**上一段/续接前**的消息剔掉 */
  let currentRunId: string | null = null;

  const finish = async (): Promise<void> => {
    if (finished) return;
    finished = true;
    if (poller !== null) await poller.stop();
    childPoller?.stop();
    if (injection !== null) injection.stop();
    const rawHistory = await readHistory(host, run.sessionKey);
    // 同一 session 的 history 含此前所有段（续接）的消息；计量与轮次只算**本段**。
    // `runId` 缺席的条目保留（老数据可能没有这一格），带别的 runId 的条目丢掉。
    const history = rawHistory === null || currentRunId === null
      ? rawHistory
      : {
        ...rawHistory,
        messages: rawHistory.messages.filter((message) => message.runId === null || message.runId === currentRunId),
      };
    if (history === null) {
      queue.push({ kind: 'error', message: 'OpenClaw 会话历史读取失败（本次运行的消息与用量未采到）' });
      queue.close();
      finishedResolve?.();
      return;
    }
    const projection = projectHistory(history, state);
    const children = await collectOpenClawChildren(host, run.sessionKey, state);
    const skills = await readSkills(host);
    const effectiveToolNames = await readEffectiveTools(host, run.sessionKey);
    state.finalText = state.finalText ?? projection.finalText;
    state.turns = Math.max(state.turns, projection.turns);
    run.final = { projection, children, skills, effectiveToolNames };
    queue.push({ kind: 'history', history });
    queue.close();
    finishedResolve?.();
  };

  const listener = host.onEvent((event) => {
    if (finished) return;
    const payload = asRecord(event.payload);
    const sessionKey = readString(payload, 'sessionKey');
    if (sessionKey !== null && sessionKey !== run.sessionKey) return;
    queue.push({ kind: 'gateway', event });
    if (event.event === 'chat') {
      const chatState = readString(payload, 'state');
      if (chatState === 'final' || chatState === 'error' || chatState === 'aborted') void finish();
      return;
    }
    if (event.event === 'agent') {
      const data = asRecord(payload?.['data']);
      if (readString(payload, 'stream') === 'lifecycle' && readString(data, 'phase') === 'end') void finish();
    }
  });

  try {
    await host.request('sessions.messages.subscribe', { key: run.sessionKey });
  } catch (error) {
    logger.debug('会话消息订阅失败（事件仍可能由连接级推送到达）', { sessionKey: run.sessionKey, error });
  }

  injection = startOpenClawInjection({ host, sessionKey: run.sessionKey, port: context.inject });

  let sent: unknown;
  try {
    sent = await host.request('chat.send', {
      sessionKey: run.sessionKey,
      message: prompt,
      idempotencyKey: `aieval-openclaw-${randomUUID()}`,
      ...(options.queueMode === undefined ? {} : { queueMode: options.queueMode }),
    });
  } catch (error) {
    if (injection !== null) injection.stop();
    listener();
    queue.close();
    // 起手失败没有 dispose 可走：host 引用必须在这里还回池（否则一次失败就把一个 host 永久占住）
    run.release();
    throw error;
  }
  const sentRecord = asRecord(sent);
  const runId = readString(sentRecord, 'runId');
  currentRunId = runId;
  // 轮询器必须在 `chat.send` 之后建：先建再 stop/recreate 会在 stop 里把刚出现的 pending 问题 cancel 掉。
  poller = startOpenClawAskUserPolling({
    host,
    sessionKey: run.sessionKey,
    runId,
    state,
    askUser: context.askUser,
    emitMessage: context.emitMessage,
    subagentOf: (key) => (key === run.sessionKey ? null : key),
  });
  // 子会话在主会话还在跑时就要出现在账本里：轮询 `sessions.list` + 子会话 history，
  // 先投 running 的 SubagentRecord，再逐条投新增子消息；收尾时 `collectOpenClawChildren` 只补终态。
  childPoller = startOpenClawChildPolling({
    host,
    mainKey: run.sessionKey,
    state,
    emitMessage: context.emitMessage,
    emitSubagent: (record) => {
      const prior = run.liveSubagents.get(record.subagentId);
      // 同一身份的重复快照只允许带新事实；时间戳/格式化差异用 JSON 比较，逐格相同就丢掉
      if (prior !== undefined && JSON.stringify(prior) === JSON.stringify(record)) return;
      run.liveSubagents.set(record.subagentId, record);
      context.emitSubagent(record);
    },
  });
  if (readString(sentRecord, 'status') === 'error') {
    queue.push({ kind: 'error', message: readString(sentRecord, 'error') ?? 'chat.send 返回 error' });
    void finish();
  }

  const dispose = createDisposer(async () => {
    if (!finished) await finish();
    listener();
    try {
      await host.request('sessions.messages.unsubscribe', { key: run.sessionKey });
    } catch {
      // 退订失败不影响回收
    }
    run.release();
  });

  return {
    stream: queue.iterate(),
    interrupt: () => {
      state.cancelRequested = true;
      void host.request('sessions.abort', { key: run.sessionKey, ...(runId === null ? {} : { runId }) }).catch((error) => {
        logger.warn('中止 Gateway run 失败（交给释放兜底）', { sessionKey: run.sessionKey, error });
      });
    },
    dispose,
    finalize: () => buildFinalize(run),
    ...(options.first
      ? {
        continue: async (nextPrompt: string) => {
          // 修正轮：同一 session 再起一段；`dispose` 仍由首轮持有（release 只会发生一次）
          return startSegment(input, context, run, nextPrompt, { first: false });
        },
      }
      : {}),
    project: (raw: unknown, turnState): TurnProjection => {
      const projection = projectOpenClawEvent(raw as OpenClawRawEvent, state);
      // 骨架的 `state.finalText` 只由适配器的 `project` 写（结果那一格读它）；本适配器的终态
      // 在 `finish` 里才落定，故每条投影都同步一次，`history` 那条事件保证最后到达。
      if (state.finalText !== null) turnState.finalText = state.finalText;
      return projection;
    },
  };
}

/** 收尾：把已落定的历史 / 子任务 / 技能折成 `TurnFinalize` */
function buildFinalize(run: OpenClawRunContext): TurnFinalize {
  const facts = run.final;
  const drafts: AgentEventDraft[] = [];
  if (facts !== null) {
    if (facts.effectiveToolNames !== null || facts.skills.length > 0) {
      drafts.push(vendorSystemDraft({
        tools: facts.effectiveToolNames,
        slashCommands: null,
        agents: null,
        mcpServers: null,
        mcpChannel: 'vendor-tool-table',
        permissionMode: 'full',
        outputStyle: null,
        ...(facts.skills.length === 0 ? {} : { skills: facts.skills }),
      }));
    }
    if (facts.projection.usageMissing) {
      drafts.push(logDraft('stderr', '[WARN] OpenClaw 会话里有 assistant 条目缺用量：本次运行 tokens 记 null（不填 0）'));
    }
    if (facts.children.incomplete) {
      drafts.push(logDraft('stderr', '[WARN] OpenClaw 子会话用量读取不完整：subagentTokens / subagentTurns 同刻记 null'));
    }
  }
  return {
    drafts,
    messages: [...(facts?.projection.drafts ?? []), ...(facts?.children.messages ?? [])],
    subagents: (facts?.children.records ?? []).filter((record) => {
      const prior = run.liveSubagents.get(record.subagentId);
      return prior === undefined || JSON.stringify(prior) !== JSON.stringify(record);
    }),
    tokens: facts?.projection.tokens ?? null,
    subagentTokens: facts?.children.tokens ?? null,
    subagentTurns: facts?.children.turns ?? null,
    turns: facts?.projection.turns ?? null,
    sessionId: run.sessionKey,
    applied: { structuredOutput: false },
  };
}

/** 一次 run 的入口 */
async function runOpenClaw(input: AgentRunInput, context: TurnContext): Promise<TurnStart> {
  const permission = openClawPermissionOptions(input.permission, input.webSearch);
  if (input.modelRetries !== undefined) {
    logger.warn('OpenClaw Gateway 没有 per-run 重试 RPC：本次忽略 modelRetries，使用厂商默认', { modelRetries: input.modelRetries });
  }
  const environment: OpenClawEnvironment = {
    route: input.route,
    permission: input.permission,
    // 候选级 Web Search：决定 host 配置的 tools.deny，也进环境键（不同开关不能复用同一 host）
    ...(input.webSearch === undefined ? {} : { webSearch: input.webSearch }),
    ...(input.requestHeaders === undefined ? {} : { requestHeaders: input.requestHeaders }),
    ...(input.mcpServers === undefined ? {} : { mcpServers: input.mcpServers }),
    ...(input.skills === undefined ? {} : { skills: input.skills }),
    skillsDir: null,
  };
  const host = await acquireOpenClawHost(environment);
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    releaseOpenClawHost(host);
  };
  const sessionKey = input.resume?.sessionId ?? `agent:main:aieval-${randomUUID()}`;
  try {
    if (input.resume !== undefined) await assertResumable(host, sessionKey);
    if (input.resume === undefined) {
      const deadline = Date.now() + OPENCLAW_SESSION_READY_TIMEOUT_MS;
      while (true) {
        try {
          await host.request('sessions.create', {
            key: sessionKey,
            agentId: 'main',
            model: `${OPENCLAW_PROVIDER_ID}/${input.route.modelId}`,
            cwd: input.cwd,
            permissionMode: permission.sessionPermissionMode,
            ...(input.effort === undefined ? {} : { thinkingLevel: input.effort }),
          });
          break;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          // Gateway 的 WebSocket listener 先绑定，agent 数据库的启动检查/可写准入随后完成；
          // 这一段窗口内 `sessions.list` 可能已经能读，但 `sessions.create` 仍回这个错。
          const notReady = /has not completed startup inspection|startup inspection and preparation|Sessions remain unavailable/i.test(message);
          if (!notReady || Date.now() >= deadline) throw error;
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      }
    }
  } catch (error) {
    release();
    throw error;
  }
  const state = createOpenClawRunState({ kind: 'oc', baseUrl: input.route.baseUrl, mainSessionKey: sessionKey });
  state.abortController = context.controller;
  const run: OpenClawRunContext = { host, sessionKey, state, final: null, liveSubagents: new Map(), release };
  const prompt = openClawPromptWithSchema(input.prompt, input.outputSchema);
  return startSegment(input, context, run, prompt, { first: true });
}

export const openClawProvider: AgentProvider = {
  kind: 'oc',
  displayName: 'OpenClaw',
  metadata: {
    protocolTypes: ['openai', 'anthropic'],
    capability: {
      cancelMidTurn: true,
      usage: true,
    },
    messageCapability: {
      thinkingText: 'yes',
      thinkingTextKind: 'full',
      toolInput: 'yes',
      toolResult: 'yes',
      subagent: 'yes',
      streamingDelta: 'yes',
      thinkingTextSource: 'wire',
      thinkingTextReason: null,
      toolInputSource: 'wire',
      toolInputReason: null,
      toolResultSource: 'wire',
      toolResultReason: null,
      subagentSource: 'session-file',
      subagentReason: null,
      streamingDeltaSource: 'wire',
      streamingDeltaReason: null,
      notes: [
        '消息走 `agent` 的 assistant / thinking / item 事件与收尾 `chat.history`：两路共用一份归一（`message.ts`），按 roundTrip + 块序号 / callId 合并',
        '工具结果正文以 history 为准；运行期 item 只有收敛摘要，故收尾会补一次快照',
        '子任务行来自 `sessions.list` 的子会话与子会话 history；`parentCallId` 今天给不出，如实 `null`',
        '思考正文来自 `agent.thinking` 与 history 的 thinking 块；厂商只给摘要时 `textKind` 应为 summary（真机复核项）',
        '`applied.structuredOutput` 恒 false：主会话没有原生 schema 通道',
      ],
    },
    injection: {
      mcp: { state: 'yes', reason: null },
      skills: { state: 'yes', reason: null },
      notes: [
        'MCP 走 host 配置的 `mcp.servers`；厂商侧证据是工具表里的 `mcp__*` 工具名（`vendor-tool-table`），不是「connected 状态」',
        'skills 走 `skills.load.extraDirs` + `skills.status`；同名以厂商清单为准',
        'MCP / skills 的定义进 host 环境键：不同注入集各起一个 host',
      ],
    },
    interaction: {
      askUser: 'yes',
      askUserChannel: 'vendor-tool',
      askUserReason: null,
      askUserProofDriver: 'real-path',
      askUserProofDriverReason: null,
      notes: [
        '`ask_user` 由 Gateway 的 question.* 承载：适配器轮询 question.list、把题面物化进账本、答复按 questionId 回填',
        '没有回调时立即 cancel，不让模型挂在无人答的提问上；控制臂由套件的 askResultTools 归一',
      ],
    },
    turnInjection: {
      delivery: {
        round: {
          state: 'off-by-adapter',
          reason: 'not-observed',
          channel: null,
          gate: null,
          experimental: false,
          proofDriver: 'synthetic-fixture',
          proofDriverReason: '实测 queueMode:"steer" 会把在途 run 一起 abort；在真路径确认「无破坏插话」之前不声明能投',
        },
        idle: {
          state: 'yes',
          reason: null,
          channel: 'wire',
          gate: null,
          experimental: false,
          proofDriver: 'real-path',
          proofDriverReason: null,
        },
      },
      retract: {
        round: { state: 'none', reason: 'Gateway 没有按我们铸的 id 撤回在途输入的公开 RPC' },
        idle: { state: 'none', reason: 'Gateway 没有按 id 撤回待投消息的公开 RPC；clearQueued 是整条清' },
      },
      resume: {
        state: 'yes',
        reason: null,
        channel: 'wire',
        gate: null,
        experimental: false,
        proofDriver: 'real-path',
        proofDriverReason: null,
      },
      notes: [
        '投递只接 idle（followup）；round（steer）实测会 abort 在途 run，如实降为 off-by-adapter',
        '撤回两档 none：没有按 id 撤回的 RPC',
        '续接按 session key 复用；缺失时不静默开新会话',
      ],
    },
    timing: {
      runScale: 'minutes',
      notes: [
        '首次 run 含 Gateway 冷启动（实测 4–6 s）；同环境后续 run 复用 host',
        '单 host RSS 实测约 1.6 GB；默认最多 2 个 host',
      ],
    },
    needsMessagesForReasoningEvidence: true,
    reasoningEfforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    /**
     * managed `web_search` 由 Gateway 提供：候选开关打开时从 host 配置的 `tools.deny` 里移除，
     * 关闭 / 未表态时保持 deny。⚠️ 真正搜索需要 host 的 `tools.web.search.provider`（本仓不配），
     * 未配时工具在表里但执行会失败——由「需要模型供应商支持」提示兜住。
     */
    webSearch: true,
  },
  async run(input: AgentRunInput): Promise<AgentRunResult> {
    return runTurn(input, {
      kind: 'oc',
      start: async (context) => runOpenClaw(input, context),
    });
  },
};
