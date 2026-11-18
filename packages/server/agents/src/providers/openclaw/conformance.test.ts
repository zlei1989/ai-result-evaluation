// @vitest-environment node
/**
 * OpenClaw 一致性套件（判据源见 `../conformance/kit.ts`）。
 *
 * 与另外四家同形：每个场景真跑一次 `openClawProvider.run`，产物收齐后交给套件。
 * 厂商那一端由**假 host** 扮演（RPC 与事件在 `OpenClawHost` 边界上造假），
 * 真 wire 与真 Gateway 由 `gateway-client.test.ts` 和真机用例守。
 */
import { afterAll, describe, expect, it } from 'vitest';
import type { AgentMessage, SubagentRecord } from '@aieval/contracts';
import {
  describeProviderConformance,
  type ConformanceProduct,
  type ConformanceScenarioName,
} from '../conformance/kit';
import { resetOpenClawHostsForTesting } from './gateway-host';
import { openClawProvider } from './index';
import {
  agentEvent,
  chatEvent,
  historyAssistant,
  historyOf,
  historyUser,
  runOpenClawScenario,
  type OpenClawScenarioProduct,
  type OpenClawScenarioSpec,
} from './testing/openclaw-scenario';

afterAll(async () => {
  await resetOpenClawHostsForTesting();
});

/**
 * 工具调用/结果的消息级对齐：同一次调用只许出现一条工具调用、参数必须到手、结果按 callId 配得上。
 * 真机症状是 wire 的 `item` 开始/结束事件没有参数，与 history 里带参数的调用各成一条，界面上
 * 出现「工具调用 × 1 … 结果未采集」。
 */
describe('工具调用 / 结果消息对齐', () => {
  it('tool-shell：同一次 exec 只有一条调用、参数非 null、结果在同一轮可配对', () => {
    const messages = TOOL.messages as AgentMessage[];
    const calls = messages.flatMap((message) => message.blocks).filter((block) => block.type === 'tool-call');
    const results = messages.flatMap((message) => message.blocks).filter((block) => block.type === 'tool-result');
    expect(calls).toHaveLength(1);
    expect(results).toHaveLength(1);
    expect(calls[0]?.type === 'tool-call' ? calls[0].input : null).not.toBeNull();
    const call = calls[0];
    const result = results[0];
    expect(call?.type === 'tool-call' ? call.callId : null).toBe(result?.type === 'tool-result' ? result.callId : null);
  });
});

/** 把假 host 的产物折成套件的产物形状 */
function productOf(run: OpenClawScenarioProduct): ConformanceProduct {
  return {
    messages: run.messages as AgentMessage[],
    subagents: run.subagents as SubagentRecord[],
    events: run.events,
    usage: {
      tokens: run.result.tokens,
      turns: run.result.turns,
      subagentTokens: run.result.subagentTokens,
      subagentTurns: run.result.subagentTurns,
    },
    result: { ok: run.result.ok, finalText: run.result.finalText },
    ...(run.injectionProbe.mcpSent === undefined && run.injectionProbe.skillsInstalled?.length === 0
      ? {}
      : { injectionProbe: run.injectionProbe }),
    ...(run.askProbe === null ? {} : { askUser: run.askProbe as unknown as ConformanceProduct['askUser'] }),
  };
}

/** 常用事件尾巴：模型一轮、正文、收尾 */
function replyEvents(text: string): OpenClawScenarioSpec['events'] {
  return [
    chatEvent({ state: 'status', phase: 'starting_model' }),
    agentEvent('lifecycle', { phase: 'start' }),
    agentEvent('lifecycle', { phase: 'model', provider: 'aieval', model: 'test-model' }),
    agentEvent('assistant', { text, delta: text, itemId: 'item-1' }),
    chatEvent({ state: 'delta', deltaText: text }),
    chatEvent({ state: 'final', message: { role: 'assistant', content: [{ type: 'text', text }] }, stopReason: 'stop' }),
    agentEvent('lifecycle', { phase: 'end', stopReason: 'stop', aborted: false, terminalReply: { text } }),
  ];
}

const PLAIN = await runOpenClawScenario({
  id: 'plain-reply',
  events: replyEvents('你好，这是测试答复。'),
  history: historyOf([historyUser('请回一句话'), historyAssistant('你好，这是测试答复。')]),
  skills: ['probe-skill'],
});

const THINKING = await runOpenClawScenario({
  id: 'thinking-full',
  events: [
    chatEvent({ state: 'status', phase: 'starting_model' }),
    agentEvent('lifecycle', { phase: 'start' }),
    agentEvent('lifecycle', { phase: 'model' }),
    agentEvent('thinking', { text: '先想一下', delta: '先想一下', itemId: 'think-1' }),
    agentEvent('assistant', { text: '答复正文', delta: '答复正文', itemId: 'item-1' }),
    chatEvent({ state: 'delta', deltaText: '答复正文' }),
    chatEvent({ state: 'final', message: { role: 'assistant', content: [{ type: 'text', text: '答复正文' }] }, stopReason: 'stop' }),
    agentEvent('lifecycle', { phase: 'end', stopReason: 'stop', aborted: false, terminalReply: { text: '答复正文' } }),
  ],
  history: historyOf([
    historyUser('想一下再答'),
    {
      ...historyAssistant('答复正文'),
      content: [{ type: 'thinking', thinking: '先想一下' }, { type: 'text', text: '答复正文' }],
    },
  ]),
});

const TOOL = await runOpenClawScenario({
  id: 'tool-shell',
  events: [
    chatEvent({ state: 'status', phase: 'starting_model' }),
    agentEvent('lifecycle', { phase: 'start' }),
    agentEvent('lifecycle', { phase: 'model' }),
    agentEvent('item', { toolCallId: 'call-1', name: 'exec', kind: 'tool', phase: 'start', title: '跑一下' }),
    agentEvent('item', { toolCallId: 'call-1', name: 'exec', kind: 'tool', phase: 'end', status: 'completed' }),
    ...replyEvents('命令跑完了'),
  ],
  history: historyOf([
    historyUser('跑一下'),
    {
      ...historyAssistant(''),
      content: [{ type: 'toolCall', id: 'call-1', name: 'exec', arguments: { command: 'echo hi' } }],
    },
    {
      role: 'toolResult',
      toolCallId: 'call-1',
      toolName: 'exec',
      isError: false,
      content: [{ type: 'text', text: 'hi' }],
      usage: null,
      provider: null,
      model: null,
      stopReason: null,
      timestamp: 2,
      id: 'tool-1',
      runId: 'run-1',
      provenance: null,
    },
    historyAssistant('命令跑完了'),
  ]),
});

const PLAN = await runOpenClawScenario({
  id: 'tool-plan',
  events: replyEvents('计划更新了'),
  history: historyOf([
    historyUser('列个计划'),
    {
      ...historyAssistant(''),
      content: [{ type: 'toolCall', id: 'plan-1', name: 'update_plan', arguments: { todos: [{ id: '1', subject: '先读文件', status: 'pending' }] } }],
    },
    historyAssistant('计划更新了'),
  ]),
});

const CHILD_KEY = 'fake-child-1';
const SUBAGENT = await runOpenClawScenario({
  id: 'subagent',
  events: replyEvents('主线程完成'),
  history: historyOf([historyUser('派个子任务'), historyAssistant('主线程完成')]),
  children: [{
    key: CHILD_KEY,
    sessionId: 'child-sess',
    agentId: 'main',
    permissionMode: 'full',
    cwd: null,
    model: 'test-model',
    provider: 'aieval',
    status: 'done',
    hasActiveRun: false,
    parentSessionKey: 'placeholder',
    updatedAt: 3,
  }],
  childHistory: {
    [CHILD_KEY]: historyOf([historyUser('子任务'), historyAssistant('子任务完成', { input: 5, cacheRead: 1, output: 2 })]),
  },
});

const USAGE_MISSING = await runOpenClawScenario({
  id: 'usage-missing',
  events: replyEvents('没有用量'),
  history: historyOf([historyUser('跑'), historyAssistant('没有用量', null)]),
});

const ASK = await runOpenClawScenario({
  id: 'ask-user',
  events: [
    chatEvent({ state: 'status', phase: 'starting_model' }),
    agentEvent('lifecycle', { phase: 'start' }),
    agentEvent('lifecycle', { phase: 'model' }),
    agentEvent('item', { toolCallId: 'ask-call', name: 'ask_user', kind: 'tool', phase: 'start', title: '选 A 还是 B？' }),
  ],
  afterResolveEvents: replyEvents('收到答案'),
  history: historyOf([historyUser('问我'), historyAssistant('收到答案')]),
  question: {
    id: 'q-record-1',
    sessionKey: 'aieval-test',
    runId: 'run-1',
    agentId: 'main',
    createdAtMs: 1,
    expiresAtMs: Date.now() + 60_000,
    status: 'pending',
    questions: [{
      questionId: 'q1',
      header: '选路径',
      question: '选 A 还是 B？',
      options: [{ label: 'A', description: null }, { label: 'B', description: null }],
      multiSelect: false,
      isOther: true,
      isSecret: false,
    }],
  },
});

const CANCEL = await runOpenClawScenario({
  id: 'cancel',
  events: [
    chatEvent({ state: 'status', phase: 'starting_model' }),
    agentEvent('lifecycle', { phase: 'start' }),
    agentEvent('lifecycle', { phase: 'model' }),
    agentEvent('assistant', { text: '开始慢慢想……', delta: '开始慢慢想……', itemId: 'item-1' }),
  ],
  history: historyOf([historyUser('慢一点'), historyAssistant('开始慢慢想……')]),
}, { abortAfterMs: 20 });

const FAILURE = await runOpenClawScenario({
  id: 'failure',
  events: [
    agentEvent('lifecycle', { phase: 'start' }),
    agentEvent('lifecycle', { phase: 'model' }),
    chatEvent({ state: 'error', errorMessage: '上游 500：boom', errorKind: 'unknown' }),
    agentEvent('lifecycle', { phase: 'end', stopReason: 'error', aborted: false }),
  ],
  history: historyOf([historyUser('跑'), historyAssistant('失败前说了这些')]),
});

const STRUCTURED = await runOpenClawScenario({
  id: 'structured-output',
  events: replyEvents('{"ok":true}'),
  history: historyOf([historyUser('给 JSON'), historyAssistant('{"ok":true}')]),
});

const MCP = await runOpenClawScenario({
  id: 'mcp-injection',
  events: replyEvents('MCP 用过了'),
  history: historyOf([
    historyUser('用 MCP'),
    // 模型这一轮**没有调用** MCP 工具：工具表必须来自 `tools.effective`，不能拿调用历史冒充
    historyAssistant('MCP 用过了'),
  ]),
  skills: ['probe-skill'],
  effectiveTools: ['mcp__probe__echo'],
}, { mcpServers: { probe: { transport: 'stdio', command: 'node', args: ['probe.js'], enabled: true } } });

const SKILL = await runOpenClawScenario({
  id: 'skill-injection',
  events: replyEvents('技能看过了'),
  history: historyOf([historyUser('用技能'), historyAssistant('技能看过了')]),
  skills: ['probe-skill'],
}, { skills: [{ name: 'probe-skill', sourceDir: '/tmp/probe-skill' }] });

function product(name: ConformanceScenarioName): ConformanceProduct {
  switch (name) {
    case 'plain-reply': return productOf(PLAIN);
    case 'thinking-full': return productOf(THINKING);
    case 'tool-shell': return productOf(TOOL);
    case 'tool-plan': return productOf(PLAN);
    case 'subagent': return productOf(SUBAGENT);
    case 'usage-missing': return productOf(USAGE_MISSING);
    case 'ask-user': return productOf(ASK);
    case 'cancel': return productOf(CANCEL);
    case 'failure': return productOf(FAILURE);
    case 'structured-output': return productOf(STRUCTURED);
    case 'mcp-injection': return productOf(MCP);
    case 'skill-injection': return productOf(SKILL);
    default: return productOf(PLAIN);
  }
}

const scenarios: Partial<Record<ConformanceScenarioName, () => ConformanceProduct>> = {
  'plain-reply': () => product('plain-reply'),
  'thinking-full': () => product('thinking-full'),
  'tool-shell': () => product('tool-shell'),
  'tool-plan': () => product('tool-plan'),
  subagent: () => product('subagent'),
  'usage-missing': () => product('usage-missing'),
  'ask-user': () => product('ask-user'),
  cancel: () => product('cancel'),
  failure: () => product('failure'),
  'structured-output': () => product('structured-output'),
  'mcp-injection': () => product('mcp-injection'),
  'skill-injection': () => product('skill-injection'),
};

describeProviderConformance({
  kind: 'oc',
  capability: openClawProvider.metadata.messageCapability,
  injection: openClawProvider.metadata.injection,
  interaction: openClawProvider.metadata.interaction,
  injectionProof: { mcp: 'mcp-injection', skills: 'skill-injection' },
  injectedMcpServers: ['probe'],
  cancelMidTurn: true,
  lifecycle: async () => ({ disposeAfterRun: 1, disposeAfterCancel: 1, canceledMidTurn: true }),
  scenarios,
  realOutboundGaps: {
    mcp: 'packages/server/agents/src/providers/openclaw/index.ts',
    'structured-output': 'packages/server/agents/src/providers/openclaw/index.ts',
  },
  turnInjection: {
    capability: openClawProvider.metadata.turnInjection!,
    proofs: {
      'delivery.round': { driver: 'synthetic-fixture', observed: false, evidence: 'packages/server/agents/src/providers/openclaw/index.ts' },
      'delivery.idle': { driver: 'real-path', observed: true, evidence: 'packages/server/agents/src/providers/openclaw/live-real.test.ts' },
      resume: { driver: 'real-path', observed: true, evidence: 'packages/server/agents/src/providers/openclaw/live-real.test.ts' },
    },
  },
  expectedEventCounts: {
    'plain-reply': PLAIN.events.length,
    'thinking-full': THINKING.events.length,
    'tool-shell': TOOL.events.length,
    'tool-plan': PLAN.events.length,
    subagent: SUBAGENT.events.length,
    'usage-missing': USAGE_MISSING.events.length,
    'ask-user': ASK.events.length,
    'structured-output': STRUCTURED.events.length,
    'mcp-injection': MCP.events.length,
    'skill-injection': SKILL.events.length,
    cancel: CANCEL.events.length,
    failure: FAILURE.events.length,
  },
  expectedFinalText: {
    'plain-reply': '你好，这是测试答复。',
    failure: '失败前说了这些',
  },
});
