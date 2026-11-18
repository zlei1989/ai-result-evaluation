/**
 * OpenClaw 的提问接法：`question.list` 轮询 → 骨架的 `AskUserPort` → `question.resolve`。
 *
 * OpenClaw 没有把 `ask_user` 做成「工具调用结果」直接回传的通道：模型调 `ask_user` 之后，Gateway
 * 落一条 **pending question**（`sessionKey` / `runId` / `questions[]`），谁把它 resolve 掉谁就
 * 决定模型看到什么。于是适配器要做两件事：
 *   1. 把题面**物化进消息账本**（`family:'ask-user'` 的 tool-call）——卡片由那一条驱动，
 *      而这条调用的 id 必须与交给端口的 `callId` 相同，答复那一半才配得上；
 *   2. 把端口交回的答复按 questionId 装帧成 `question.resolve` 的 `answers` 表。
 *
 * 两条零回归口径：
 *   · `ctx.askUser.available === false`（调用方没传回调）⇒ **立即 cancel**，不让模型挂在无人答的
 *     提问上；控制臂的产物差异由一致性套件的 `askResultTools:['ask_user']` 归一；
 *   · 子会话发起的提问按「子智能体不能向用户提问」收场（cancel），并在 `AskUserRequest.subagentId`
 *     上把身份交给回调侧。
 */
import { createLogger } from '@aieval/core';
import type { AskUserQuestion } from '@aieval/contracts';
import { toolPayloadOf } from '../../tool-payload';
import { toolCallBlockDraft, type MessageDraft } from '../../message';
import type { AskUserRequest } from '../../types';
import type { TurnContext } from '../../turn';
import { asRecord, readNumber, readString } from '../../json';
import type { OpenClawQuestion, OpenClawQuestionItem } from './protocol';
import type { OpenClawRunState } from './events';
import type { OpenClawHost } from './gateway-host';

const logger = createLogger('agents/openclaw/ask-user');

/** 轮询间隔：1 s 级足够（人在界面上的反应时间远大于它），又不至于把 Gateway 打成高频请求 */
export const OPENCLAW_QUESTION_POLL_MS = 1_000;

/** 收窄一条 question 记录 */
export function readQuestion(raw: unknown): OpenClawQuestion | null {
  const record = asRecord(raw);
  const id = readString(record, 'id');
  if (id === null) return null;
  const questions = Array.isArray(record?.['questions']) ? record['questions'] : [];
  const items: OpenClawQuestionItem[] = [];
  for (const item of questions) {
    const q = asRecord(item);
    const questionId = readString(q, 'questionId');
    const header = readString(q, 'header');
    const question = readString(q, 'question');
    if (questionId === null || header === null || question === null) continue;
    const options = Array.isArray(q?.['options'])
      ? q['options'].flatMap((option) => {
        const o = asRecord(option);
        const label = readString(o, 'label');
        return label === null ? [] : [{ label, description: readString(o, 'description') }];
      })
      : [];
    items.push({
      questionId,
      header,
      question,
      options,
      multiSelect: q?.['multiSelect'] === true,
      isOther: q?.['isOther'] === true,
      isSecret: q?.['isSecret'] === true,
    });
  }
  if (items.length === 0) return null;
  return {
    id,
    sessionKey: readString(record, 'sessionKey'),
    runId: readString(record, 'runId'),
    agentId: readString(record, 'agentId'),
    createdAtMs: readNumber(record, 'createdAtMs'),
    expiresAtMs: readNumber(record, 'expiresAtMs'),
    status: readString(record, 'status'),
    questions: items,
  };
}

/** 把厂商的问题归一成契约的提问形状（`toolPayloadOf` 是唯一实现；这里只借它一次） */
export function normalizedQuestionsOf(question: OpenClawQuestion): AskUserQuestion[] {
  const payload = toolPayloadOf(
    'ask-user',
    {
      questions: question.questions.map((item) => ({
        header: item.header,
        question: item.question,
        options: item.options,
        multiSelect: item.multiSelect,
        isOther: item.isOther,
        secret: item.isSecret,
      })),
    },
    'oc',
  );
  return payload?.kind === 'ask-user' ? payload.questions : [];
}

/** 一次提问的上下文：谁来 resolve、账本走哪条、run 是哪条 */
export interface OpenClawAskUserPollerOptions {
  host: OpenClawHost;
  sessionKey: string;
  runId: string | null;
  state: OpenClawRunState;
  askUser: TurnContext['askUser'];
  emitMessage: TurnContext['emitMessage'];
  /** 子会话 key → 子智能体身份；主会话返回 null */
  subagentOf: (sessionKey: string) => string | null;
}

export interface OpenClawAskUserPoller {
  stop: () => Promise<void>;
}

/** 把 `AskUserReply` 装成 `question.resolve` 的 answers 表 */
export function answersPayloadOf(
  questions: readonly AskUserQuestion[],
  reply: Awaited<ReturnType<TurnContext['askUser']['ask']>>,
  vendor: readonly OpenClawQuestionItem[],
): { answers: Record<string, string[]> } | null {
  if (reply.outcome !== 'answered' || reply.answers === null) return null;
  const answers: Record<string, string[]> = {};
  for (const answer of reply.answers) {
    const index = questions.findIndex((question) => question.header === answer.header);
    const item = index >= 0 ? vendor[index] : undefined;
    if (item === undefined) continue;
    const selected = [...answer.selected];
    const custom = answer.custom?.trim() ?? '';
    if (item.multiSelect) {
      answers[item.questionId] = custom === '' ? selected : [...selected, custom];
      continue;
    }
    // 单选 + 自由输入 = 覆盖（契约口径）：只发自定义文本，避免厂商看到两个选中项
    answers[item.questionId] = custom === '' ? selected : [custom];
  }
  return { answers };
}

/**
 * 起一个轮询器。返回的 `stop` 幂等；run 收尾时调用。
 * 轮询失败只记 DEBUG：一次 `question.list` 抖动不该打断运行；下一次继续。
 */
export function startOpenClawAskUserPolling(options: OpenClawAskUserPollerOptions): OpenClawAskUserPoller {
  const handled = new Set<string>();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight = false;

  const emitAskCall = (question: OpenClawQuestion, questions: AskUserQuestion[]): string => {
    // 账本那一条的 id 与端口的 callId 必须同源：用 question.id（厂商侧唯一的提问身份）。
    // 这样编排层的答复那一半按同一个 id 回填，不会出现「有卡片没答案」。
    const callId = question.id;
    const rawQuestions = question.questions.map((item) => ({
      header: item.header,
      question: item.question,
      options: item.options,
      multiSelect: item.multiSelect,
      isOther: item.isOther,
      secret: item.isSecret,
    }));
    const draft: MessageDraft = {
      vendorId: question.id,
      role: 'assistant',
      source: 'wire',
      roundTrip: Math.max(options.state.roundTrip, 1),
      turn: null,
      step: null,
      parentCallId: null,
      subagentId: options.subagentOf(question.sessionKey ?? options.sessionKey),
      chunk: 'snapshot',
      blocks: [toolCallBlockDraft(callId, 'ask_user', { questions: rawQuestions }, options.state.kind)],
      usage: null,
      raw: question,
    };
    options.emitMessage(draft);
    // 题面归一结果只用于日志核对；真正交给端口的仍是 normalizedQuestionsOf 的同一份
    if (questions.length !== question.questions.length) {
      logger.warn('提问题面归一后有题被丢掉', { questionId: question.id, raw: question.questions.length, normalized: questions.length });
    }
    return callId;
  };

  const handleQuestion = async (question: OpenClawQuestion): Promise<void> => {
    if (handled.has(question.id)) return;
    handled.add(question.id);
    const questions = normalizedQuestionsOf(question);
    if (questions.length === 0) {
      logger.warn('提问记录里没有可读的题面，直接 cancel', { questionId: question.id });
      await options.host.request('question.resolve', { id: question.id, cancel: true }).catch(() => undefined);
      return;
    }
    const subagentId = options.subagentOf(question.sessionKey ?? options.sessionKey);
    emitAskCall(question, questions);
    if (!options.askUser.available) {
      // 没有应答面：立即收场，别让模型挂在一条没人能答的提问上（控制臂的差异由套件归一）
      await options.host.request('question.resolve', { id: question.id, cancel: true }).catch((error) => {
        logger.warn('取消提问失败（run 可能已收场）', { questionId: question.id, error });
      });
      return;
    }
    if (subagentId !== null) {
      // 子智能体不能向用户提问：如实 cancel，并让回调侧看到 subagentId
      await options.host.request('question.resolve', { id: question.id, cancel: true }).catch(() => undefined);
      return;
    }
    const request: AskUserRequest = {
      questions,
      toolName: 'ask_user',
      callId: question.id,
      vendorBudgetMs: question.expiresAtMs === null ? null : Math.max(question.expiresAtMs - Date.now(), 0),
      subagentId,
    };
    let reply;
    try {
      reply = await options.askUser.ask(request);
    } catch (error) {
      logger.error('提问端口抛错，按无人应答 cancel', { questionId: question.id, error });
      await options.host.request('question.resolve', { id: question.id, cancel: true }).catch(() => undefined);
      return;
    }
    const payload = answersPayloadOf(questions, reply, question.questions);
    try {
      if (payload === null) {
        await options.host.request('question.resolve', { id: question.id, cancel: true });
      } else {
        await options.host.request('question.resolve', { id: question.id, answers: payload });
      }
    } catch (error) {
      logger.warn('提问答复回填失败（模型可能停在无人应答上）', { questionId: question.id, outcome: reply.outcome, error });
    }
  };

  const tick = async (): Promise<void> => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      const list = await options.host.request<{ questions?: unknown[] }>('question.list', {});
      const records = Array.isArray(list.questions) ? list.questions : [];
      for (const raw of records) {
        const question = readQuestion(raw);
        if (question === null || question.status !== 'pending') continue;
        if (handled.has(question.id)) continue;
        const byRun = options.runId !== null && question.runId === options.runId;
        const bySession = question.sessionKey === options.sessionKey;
        if (!byRun && !bySession) continue;
        await handleQuestion(question);
      }
    } catch (error) {
      logger.debug('question.list 轮询失败（下个周期继续）', { error });
    } finally {
      inFlight = false;
      if (!stopped) timer = setTimeout(() => void tick(), OPENCLAW_QUESTION_POLL_MS);
    }
  };

  timer = setTimeout(() => void tick(), OPENCLAW_QUESTION_POLL_MS);

  return {
    stop: async () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      // 收尾时把还挂着的、我们这条 run 的提问 cancel 掉：模型不会在 run 之后还等着
      try {
        const list = await options.host.request<{ questions?: unknown[] }>('question.list', {});
        for (const raw of Array.isArray(list.questions) ? list.questions : []) {
          const question = readQuestion(raw);
          if (question === null || question.status !== 'pending' || handled.has(question.id)) continue;
          const byRun = options.runId !== null && question.runId === options.runId;
          const bySession = question.sessionKey === options.sessionKey;
          if (!byRun && !bySession) continue;
          await options.host.request('question.resolve', { id: question.id, cancel: true }).catch(() => undefined);
        }
      } catch {
        // 收尾失败不制造第二次失败
      }
    },
  };
}
