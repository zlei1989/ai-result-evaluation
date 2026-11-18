/**
 * Gateway `chat.history` → 本仓消息草稿与用量。
 *
 * 为什么收尾以 history 为准：`agent` 面给的是运行期投影（assistant / thinking / item），
 * 它的 tool 结果只有收敛摘要；完整参数、结果正文、custom nested 的提问记录都只在 history 里。
 * 运行期用于「实时滚动」，history 用于「最终账本」，两条入口共用本文件的归一函数。
 *
 * 历史条目的真实形态（2026.11.2 实测）：
 *   · `role:"user"` / `role:"assistant"`（content 是 `{type:"text"|"toolCall"}` 数组）；
 *   · `role:"toolResult"`（`toolCallId` + `toolName` + `content`）；
 *   · `role:"custom"`（`customType:"openclaw.nested-tool.v1"`，content 里是嵌套的 toolCall /
 *     toolResult——`ask_user` 与 `dispatch_action` 都在这里）。
 * 用量在 assistant 条目的 `usage` 上：`{input, cacheRead, output, reasoningTokens?, totalTokens?}`。
 */
import type { UsageTokens } from '@aieval/contracts';
import { addUsage } from '../../usage';
import {
  toolCallBlockDraft,
  toolResultBlockDraft,
  type MessageBlockDraft,
  type MessageDraft,
} from '../../message';
import { asRecord, readNumber, readString } from '../../json';
import type { OpenClawHistory, OpenClawHistoryMessage } from './protocol';
import { textOfContent, type OpenClawRunState } from './events';

/** 从 history 的 `usage` 格读三元组；缺任一项整格 null */
export function usageOfMessage(usage: unknown): UsageTokens | null {
  const record = asRecord(usage);
  if (record === null) return null;
  const input = readNumber(record, 'input');
  const cached = readNumber(record, 'cacheRead');
  const output = readNumber(record, 'output');
  if (input === null || cached === null || output === null) return null;
  const reasoning = readNumber(record, 'reasoningTokens');
  const total = readNumber(record, 'totalTokens') ?? readNumber(record, 'total');
  return {
    input,
    cached,
    output,
    ...(reasoning === null ? {} : { reasoningOutput: reasoning }),
    ...(total === null ? {} : { total }),
  };
}

/** 历史条目里的 `__openclaw` 元数据（run id / 来源） */
function openClawMeta(message: OpenClawHistoryMessage): Record<string, unknown> | null {
  return asRecord((message as unknown as Record<string, unknown>)['__openclaw']);
}

/**
 * 一条 history 条目 → 零到多条消息草稿。
 * `roundTrip` 由调用方给（assistant 条目按出现顺序 1..N；user / tool 沿用最近一次的 roundTrip）。
 */
export function draftsOfHistoryMessage(
  message: OpenClawHistoryMessage,
  roundTrip: number,
  subagentId: string | null,
  state: OpenClawRunState,
): MessageDraft[] {
  const role = message.role;
  const base = {
    vendorId: message.id,
    source: 'session-file' as const,
    roundTrip: Math.max(roundTrip, 1),
    turn: null,
    step: null,
    parentCallId: null,
    subagentId,
    usage: usageOfMessage(message.usage),
    raw: message,
  };
  if (role === 'user') {
    const text = textOfContent(message.content);
    if (text === null || text === '') return [];
    return [{
      ...base,
      role: 'user',
      chunk: 'snapshot',
      usage: null,
      blocks: [{ phase: 'snapshot', identity: { kind: 'index', index: 0 }, block: { type: 'text', text } }],
    }];
  }
  if (role === 'assistant') {
    const blocks: MessageBlockDraft[] = [];
    if (Array.isArray(message.content)) {
      for (const item of message.content) {
        const block = asRecord(item);
        if (block === null) continue;
        const type = readString(block, 'type');
        if (type === 'text') {
          const text = readString(block, 'text');
          if (text !== null && text !== '') {
            blocks.push({ phase: 'snapshot', identity: { kind: 'index', index: 0 }, block: { type: 'text', text } });
          }
          continue;
        }
        if (type === 'thinking') {
          const text = readString(block, 'thinking') ?? readString(block, 'text') ?? readString(block, 'summary');
          blocks.push({
            phase: 'snapshot',
            identity: { kind: 'index', index: 1 },
            block: { type: 'thinking', text: text ?? null, textKind: text === null ? 'none' : 'full', signature: null },
          });
          continue;
        }
        if (type === 'toolCall') {
          const callId = readString(block, 'id');
          const name = readString(block, 'name');
          if (callId !== null && name !== null) {
            // ask_user 的题面由 ask-user 模块补（它会从 question 记录里取完整问题），这里跳过
            if (name !== 'ask_user') blocks.push(toolCallBlockDraft(callId, name, block['arguments'] ?? null, state.kind));
          }
        }
      }
    } else {
      const text = textOfContent(message.content);
      if (text !== null && text !== '') {
        blocks.push({ phase: 'snapshot', identity: { kind: 'index', index: 0 }, block: { type: 'text', text } });
      }
    }
    if (blocks.length === 0) return [];
    return [{ ...base, role: 'assistant', chunk: 'snapshot', blocks }];
  }
  if (role === 'toolResult') {
    const callId = message.toolCallId ?? null;
    if (callId === null) return [];
    const text = textOfContent(message.content) ?? '';
    return [{
      ...base,
      role: 'tool',
      chunk: 'snapshot',
      usage: null,
      blocks: [toolResultBlockDraft(callId, text, { isError: message.isError === true })],
    }];
  }
  if (role === 'custom') {
    // nested-tool 的 content 里是 toolCall / toolResult 的混排。`ask_user` 的题面由 ask-user 模块
    // 以 question.id 为 callId 物化；这里再投一遍会出现两条不同 id 的 ask-user 调用（套件会红）。
    // 其余 nested 工具（dispatch_action）的外层调用已在 assistant/toolResult 里，故整段跳过。
    return [];
  }
  return [];
}

/** 一次 history 的归一产物 */
export interface OpenClawHistoryProjection {
  drafts: MessageDraft[];
  tokens: UsageTokens | null;
  turns: number;
  /** 有 assistant 条目但用量缺格 */
  usageMissing: boolean;
  finalText: string | null;
}

/** 把一份 history 折成消息草稿 + 合计用量 + 轮次 */
export function projectHistory(
  history: OpenClawHistory,
  state: OpenClawRunState,
  subagentId: string | null = null,
): OpenClawHistoryProjection {
  const drafts: MessageDraft[] = [];
  let tokens: UsageTokens | null = null;
  let usageMissing = false;
  let turns = 0;
  let finalText: string | null = null;
  let lastRound = 1;
  for (const message of history.messages) {
    const role = message.role;
    if (role === 'assistant') {
      turns += 1;
      lastRound = turns;
      const text = textOfContent(message.content);
      if (text !== null && text.trim() !== '') finalText = text;
      const usage = usageOfMessage(message.usage);
      if (usage === null) {
        usageMissing = true;
      } else {
        tokens = tokens === null ? usage : addUsage(tokens, usage);
      }
    }
    drafts.push(...draftsOfHistoryMessage(message, lastRound, subagentId, state));
  }
  return {
    drafts,
    tokens: usageMissing ? null : tokens,
    turns,
    usageMissing,
    finalText,
  };
}

/** 从一条 history 里取最终答复的兜底：最后一条有正文的 assistant 条目 */
export function finalTextOfHistory(history: OpenClawHistory): string | null {
  for (let index = history.messages.length - 1; index >= 0; index -= 1) {
    const message = history.messages[index];
    if (message === undefined || message.role !== 'assistant') continue;
    const text = textOfContent(message.content);
    if (text !== null && text.trim() !== '') return text;
  }
  return null;
}

/** 从 history 取运行归属（`__openclaw.runId`），用于确认这条消息属于本次 run */
export function runIdOfHistoryMessage(message: OpenClawHistoryMessage): string | null {
  return readString(openClawMeta(message), 'runId');
}

/** 历史条目的时间戳（毫秒） */
export function timestampOfHistoryMessage(message: OpenClawHistoryMessage): number | null {
  return message.timestamp;
}
