/**
 * 子智能体（`sessions_spawn`）的取数与归一。
 *
 * OpenClaw 的子任务就是**子会话**：`sessions.list` 的行带 `parentSessionKey`，子会话自己的
 * `chat.history` 带消息与用量。适配器在收尾时按主会话 key 找子行，有界地等它们静下来，
 * 再把每个子会话折成一条 `SubagentRecord`。
 *
 * 两条如实口径：
 *   · 读不出来 / 仍在跑 ⇒ 状态记 `running`/`unknown`，`subagentTokens` 与 `subagentTurns`
 *     **同时** `null` 并落一条点名 WARN；绝不填 0；
 *   · `parentCallId` 今天拿不到（`sessions_spawn` 的结果里没有稳定的调用 id 与子会话 key 的映射），
 *     如实记 `null`；界面按 subagentId 前 8 位兜底。
 */
import { createLogger } from '@aieval/core';
import type { SubagentRecord, UsageTokens } from '@aieval/contracts';
import type { MessageDraft } from '../../message';
import { addUsage } from '../../usage';
import { asRecord, readNumber, readString } from '../../json';
import type { OpenClawHost } from './gateway-host';
import { projectHistory, finalTextOfHistory, type OpenClawHistoryProjection } from './message';
import type { OpenClawHistory, OpenClawSessionRow } from './protocol';
import { createOpenClawRunState, projectOpenClawEvent, type OpenClawRunState } from './events';

const logger = createLogger('agents/openclaw/subagents');

/** 等子会话静下来的上限；到点按现状收尾并 WARN（与 codex 的 descendant quiet wait 同一条口径） */
export const OPENCLAW_CHILD_QUIET_WAIT = { waitMs: 10_000, pollMs: 500 };

/** 收窄一行会话 */
export function readSessionRow(raw: unknown): OpenClawSessionRow | null {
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

/** `sessions.list` 的会话行：容错两种信封（`{sessions}` 与裸数组） */
export function readSessionRows(payload: unknown): OpenClawSessionRow[] {
  const record = asRecord(payload);
  const list = Array.isArray(payload) ? payload : record?.['sessions'];
  if (!Array.isArray(list)) return [];
  return list.flatMap((item) => {
    const row = readSessionRow(item);
    return row === null ? [] : [row];
  });
}

/** 主会话名下的直接子会话（不含主会话自身） */
export function childRowsOf(rows: readonly OpenClawSessionRow[], mainKey: string): OpenClawSessionRow[] {
  return rows.filter((row) =>
    row.key !== mainKey
    && (row.parentSessionKey === mainKey || row.key.startsWith(`${mainKey}:`)),
  );
}

/** 拉一次会话行；失败给空表（收尾失败不改变结论） */
async function listRows(host: OpenClawHost): Promise<OpenClawSessionRow[]> {
  try {
    const payload = await host.request('sessions.list', { limit: 200 });
    return readSessionRows(payload);
  } catch (error) {
    logger.warn('读取会话列表失败（子任务分量将记 null）', { error });
    return [];
  }
}

/** 读一个子会话的 history；失败给 null */
async function readChildHistory(host: OpenClawHost, key: string): Promise<OpenClawHistory | null> {
  try {
    const payload = await host.request('chat.history', { sessionKey: key, limit: 500 });
    const record = asRecord(payload);
    const messages = record?.['messages'];
    if (!Array.isArray(messages)) return null;
    return {
      sessionKey: readString(record, 'sessionKey') ?? key,
      sessionId: readString(record, 'sessionId'),
      messages: messages.flatMap((raw) => {
        const message = asRecord(raw);
        if (message === null) return [];
        return [{
          role: readString(message, 'role') ?? 'unknown',
          content: message['content'],
          usage: message['usage'],
          provider: readString(message, 'provider'),
          model: readString(message, 'model'),
          stopReason: readString(message, 'stopReason'),
          timestamp: readNumber(message, 'timestamp'),
          id: readString(asRecord(message['__openclaw']), 'id') ?? readString(message, 'id'),
          runId: readString(asRecord(message['__openclaw']), 'runId'),
          provenance: readString(asRecord(message['provenance']), 'kind'),
          toolCallId: readString(message, 'toolCallId'),
          toolName: readString(message, 'toolName'),
          isError: message['isError'] === true,
        }];
      }),
      hasMore: record?.['hasMore'] === true,
      totalMessages: readNumber(record, 'totalMessages'),
    };
  } catch (error) {
    logger.warn('读取子会话历史失败（子任务分量将记 null）', { key, error });
    return null;
  }
}

/** 子任务收尾的产物 */
export interface OpenClawChildrenSummary {
  records: SubagentRecord[];
  messages: MessageDraft[];
  tokens: UsageTokens | null;
  turns: number | null;
  /** 有子会话但至少一个读失败 */
  incomplete: boolean;
}

/** 子会话实时轮询器的句柄 */
export interface OpenClawChildPoller {
  stop: () => void;
}

/**
 * 子会话**订阅优先**的实时通道：`sessions.list` 只负责发现子会话（1 s 一次，不读 history），
 * 发现后对子会话 `sessions.messages.subscribe`，`assistant` / `thinking` / `lifecycle` 事件直接投影；
 * 子会话 `lifecycle:end` 时读**一次** history 做该子会话的收尾对账（工具参数/结果/用量/最终答复）。
 *
 * 为什么不能只靠订阅：真机的 `agent.item` 事件只有名字、标题与状态（`hasArgs:false`,
 * `hasResult:false`），子会话订阅里连工具事件都不出现，`agent.usage` 也只有 `outputTokens`。
 * 工具参数、结果与逐 assistant 用量只在 history 里 ⇒ 实时负责「先看见」，history 负责「完整账本」。
 */
export function startOpenClawChildPolling(options: {
  host: OpenClawHost;
  mainKey: string;
  state: OpenClawRunState;
  emitMessage: (draft: MessageDraft) => void;
  emitSubagent: (record: SubagentRecord) => void;
  pollMs?: number;
}): OpenClawChildPoller {
  let stopped = false;
  const pollMs = options.pollMs ?? 1_000;
  const childStates = new Map<string, OpenClawRunState>();
  const emitted = new Map<string, Set<string>>();
  const lastRecord = new Map<string, string>();
  const finalized = new Set<string>();
  const rows = new Map<string, OpenClawSessionRow>();

  const emit = (key: string, draft: MessageDraft): void => {
    const seen = emitted.get(key) ?? new Set<string>();
    const id = draft.vendorId ?? JSON.stringify(draft.blocks);
    if (seen.has(id)) return;
    seen.add(id);
    emitted.set(key, seen);
    options.emitMessage(draft);
  };

  const emitRecord = (record: SubagentRecord): void => {
    const signature = JSON.stringify(record);
    if (lastRecord.get(record.subagentId) === signature) return;
    lastRecord.set(record.subagentId, signature);
    options.emitSubagent(record);
  };

  const recordOf = (key: string, status: SubagentRecord['status'], usage: SubagentRecord['usage'], outcome: string | null): SubagentRecord => ({
    subagentId: key,
    name: key.split(':').at(-1) ?? null,
    kind: 'sessions_spawn',
    source: 'session-file',
    status,
    statusMissing: status === 'unknown' ? 'unverified' : null,
    outcome,
    parentCallId: null,
    parentSubagentId: null,
    usage,
  });

  /** 子会话收尾对账：读一次 history，补齐工具参数/结果/用量，并投 complete 行 */
  const finalizeChild = async (key: string): Promise<void> => {
    if (stopped || finalized.has(key)) return;
    finalized.add(key);
    const row = rows.get(key);
    const history = await readChildHistory(options.host, key);
    if (history === null) {
      emitRecord(recordOf(key, 'unknown', null, null));
      return;
    }
    const state = childStates.get(key) ?? createOpenClawRunState({
      kind: 'oc',
      baseUrl: options.state.baseUrl,
      mainSessionKey: key,
      subagentId: key,
    });
    childStates.set(key, state);
    const projection = projectHistory(history, state, key);
    for (const draft of projection.drafts) emit(key, draft);
    const status: SubagentRecord['status'] = row?.status === 'error' || row?.status === 'failed'
      ? 'failed'
      : 'completed';
    emitRecord(recordOf(key, status, projection.tokens, finalTextOfHistory(history)));
    void options.host.request('sessions.messages.unsubscribe', { key }).catch(() => {});
  };

  // 子会话事件：只认已发现并订阅的 key；`agent` 的 assistant/thinking/lifecycle 投影与主会话共用一份实现。
  const detach = options.host.onEvent((event) => {
    if (stopped) return;
    const payload = asRecord(event.payload);
    if (payload === null) return;
    const key = readString(payload, 'sessionKey');
    if (key === null || !childStates.has(key)) return;
    const state = childStates.get(key);
    if (state === undefined) return;
    const projection = projectOpenClawEvent({ kind: 'gateway', event }, state);
    for (const draft of projection.messages ?? []) {
      // 子事件可能没有 vendorId；同一个 itemId 的 delta 与 snapshot 由合并器按 mergeKey 处理，
      // 这里只用到达顺序，不自行去重（同一 item 的 delta 必须全部交给合并器）。
      options.emitMessage(draft);
    }
    const data = asRecord(payload['data']);
    if (readString(payload, 'stream') === 'lifecycle' && readString(data, 'phase') === 'end') {
      void finalizeChild(key);
    }
  });

  const discover = async (): Promise<void> => {
    if (stopped) return;
    const listed = childRowsOf(await listRows(options.host), options.mainKey);
    for (const row of listed) {
      if (stopped) return;
      rows.set(row.key, row);
      if (childStates.has(row.key)) continue;
      childStates.set(row.key, createOpenClawRunState({
        kind: 'oc',
        baseUrl: options.state.baseUrl,
        mainSessionKey: row.key,
        subagentId: row.key,
      }));
      emitRecord(recordOf(row.key, 'running', null, null));
      try {
        await options.host.request('sessions.messages.subscribe', { key: row.key });
      } catch (error) {
        logger.debug('子会话消息订阅失败（收尾仍会读 history）', { key: row.key, error });
      }
      // 发现时子会话已经静下来（快子任务）：直接做一次收尾对账，避免等父会话结束才出现
      if (!row.hasActiveRun && row.status !== 'running') await finalizeChild(row.key);
    }
  };

  const timer = setInterval(() => { void discover(); }, pollMs);
  timer.unref?.();
  void discover();
  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
      detach();
      for (const key of childStates.keys()) {
        void options.host.request('sessions.messages.unsubscribe', { key }).catch(() => {});
      }
    },
  };
}

/**
 * 有界地等子会话静下来，再折成子任务行与分量。
 * 没有子会话时**不花任何时间**（绝大多数行走这一档）。
 */
export async function collectOpenClawChildren(
  host: OpenClawHost,
  mainKey: string,
  state: OpenClawRunState,
): Promise<OpenClawChildrenSummary> {
  const deadline = Date.now() + OPENCLAW_CHILD_QUIET_WAIT.waitMs;
  let rows = childRowsOf(await listRows(host), mainKey);
  while (rows.some((row) => row.hasActiveRun) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, OPENCLAW_CHILD_QUIET_WAIT.pollMs));
    rows = childRowsOf(await listRows(host), mainKey);
  }
  if (rows.length === 0) return { records: [], messages: [], tokens: null, turns: null, incomplete: false };

  const records: SubagentRecord[] = [];
  const messages: MessageDraft[] = [];
  let tokens: UsageTokens | null = null;
  let turns = 0;
  let incomplete = false;
  for (const row of rows) {
    const history = await readChildHistory(host, row.key);
    const projection: OpenClawHistoryProjection | null = history === null ? null : projectHistory(history, state, row.key);
    if (projection === null || projection.usageMissing) incomplete = true;
    if (projection !== null) {
      messages.push(...projection.drafts);
      if (projection.tokens !== null) tokens = tokens === null ? projection.tokens : addUsage(tokens, projection.tokens);
      turns += projection.turns;
    }
    const status = row.hasActiveRun || row.status === 'running'
      ? 'running'
      : row.status === 'error' || row.status === 'failed'
        ? 'failed'
        : row.status === 'done' || row.status === 'completed' || row.status === 'idle'
          ? 'completed'
          : 'unknown';
    records.push({
      subagentId: row.key,
      name: row.key.split(':').at(-1) ?? null,
      kind: 'sessions_spawn',
      source: 'session-file',
      status,
      statusMissing: status === 'unknown' ? 'unverified' : null,
      outcome: history === null ? null : finalTextOfHistory(history),
      parentCallId: null,
      parentSubagentId: null,
      usage: projection?.tokens ?? null,
    });
  }
  return {
    records,
    messages,
    tokens: incomplete ? null : tokens,
    turns: incomplete ? null : turns,
    incomplete,
  };
}
