// @vitest-environment node
/**
 * OpenClaw 适配器的接线用例：用假 host 跑一次真实 `run()`，验证会话创建、事件投影、
 * history 收尾、用量与最终答复。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { resetOpenClawHostsForTesting, setOpenClawHostRootForTesting } from './gateway-host';
import { agentEvent, chatEvent, historyAssistant, historyOf, historyUser, runOpenClawScenario } from './testing/openclaw-scenario';

afterEach(async () => {
  await resetOpenClawHostsForTesting();
  setOpenClawHostRootForTesting(null);
});

describe('openclaw 适配器接线', () => {
  it('plain-reply：会话、assistant 增量、history 收尾、用量与最终答复', async () => {
    const product = await runOpenClawScenario({
      id: 'plain-reply',
      events: [
        chatEvent({ state: 'status', phase: 'starting_model' }),
        agentEvent('lifecycle', { phase: 'start' }),
        agentEvent('lifecycle', { phase: 'model', provider: 'aieval', model: 'test-model' }),
        agentEvent('assistant', { text: '你好，这是测试答复。', delta: '你好，这是测试答复。', itemId: 'item-1' }),
        chatEvent({ state: 'delta', deltaText: '你好，这是测试答复。' }),
        chatEvent({ state: 'final', message: { role: 'assistant', content: [{ type: 'text', text: '你好，这是测试答复。' }] }, stopReason: 'stop' }),
        agentEvent('lifecycle', { phase: 'end', stopReason: 'stop', aborted: false, terminalReply: { text: '你好，这是测试答复。' } }),
      ],
      history: historyOf([historyUser('请回一句话'), historyAssistant('你好，这是测试答复。')]),
      skills: ['probe-skill'],
    });
    expect(product.result.ok).toBe(true);
    expect(product.result.exitReason).toBe('completed');
    expect(product.result.finalText).toBe('你好，这是测试答复。');
    expect(product.result.tokens).toEqual({ input: 10, cached: 2, output: 3 });
    expect(product.result.turns).toBe(1);
    expect(product.result.sessionId).toContain('aieval-');
    expect(product.messages.length).toBeGreaterThan(0);
    const eventTypes = product.events.map((event) => event['type']);
    expect(eventTypes).toContain('vendor-system');
  });
});
