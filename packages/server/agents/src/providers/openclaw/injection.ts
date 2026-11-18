/**
 * 人工消息（第五组）的 OpenClaw 落点：`chat.send({queueMode:"followup"})`。
 *
 * 为什么先只接 `'idle'`：实测 `queueMode:"steer"` 会在在途轮上把整条 run 一起 abort
 * （`chat` 落 `state:"aborted"`、两条 run 都进 cancelled），那不是「无破坏地插一句话」。
 * 在真路径确认 `steer` 的语义之前，`round` 档**如实不接**（能力声明 `off-by-adapter`），
 * 不拿一条会把候选掐死的行为冒充「能投」。`'idle'` 走 followup 队列，收场后另起一轮，语义明确。
 *
 * 撤回：Gateway 没有「按我们铸的 id 撤回一条待投」的公开面，`retract` 两档都回 `unsupported`
 * （能力声明 `none`）；界面上因此不该出现「撤回这一条」。
 */
import { randomUUID } from 'node:crypto';
import { createLogger } from '@aieval/core';
import type { InjectionPort, RetractOutcome } from '../../types';
import type { OpenClawHost } from './gateway-host';

const logger = createLogger('agents/openclaw/injection');

/** 空闲档的轮询间隔：一句话晚 1 s 进队列没有可感影响 */
export const OPENCLAW_INJECT_POLL_MS = 1_000;

export interface OpenClawInjectionDriver {
  stop: () => void;
}

/**
 * 起一个 idle 档的投递循环。`port.available === false` 时直接返回空驱动——
 * 「没开闸门 ⇒ 一格都不挂」这条零回归判据靠它成立。
 */
export function startOpenClawInjection(options: {
  host: OpenClawHost;
  sessionKey: string;
  port: InjectionPort;
}): OpenClawInjectionDriver {
  if (!options.port.available) return { stop: () => {} };
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight = false;

  const registerRetract = (): ((id: string) => Promise<RetractOutcome>) => async () => 'unsupported';

  const pump = async (): Promise<void> => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      const messages = options.port.drain('idle');
      if (messages.length === 0) return;
      const delivered: string[] = [];
      for (const message of messages) {
        try {
          await options.host.request('chat.send', {
            sessionKey: options.sessionKey,
            message: message.text,
            idempotencyKey: `aieval-inject-${randomUUID()}`,
            queueMode: 'followup',
          });
          delivered.push(message.id);
        } catch (error) {
          logger.warn('人工消息投递失败（留在队列里等下一周期）', { messageId: message.id, error });
        }
      }
      if (delivered.length > 0) options.port.markDelivered(delivered, registerRetract());
    } catch (error) {
      logger.warn('人工消息取件失败', { error });
    } finally {
      inFlight = false;
      if (!stopped) timer = setTimeout(() => void pump(), OPENCLAW_INJECT_POLL_MS);
    }
  };

  timer = setTimeout(() => void pump(), OPENCLAW_INJECT_POLL_MS);

  return {
    stop: () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    },
  };
}
