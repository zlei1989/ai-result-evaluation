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
  /**
   * 思考强度：**未选就一个键都不下发给 Gateway**（判 `Object.hasOwn`，不是 `toBeUndefined()`：
   * 后者连「键在、值是 undefined」也放行）。选了就原样带上。
   */
  it('未选思考强度 ⇒ `sessions.create` 不带 `thinkingLevel`；给了就原样带上', async () => {
    const replyEvents = (text: string) => [
      chatEvent({ state: 'status', phase: 'starting_model' }),
      agentEvent('lifecycle', { phase: 'start' }),
      agentEvent('assistant', { text, delta: text, itemId: 'item-1' }),
      chatEvent({ state: 'final', message: { role: 'assistant', content: [{ type: 'text', text }] }, stopReason: 'stop' }),
      agentEvent('lifecycle', { phase: 'end', stopReason: 'stop', aborted: false, terminalReply: { text } }),
    ];
    const spec = (id: string) => ({
      id,
      events: replyEvents('ok'),
      history: historyOf([historyUser('请回一句话'), historyAssistant('ok')]),
    });

    const bare = await runOpenClawScenario(spec('effort-bare'));
    const bareCreate = bare.gatewayRequests.find((call) => call.method === 'sessions.create');
    expect(bareCreate, '这次运行没有创建会话').toBeDefined();
    expect(Object.hasOwn((bareCreate?.params ?? {}) as Record<string, unknown>, 'thinkingLevel')).toBe(false);

    const withEffort = await runOpenClawScenario(spec('effort-high'), { effort: 'high' });
    const create = withEffort.gatewayRequests.find((call) => call.method === 'sessions.create');
    expect((create?.params as Record<string, unknown> | undefined)?.['thinkingLevel']).toBe('high');
  });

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
