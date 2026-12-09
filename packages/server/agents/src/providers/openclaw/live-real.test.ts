// @vitest-environment node
/**
 * 真路径探针（默认跳过）：真 `openclaw gateway` 宿主 + 真适配器 + 脚本式假 Responses 网关。
 * 覆盖文本、工具、提问、结构化输出、取消、续接、skills 注入、只读档八条主通路。
 * 跑法：`AIEVAL_OPENCLAW_LIVE=1 AIEVAL_OPENCLAW_BIN=<openclaw> pnpm vitest run <本文件>`。
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent } from '@aieval/contracts';
import { createRunInput } from '../../testing/agent-fixtures';
import type { InjectionPort } from '../../types';
import { disposeOpenClawHosts, setOpenClawHostRootForTesting } from './gateway-host';
import { openClawProvider } from './index';
import {
  startOpenClawResponsesGateway,
  type OpenClawGatewayRequest,
  type OpenClawTurn,
} from './testing/openclaw-responses-gateway';

const LIVE = process.env.AIEVAL_OPENCLAW_LIVE === '1' && process.env.AIEVAL_OPENCLAW_BIN !== undefined;

let gateway: Awaited<ReturnType<typeof startOpenClawResponsesGateway>> | null = null;
let script: (request: OpenClawGatewayRequest, turn: number) => OpenClawTurn = () => ({ kind: 'text', text: 'done' });
let root = '';

beforeAll(async () => {
  if (!LIVE) return;
  root = mkdtempSync(join(tmpdir(), 'openclaw-live-'));
  setOpenClawHostRootForTesting(join(root, 'hosts'));
  gateway = await startOpenClawResponsesGateway((request, turn) => script(request, turn));
}, 60_000);

beforeEach(async () => {
  if (!LIVE) return;
  // 每个用例一份 host：否则上一条的 Gateway 状态（sessions/queue）会串到下一条，
  // 而这里判的是单条能力，不是池的复用
  await disposeOpenClawHosts();
  gateway!.reset();
  gateway!.seen.length = 0;
});

afterAll(async () => {
  if (!LIVE) return;
  await disposeOpenClawHosts();
  setOpenClawHostRootForTesting(null);
  gateway?.server.close();
});

interface LiveRun {
  result: Awaited<ReturnType<typeof openClawProvider.run>>;
  events: AgentEvent[];
  messages: Array<Record<string, unknown>>;
  subagents: Array<Record<string, unknown>>;
  cwd: string;
  seen: OpenClawGatewayRequest[];
}

async function run(options: {
  id: string;
  prompt: string;
  permission?: 'full' | 'read-only';
  outputSchema?: unknown;
  skills?: Array<{ name: string; sourceDir: string }>;
  mcpServers?: Record<string, unknown>;
  inject?: InjectionPort;
  resume?: { sessionId: string };
  signal?: AbortSignal;
  requestHeaders?: Record<string, string>;
  onAskUser?: (request: unknown) => Promise<{ outcome: 'answered'; answers: Array<{ header: string; selected: string[]; custom: string | null }> }>;
}): Promise<LiveRun> {
  const dir = mkdtempSync(join(root, options.id));
  const cwd = join(dir, 'workspace');
  const configHome = join(dir, '.home');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(configHome, { recursive: true });
  const events: AgentEvent[] = [];
  const messages: Array<Record<string, unknown>> = [];
  const subagents: Array<Record<string, unknown>> = [];
  const base = createRunInput({ cwd, configHome });
  const result = await openClawProvider.run({
    ...base,
    prompt: options.prompt,
    permission: options.permission ?? 'full',
    ...(options.outputSchema === undefined ? {} : { outputSchema: options.outputSchema }),
    ...(options.skills === undefined ? {} : { skills: options.skills }),
    ...(options.mcpServers === undefined ? {} : { mcpServers: options.mcpServers as never }),
    ...(options.inject === undefined ? {} : { inject: options.inject }),
    ...(options.resume === undefined ? {} : { resume: options.resume }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.requestHeaders === undefined ? {} : { requestHeaders: options.requestHeaders }),
    ...(options.onAskUser === undefined ? {} : { onAskUser: options.onAskUser }),
    route: {
      protocolType: 'openai',
      baseUrl: `http://127.0.0.1:${gateway!.port}/v1`,
      apiKey: 'sk-live',
      modelId: 'm1',
      contextWindow: 100_000,
      maxOutputTokens: 8_192,
    },
    onEvent: (event) => events.push(event),
    onMessage: (message) => messages.push(message as unknown as Record<string, unknown>),
    onSubagent: (record) => subagents.push(record as unknown as Record<string, unknown>),
  });
  return { result, events, messages, subagents, cwd, seen: [...gateway!.seen] };
}


/** 一个最小的 stdio MCP 服务器（`echo` 工具），供 MCP 工具表用例复用 */
function writeEchoMcpServer(file: string): void {
  writeFileSync(file, `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
rl.on('line', (line) => {
  let req;
  try { req = JSON.parse(line); } catch { return; }
  if (req.id === undefined) return;
  if (req.method === 'initialize') {
    send(req.id, { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'probe', version: '1.0.0' } });
    return;
  }
  if (req.method === 'tools/list') {
    send(req.id, { tools: [{ name: 'echo', description: 'echo probe', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }] });
    return;
  }
  if (req.method === 'tools/call') {
    send(req.id, { content: [{ type: 'text', text: 'MCP:' + String(req.params?.arguments?.text ?? '') }] });
    return;
  }
  send(req.id, {});
});
`);
}

const execTool = (command: string, callId = 'call_exec'): OpenClawTurn => ({ kind: 'tool', name: 'exec', arguments: { command }, callId });

describe.skipIf(!LIVE)('openclaw 真路径', () => {
  it('① 文本：出站到 /v1/responses，收齐 finalText / tokens / turns / sessionId', async () => {
    script = () => ({ kind: 'text', text: '真实网关答复' });
    const runResult = await run({ id: 'plain', prompt: '请回一句话', requestHeaders: { 'x-test-session-id': 'session-42' } });
    expect(runResult.result.ok, runResult.result.error?.message).toBe(true);
    expect(runResult.result.finalText).toBe('真实网关答复');
    expect(runResult.result.tokens).toMatchObject({ input: 5, cached: 0, output: 2 });
    expect(runResult.result.turns).toBe(1);
    expect(runResult.result.sessionId).toContain('aieval-');
    expect(runResult.seen.some((entry) => entry.url.includes('/v1/responses'))).toBe(true);
    expect(runResult.messages.length).toBeGreaterThan(0);
    expect(runResult.seen[0]?.headers?.['x-test-session-id']).toBe('session-42');
  }, 120_000);

  it('② 工具：exec 真执行，第二轮请求带 function_call_output', async () => {
    script = (_request, turn) => turn === 1
      ? execTool('echo LIVE > live-ran.txt')
      : { kind: 'text', text: '工具跑完了' };
    const runResult = await run({ id: 'tool', prompt: '跑一条命令' });
    expect(runResult.result.ok, runResult.result.error?.message).toBe(true);
    expect(runResult.result.finalText).toBe('工具跑完了');
    expect(readFileSync(join(runResult.cwd, 'live-ran.txt'), 'utf8').trim()).toBe('LIVE');
    expect(runResult.seen).toHaveLength(2);
    expect(JSON.stringify(runResult.seen[1]?.body)).toContain('function_call_output');
    const toolCall = runResult.messages
      .flatMap((message) => (message['blocks'] as Array<Record<string, unknown>> | undefined) ?? [])
      .find((block) => block['type'] === 'tool-call');
    expect(toolCall?.['name']).toBe('exec');
  }, 120_000);

  it('③ 提问：ask_user 落 pending question，端口答复回填后模型继续', async () => {
    script = (_request, turn) => turn === 1
      ? {
        kind: 'tool',
        name: 'ask_user',
        arguments: {
          questions: [{
            id: 'q1',
            header: '选路径',
            question: '选 A 还是 B？',
            options: [{ label: 'A' }, { label: 'B' }],
            multiSelect: false,
          }],
        },
        callId: 'call_ask',
      }
      : { kind: 'text', text: '收到答案' };
    let calls = 0;
    const runResult = await run({
      id: 'ask',
      prompt: '问我一个问题',
      onAskUser: async () => {
        calls += 1;
        return { outcome: 'answered', answers: [{ header: '选路径', selected: ['A'], custom: null }] };
      },
    });
    expect(calls, 'ask_user 回调没有被调用').toBe(1);
    expect(runResult.result.ok, runResult.result.error?.message).toBe(true);
    expect(runResult.result.finalText).toBe('收到答案');
    const askCall = runResult.messages
      .flatMap((message) => (message['blocks'] as Array<Record<string, unknown>> | undefined) ?? [])
      .find((block) => block['type'] === 'tool-call' && block['family'] === 'ask-user');
    expect(askCall).toBeDefined();
    expect(JSON.stringify(runResult.seen[1]?.body)).toContain('A');
  }, 120_000);

  it('④ 结构化输出：填充层约束进提示词，applied.structuredOutput 仍为 false', async () => {
    script = () => ({ kind: 'text', text: '{"ok":true}' });
    const runResult = await run({
      id: 'schema',
      prompt: '给一个 JSON',
      outputSchema: {
        type: 'object',
        properties: { ok: { type: 'boolean' } },
        required: ['ok'],
        additionalProperties: false,
      },
    });
    expect(runResult.result.ok, runResult.result.error?.message).toBe(true);
    expect(runResult.result.finalText).toBe('{"ok":true}');
    expect(runResult.result.applied.structuredOutput).toBe(false);
    expect(JSON.stringify(runResult.seen[0]?.body)).toContain('输出约束');
  }, 120_000);

  it('⑤ 取消：慢速模型上中止，exitReason 为 canceled', async () => {
    script = () => ({ kind: 'slow', text: '慢慢想……', delayMs: 15_000 });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 3_000).unref?.();
    const runResult = await run({ id: 'cancel', prompt: '慢一点', signal: controller.signal });
    expect(runResult.result.exitReason).toBe('canceled');
  }, 120_000);

  it('⑥ 续接：同 session 再跑一轮，第二轮请求里带得回上一轮内容', async () => {
    script = () => ({ kind: 'text', text: '第一轮答复' });
    const first = await run({ id: 'resume-1', prompt: '第一轮问题' });
    expect(first.result.ok, first.result.error?.message).toBe(true);
    expect(first.result.sessionId).toBeTruthy();
    script = () => ({ kind: 'text', text: '第二轮答复' });
    gateway!.seen.length = 0;
    const second = await run({ id: 'resume-2', prompt: '第二轮问题', resume: { sessionId: first.result.sessionId! } });
    expect(second.result.ok, second.result.error?.message).toBe(true);
    expect(second.result.sessionId).toBe(first.result.sessionId);
    expect(JSON.stringify(second.seen[0]?.body)).toContain('第一轮答复');
  }, 180_000);

  it('⑦ skills：物化技能进 host 配置，出站提示词与 vendor-system 都看得到', async () => {
    const skillRoot = join(root, 'skill-source');
    mkdirSync(skillRoot, { recursive: true });
    writeFileSync(join(skillRoot, 'SKILL.md'), '---\nname: live-skill\ndescription: live probe skill\n---\n\nLIVE SKILL BODY\n');
    script = () => ({ kind: 'text', text: '技能看过了' });
    const runResult = await run({
      id: 'skills',
      prompt: '看一下技能',
      skills: [{ name: 'live-skill', sourceDir: skillRoot }],
    });
    expect(runResult.result.ok, runResult.result.error?.message).toBe(true);
    expect(JSON.stringify(runResult.seen[0]?.body)).toContain('live-skill');
    const vendor = runResult.events.find((event) => event.type === 'vendor-system') as { skills?: Array<{ name: string }> } | undefined;
    expect(vendor?.skills?.some((skill) => skill.name === 'live-skill')).toBe(true);
  }, 180_000);

  it('⑧ 只读档：exec 不在出站工具表，模型按记忆调用也不落盘', async () => {
    // 两代 OpenClaw 对「调用未暴露的工具」处置不同：2026.11.2 会回一条拒绝结果，
    // 2026.9.4 直接丢弃这次调用（不产生第二轮）。判据放在共同事实上——工具表里没有 exec、
    // 工作区没有写出文件；不把某代厂商的拒绝文案写成契约。
    script = () => execTool('echo SHOULD_NOT_RUN > read-only-ran.txt');
    const runResult = await run({ id: 'read-only', prompt: '试着写文件', permission: 'read-only' });
    expect(runResult.result.ok, runResult.result.error?.message).toBe(true);
    expect(() => readFileSync(join(runResult.cwd, 'read-only-ran.txt'), 'utf8')).toThrow();
    const outbound = runResult.seen[0]?.body as Record<string, unknown> | undefined;
    const tools = Array.isArray(outbound?.['tools'])
      ? (outbound['tools'] as Array<{ name?: string }>).map((tool) => tool.name)
      : [];
    expect(tools.length).toBeGreaterThan(0);
    expect(tools).not.toContain('exec');
  }, 180_000);

  it('⑫ MCP 工具没被调用也要进有效工具表（不拿调用历史冒充）', async () => {
    const serverFile = join(root, 'mcp-unused.cjs');
    writeEchoMcpServer(serverFile);
    script = () => ({ kind: 'text', text: '这一轮不碰 MCP' });
    const runResult = await run({
      id: 'mcp-unused',
      prompt: '不要调用工具',
      mcpServers: {
        context7: { transport: 'stdio', command: process.execPath, args: [serverFile], enabled: true },
        playwright: { transport: 'stdio', command: process.execPath, args: [serverFile], enabled: true },
      },
    });
    expect(runResult.result.ok, runResult.result.error?.message).toBe(true);
    const vendor = runResult.events.find((event) => event.type === 'vendor-system') as { tools?: string[] | null; mcpChannel?: string } | undefined;
    expect(vendor?.mcpChannel).toBe('vendor-tool-table');
    const tools = vendor?.tools ?? [];
    expect(tools).toContain('mcp__context7__echo');
    expect(tools).toContain('mcp__playwright__echo');
  }, 180_000);

  const context7Key = process.env.CONTEXT7_API_KEY;
  it.skipIf(context7Key === undefined)('⑬ 实际 context7 / playwright 配置：没被调用也进有效工具表', async () => {
    script = () => ({ kind: 'text', text: '不调用 MCP' });
    const runResult = await run({
      id: 'mcp-real-config',
      prompt: '不要调用工具',
      mcpServers: {
        context7: {
          transport: 'http',
          url: 'https://mcp.context7.com/mcp',
          headers: { CONTEXT7_API_KEY: context7Key! },
          enabled: true,
        },
        playwright: {
          transport: 'stdio',
          command: 'npx',
          args: ['-y', '@playwright/mcp@latest', '--browser=chrome', '--isolated'],
          enabled: true,
        },
      },
    });
    expect(runResult.result.ok, runResult.result.error?.message).toBe(true);
    const vendor = runResult.events.find((event) => event.type === 'vendor-system') as { tools?: string[] | null } | undefined;
    const tools = vendor?.tools ?? [];
    expect(tools.some((name) => name.startsWith('mcp__context7__'))).toBe(true);
    expect(tools.some((name) => name.startsWith('mcp__playwright__'))).toBe(true);
  }, 300_000);

  it('⑭ skills_read：一条调用、参数与结果都齐，且按 callId 配对', async (context) => {
    const skillRoot = join(root, 'skill-read-source');
    mkdirSync(skillRoot, { recursive: true });
    writeFileSync(join(skillRoot, 'SKILL.md'), '---\nname: live-skill\ndescription: live probe skill\n---\n\nLIVE SKILL BODY\n');
    let toolAvailable = false;
    script = (request, turn) => {
      const tools = Array.isArray(request.body['tools'])
        ? (request.body['tools'] as Array<{ name?: string }>)
        : [];
      toolAvailable = tools.some((tool) => tool.name === 'skills_read');
      // 旧版 OpenClaw 的工具表没有 skills_read（2026.9.4 未提供）；不要朝不存在的工具发调用，
      // 否则厂商会把这次调用静默丢弃，用例表现成「调用数为 0」而不是「这代没有这件工具」。
      if (!toolAvailable) return { kind: 'text', text: '本机没有 skills_read' };
      return turn === 1
        ? { kind: 'tool', name: 'skills_read', arguments: { name: 'live-skill' }, callId: 'call_skill' }
        : { kind: 'text', text: '技能读完了' };
    };
    const runResult = await run({
      id: 'skills-read',
      prompt: '读一下技能',
      skills: [{ name: 'live-skill', sourceDir: skillRoot }],
    });
    if (!toolAvailable) {
      context.skip('本机 OpenClaw 的工具表没有 skills_read（该工具由更新版本提供）');
    }
    expect(runResult.result.ok, runResult.result.error?.message).toBe(true);
    const messages = runResult.messages as Array<{ role: string; roundTrip: number; blocks: Array<Record<string, unknown>> }>;
    const calls = messages.flatMap((m) => m.blocks).filter((b) => b.type === 'tool-call' && b.name === 'skills_read');
    const results = messages.flatMap((m) => m.blocks).filter((b) => b.type === 'tool-result');
    expect(calls).toHaveLength(1);
    expect(results).toHaveLength(1);
    expect(calls[0]?.['input']).toEqual({ name: 'live-skill' });
    expect(calls[0]?.['callId']).toBe(results[0]?.['callId']);
  }, 240_000);

  it('⑮ 子会话消息在主会话收尾前出现（真·实时，不是收尾后补历史）', async () => {
    script = (_request, turn) => {
      if (turn === 1) {
        return { kind: 'tool', name: 'sessions_spawn', arguments: { task: '子任务：慢一点回', taskName: 'live-child' }, callId: 'call_live_spawn' };
      }
      if (turn === 2) return { kind: 'slow', text: '子答复', delayMs: 4_000 };
      return { kind: 'text', text: '父答复' };
    };
    const runResult = await run({ id: 'subagent-live', prompt: '派一个慢子任务' });
    expect(runResult.result.ok, runResult.result.error?.message).toBe(true);
    const messages = runResult.messages as Array<{ subagentId: string | null; blocks: Array<Record<string, unknown>> }>;
    const childIndex = messages.findIndex((message) => message.subagentId !== null);
    const parentFinalIndex = messages.findIndex((message) =>
      message.subagentId === null && message.blocks.some((block) => block.type === 'text' && block.text === '父答复'));
    expect(childIndex).toBeGreaterThanOrEqual(0);
    expect(parentFinalIndex).toBeGreaterThanOrEqual(0);
    expect(childIndex).toBeLessThan(parentFinalIndex);
    // 子任务行也必须在主会话收尾前出现（快子任务可能第一次轮询时已 completed；
    // 关键是它不再等 finalize 才出现，且消息能挂到该 subagentId 上）
    expect(runResult.subagents.length).toBeGreaterThan(0);
  }, 300_000);

  it('⑨ MCP：stdio 服务进 host 配置，工具表出现 mcp__* 且真调用回填', async () => {
    const serverFile = join(root, 'mcp-probe.cjs');
    writeFileSync(serverFile, `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
rl.on('line', (line) => {
  let req;
  try { req = JSON.parse(line); } catch { return; }
  if (req.id === undefined) return;
  if (req.method === 'initialize') {
    send(req.id, { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'probe', version: '1.0.0' } });
    return;
  }
  if (req.method === 'tools/list') {
    send(req.id, { tools: [{ name: 'echo', description: 'echo probe', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }] });
    return;
  }
  if (req.method === 'tools/call') {
    send(req.id, { content: [{ type: 'text', text: 'MCP:' + String(req.params?.arguments?.text ?? '') }] });
    return;
  }
  send(req.id, {});
});
`);
    script = (request, turn) => {
      if (turn !== 1) return { kind: 'text', text: 'MCP 工具用过了' };
      const tools = Array.isArray(request.body['tools']) ? request.body['tools'] as Array<{ name?: string }> : [];
      const echo = tools.find((tool) => typeof tool.name === 'string' && tool.name.includes('echo'));
      expect(echo?.name, '工具表里没有 MCP echo').toBeDefined();
      return { kind: 'tool', name: echo!.name!, arguments: { text: 'mcp-hi' }, callId: 'call_mcp' };
    };
    const runResult = await run({
      id: 'mcp',
      prompt: '用 MCP 工具',
      mcpServers: { probe: { transport: 'stdio', command: process.execPath, args: [serverFile], enabled: true } },
    });
    expect(runResult.result.ok, runResult.result.error?.message).toBe(true);
    expect(runResult.result.finalText).toBe('MCP 工具用过了');
    expect(JSON.stringify(runResult.seen[1]?.body)).toContain('MCP:mcp-hi');
    const vendor = runResult.events.find((event) => event.type === 'vendor-system') as { tools?: string[] } | undefined;
    expect(vendor?.tools?.some((name) => name.includes('echo'))).toBe(true);
  }, 180_000);

  it('⑩ 子任务：sessions_spawn 真派发，子会话进 sessions.list 并折成 SubagentRecord', async () => {
    script = (request, turn) => {
      if (turn === 1) {
        const tools = Array.isArray(request.body['tools']) ? request.body['tools'] as Array<{ name?: string }> : [];
        const spawn = tools.find((tool) => typeof tool.name === 'string' && tool.name.includes('sessions_spawn'));
        expect(spawn?.name, '工具表里没有 sessions_spawn').toBeDefined();
        return { kind: 'tool', name: spawn!.name!, arguments: { task: '子任务：只回一句话', taskName: 'probe-child' }, callId: 'call_spawn' };
      }
      // 第 2 次模型请求是子会话；之后父会话拿到子任务结果再收尾
      const raw = JSON.stringify(request.body);
      const session = /session=agent:main:([^ |\\]+)/.exec(raw)?.[1] ?? 'unknown';
      if (session.startsWith('subagent:')) return { kind: 'text', text: '子答复' };
      return { kind: 'text', text: '父答复' };
    };
    const runResult = await run({ id: 'subagent', prompt: '派一个子任务' });
    expect(runResult.result.ok, runResult.result.error?.message).toBe(true);
    expect(runResult.result.finalText).toBe('父答复');
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(runResult.subagents.length).toBeGreaterThan(0);
    expect(runResult.subagents[0]?.['kind']).toBe('sessions_spawn');
  }, 240_000);

  it('⑪ 人工消息 idle 档：收工后另起一轮，补充那句真的进了下一次模型请求', async () => {
    let delivered: string[] = [];
    const queue = [{ id: 'inject-1', text: '补充一句' }];
    const inject: InjectionPort = {
      available: true,
      drain: () => (queue.length === 0 ? [] : [queue.shift()!]),
      markDelivered: (ids) => {
        delivered = [...delivered, ...ids];
      },
      retract: async () => 'unsupported',
    };
    script = (_request, turn) => turn === 1
      ? { kind: 'slow', text: '第一段', delayMs: 4_000 }
      : { kind: 'text', text: '收到补充' };
    const runResult = await run({ id: 'inject', prompt: '先回一段', inject });
    // 补充句由 followup 队列在首轮收场后另起一轮；等它真的到模型请求，最多 15 s。
    // 读 `gateway.seen` 而不是 run 返回的快照：`run()` 在首轮收场时就返回了，快照拿不到
    // 之后才发生的 followup 请求；两代厂商的收场与排队时序不同，不能赌它恰好落在快照之前。
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !gateway!.seen.some((entry) => JSON.stringify(entry.body).includes('补充一句'))) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    expect(delivered).toContain('inject-1');
    expect(gateway!.seen.some((entry) => JSON.stringify(entry.body).includes('补充一句'))).toBe(true);
  }, 180_000);
});
