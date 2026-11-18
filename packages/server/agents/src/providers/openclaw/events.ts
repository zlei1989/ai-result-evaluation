/**
 * Gateway 事件 → 本仓的候选级事件 / 消息草稿。
 *
 * 两条输入通道（都来自 `GatewayClient.onEvent`）：
 *   · `chat`：会话显示面（`status` / `delta` / `final` / `aborted` / `error`）；
 *   · `agent`：运行面（`run_status` / `lifecycle` / `assistant` / `thinking` / `tool` / `item` /
 *     `plan` / `usage` / `stdout` / `stderr` / `notice`）。
 *
 * 内容级消息**只从 `agent` 取**：`chat.delta` 与 `agent.assistant` 是同一段的两个投影，两个都喂给
 * 合并器会得到两条载体（界面重复）。`chat` 只负责状态、终态与最终答复兜底。
 *
 * 投影失败的边界：任何一格读不出来都返回空投影或日志，不抛——骨架的 `consume` 不接异常，
 * 一条坏负载不该毁掉整行。
 */
import type { AgentFailure } from '../../errors';
import { classifyAgentFailure } from '../../errors';
import { logDraft, unknownEventDraft } from '../../emit';
import { toolCallBlockDraft, toolResultBlockDraft, type MessageDraft } from '../../message';
import { asRecord, readString } from '../../json';
import type { TurnProjection } from '../../turn';
import type { AgentKind } from '../../types';
import type { OpenClawGatewayEvent } from './protocol';

/** 本次 run 的投影状态；由 `index.ts` 建一份并全程携带 */
export interface OpenClawRunState {
  kind: AgentKind;
  baseUrl: string;
  mainSessionKey: string;
  turns: number;
  roundTrip: number;
  finalText: string | null;
  stopReason: string | null;
  aborted: boolean;
  /** 终止是适配器发起的（用户 / 看门狗），不是厂商自己收的场 */
  cancelRequested: boolean;
  /** 终止时用来 abort 骨架控制器；由 `start` 注入 */
  abortController: AbortController | null;
  /** 已见过的 message / item id：只丢完全重复的负载 */
  seen: Set<string>;
  /** 这一份状态归属的子会话（主会话为 null）；实时子事件投影到消息时用它 */
  subagentId: string | null;
  /** 已经投出消息的 wire 工具 callId：没有调用的结果不能落成孤立结果 */
  wireToolCalls: Set<string>;
}

/** 一条原始事件：Gateway 事件、收尾日志、最终历史（历史由 `finalize` 消费） */
export type OpenClawRawEvent =
  | { kind: 'gateway'; event: OpenClawGatewayEvent }
  | { kind: 'log'; stream: 'stdout' | 'stderr'; text: string; summary?: string }
  | { kind: 'error'; message: string }
  | { kind: 'history'; history: unknown };

/** 造一份 run 状态 */
export function createOpenClawRunState(input: {
  kind: AgentKind;
  baseUrl: string;
  mainSessionKey: string;
  subagentId?: string | null;
}): OpenClawRunState {
  return {
    kind: input.kind,
    baseUrl: input.baseUrl,
    mainSessionKey: input.mainSessionKey,
    subagentId: input.subagentId ?? null,
    turns: 0,
    roundTrip: 0,
    finalText: null,
    stopReason: null,
    aborted: false,
    cancelRequested: false,
    abortController: null,
    seen: new Set(),
    wireToolCalls: new Set(),
  };
}

/** 空投影：没有内容可交，但保持 `turns` 等格的原值 */
function empty(state: OpenClawRunState): TurnProjection {
  return { drafts: [], tokens: null, turns: state.turns === 0 ? null : state.turns, failure: null };
}

/** 从 content 数组里取第一段可读文本（`chat.final` / history 共用） */
export function textOfContent(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const item of content) {
    const block = asRecord(item);
    const type = readString(block, 'type');
    if (type === 'text') {
      const text = readString(block, 'text');
      if (text !== null) parts.push(text);
    }
  }
  return parts.length === 0 ? null : parts.join('');
}

/** 一条 assistant 文本草稿；`delta` 与 `snapshot` 走同一份块标识 */
function assistantDraft(
  text: string,
  chunk: 'delta' | 'snapshot',
  itemId: string | null,
  state: OpenClawRunState,
  raw: unknown,
): MessageDraft {
  return {
    vendorId: itemId,
    role: 'assistant',
    source: 'wire',
    roundTrip: Math.max(state.roundTrip, 1),
    turn: null,
    step: null,
    parentCallId: null,
    subagentId: state.subagentId,
    chunk,
    blocks: [{
      phase: chunk,
      identity: { kind: 'index', index: 0 },
      block: { type: 'text', text },
    }],
    usage: null,
    raw,
  };
}

/** 一条 thinking 草稿（块序号 0；与文本块错开，避免同一载体上互相覆盖） */
function thinkingDraft(
  text: string | null,
  chunk: 'delta' | 'snapshot',
  itemId: string | null,
  state: OpenClawRunState,
  raw: unknown,
): MessageDraft {
  return {
    vendorId: itemId,
    role: 'assistant',
    source: 'wire',
    roundTrip: Math.max(state.roundTrip, 1),
    turn: null,
    step: null,
    parentCallId: null,
    subagentId: state.subagentId,
    chunk,
    blocks: [{
      phase: chunk,
      identity: { kind: 'index', index: 1 },
      block: {
        type: 'thinking',
        text,
        textKind: text === null ? 'none' : 'full',
        signature: null,
      },
    }],
    usage: null,
    raw,
  };
}

/** 从 `chat.error` / `agent.error` 造失败归因 */
function failureOf(payload: unknown, state: OpenClawRunState): AgentFailure | null {
  const record = asRecord(payload);
  if (record === null) return null;
  const message = readString(record, 'errorMessage')
    ?? readString(record, 'message')
    ?? readString(asRecord(record['error']), 'message')
    ?? readString(asRecord(record['data']), 'error')
    ?? 'OpenClaw 运行失败（厂商未给出可读原因）';
  return classifyAgentFailure(new Error(message), { kind: state.kind, baseUrl: state.baseUrl });
}

/** `agent.item` / `agent.tool` 的入参：能读到的几种拼法都认，读不到给 `null` */
function toolInputOf(data: Record<string, unknown> | null): unknown {
  const raw = data?.['arguments'] ?? data?.['args'] ?? data?.['input'];
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return raw;
    }
  }
  return raw ?? null;
}

/** 工具调用草稿；`ask_user` 交给 ask-user 模块（那里有完整题面），这里跳过 */
function toolCallDraft(
  data: Record<string, unknown> | null,
  state: OpenClawRunState,
  raw: unknown,
): MessageDraft | null {
  const name = readString(data, 'name');
  const callId = readString(data, 'toolCallId') ?? readString(data, 'itemId');
  if (name === null || callId === null) return null;
  if (name === 'ask_user') return null;
  /**
   * `agent.item` 的 start/end 只有名字、标题与状态，没有参数；参数与结果只在 `chat.history`。
   * 这类事件**不产消息**：产了会得到一条 input=null 的调用，和收尾 history 里同 callId 的
   * 完整调用各成一条，界面上就是「工具调用 × 1 … 结果未采集」（真机 skills_read 的形态）。
   * 带参数的 `agent.tool` 仍照常投。
   */
  const input = toolInputOf(data);
  if (input === null) return null;
  state.wireToolCalls.add(callId);
  return {
    vendorId: callId,
    role: 'assistant',
    source: 'wire',
    roundTrip: Math.max(state.roundTrip, 1),
    turn: null,
    step: null,
    parentCallId: null,
    subagentId: state.subagentId,
    chunk: 'snapshot',
    blocks: [toolCallBlockDraft(callId, name, input, state.kind)],
    usage: null,
    raw,
  };
}

/** 工具结果草稿：只有拿到可读结果才发；没有结果的 `phase:end` 交给收尾 history 补 */
function toolResultDraft(
  data: Record<string, unknown> | null,
  state: OpenClawRunState,
  raw: unknown,
): MessageDraft | null {
  const callId = readString(data, 'toolCallId') ?? readString(data, 'itemId');
  if (callId === null) return null;
  if (!state.wireToolCalls.has(callId)) return null;
  const error = readString(data, 'error');
  const text = error ?? readString(data, 'result') ?? readString(data, 'output');
  if (text === null || text.trim() === '') return null;
  if (readString(data, 'name') === 'ask_user') return null;
  return {
    vendorId: callId,
    role: 'tool',
    source: 'wire',
    roundTrip: Math.max(state.roundTrip, 1),
    turn: null,
    step: null,
    parentCallId: null,
    subagentId: state.subagentId,
    chunk: 'snapshot',
    blocks: [toolResultBlockDraft(callId, text, { isError: error !== null })],
    usage: null,
    raw,
  };
}

/** `agent` 面的事件投影 */
function projectAgentEvent(event: OpenClawGatewayEvent, state: OpenClawRunState): TurnProjection {
  const payload = asRecord(event.payload);
  if (payload === null) return empty(state);
  const stream = readString(payload, 'stream') ?? 'unknown';
  const data = asRecord(payload['data']);
  const base: TurnProjection = {
    drafts: [],
    tokens: null,
    turns: state.turns === 0 ? null : state.turns,
    failure: null,
  };
  switch (stream) {
    case 'assistant': {
      const delta = readString(data, 'delta');
      const text = readString(data, 'text') ?? delta;
      if (text === null || text === '') return base;
      const chunk: 'delta' | 'snapshot' = delta !== null ? 'delta' : 'snapshot';
      return { ...base, messages: [assistantDraft(text, chunk, readString(data, 'itemId'), state, payload)] };
    }
    case 'thinking': {
      const delta = readString(data, 'delta');
      const text = readString(data, 'text') ?? delta;
      if (text === null || text === '') return base;
      const chunk: 'delta' | 'snapshot' = delta !== null ? 'delta' : 'snapshot';
      return { ...base, messages: [thinkingDraft(text, chunk, readString(data, 'itemId'), state, payload)] };
    }
    case 'tool':
    case 'item': {
      const phase = readString(data, 'phase');
      if (phase === 'start' || readString(data, 'kind') === 'tool') {
        const draft = toolCallDraft(data, state, payload);
        return draft === null ? base : { ...base, messages: [draft] };
      }
      if (phase === 'end') {
        const draft = toolResultDraft(data, state, payload);
        return draft === null ? base : { ...base, messages: [draft] };
      }
      return base;
    }
    case 'lifecycle': {
      const phase = readString(data, 'phase');
      if (phase === 'model') {
        state.turns += 1;
        state.roundTrip = state.turns;
        return { ...base, turns: state.turns, roundTripStarted: true };
      }
      if (phase === 'end' && data !== null) {
        state.stopReason = readString(data, 'stopReason') ?? state.stopReason;
        const aborted = data['aborted'] === true;
        if (aborted) {
          state.aborted = true;
          if (!state.cancelRequested) {
            // 厂商自己收的场：让骨架走 canceled 那条路，而不是落 completed
            state.abortController?.abort();
          }
        }
        const reply = asRecord(data['terminalReply']);
        const text = readString(reply, 'text');
        if (text !== null && text.trim() !== '') state.finalText = text;
        return { ...base, turns: state.turns };
      }
      return base;
    }
    case 'usage': {
      // 实时 usage 只有 outputTokens；input / cached 在 history 里。这里只推进轮次，
      // tokens 留 null（契约：绝不用 0 冒充没采到）。
      return base;
    }
    case 'run_status': {
      const phase = readString(data, 'phase');
      if (phase === null) return base;
      return { ...base, drafts: [logDraft('stdout', `Gateway 阶段：${phase}`)], turns: state.turns === 0 ? null : state.turns };
    }
    case 'stdout':
    case 'stderr': {
      const text = readString(data, 'text') ?? readString(data, 'line') ?? '';
      if (text === '') return base;
      return { ...base, drafts: [logDraft(stream === 'stderr' ? 'stderr' : 'stdout', text)] };
    }
    case 'notice': {
      const text = readString(data, 'text') ?? safeString(data);
      return { ...base, drafts: [logDraft('stdout', text)] };
    }
    case 'plan': {
      return base;
    }
    case 'error': {
      return { ...base, failure: failureOf(data, state) };
    }
    default:
      return { ...base, drafts: [unknownEventDraft(event.payload)] };
  }
}

/** `chat` 面的事件投影 */
function projectChatEvent(event: OpenClawGatewayEvent, state: OpenClawRunState): TurnProjection {
  const payload = asRecord(event.payload);
  if (payload === null) return empty(state);
  const chatState = readString(payload, 'state');
  const base: TurnProjection = {
    drafts: [],
    tokens: null,
    turns: state.turns === 0 ? null : state.turns,
    failure: null,
  };
  if (chatState === 'final') {
    const message = asRecord(payload['message']);
    const text = textOfContent(message?.['content']);
    if (text !== null) state.finalText = text;
    state.stopReason = readString(payload, 'stopReason') ?? state.stopReason;
    return base;
  }
  if (chatState === 'aborted') {
    state.aborted = true;
    state.stopReason = readString(payload, 'stopReason') ?? state.stopReason;
    if (!state.cancelRequested) state.abortController?.abort();
    return base;
  }
  if (chatState === 'error') {
    return { ...base, failure: failureOf(payload, state) };
  }
  // delta / status：内容由 `agent` 面投递（同一个投影不喂两次合并器），这里什么都不发
  return base;
}

/** 一条原始事件 → 投影 */
export function projectOpenClawEvent(raw: OpenClawRawEvent, state: OpenClawRunState): TurnProjection {
  if (raw.kind === 'log') return { drafts: [logDraft(raw.stream, raw.text, raw.summary)], tokens: null, turns: null, failure: null };
  if (raw.kind === 'history') return empty(state);
  if (raw.kind === 'error') return { drafts: [], tokens: null, turns: null, failure: classifyAgentFailure(new Error(raw.message), { kind: state.kind, baseUrl: state.baseUrl }) };
  const event = raw.event;
  if (event.event === 'chat') return projectChatEvent(event, state);
  if (event.event === 'agent') return projectAgentEvent(event, state);
  return { drafts: [], tokens: null, turns: null, failure: null };
}

/** 粗序列化：只给日志兜底，不参与任何语义 */
function safeString(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
