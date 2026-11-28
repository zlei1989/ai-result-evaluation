/**
 * evaluator 测试夹具：临时家目录、评测/行/供应商/用例工厂。
 * 为什么所有夹具都落在 mkdtempSync 出来的临时根目录里：每一步都写盘
 * （run.json / events.jsonl / 工作区复制），把 config-store 指到临时目录 + 把 workspaceRoot
 * 指到临时目录，是唯一能保证「绝不触碰真实 ~/.aieval 与 ~/.aieval-runs」的写法。
 * 注意：本文件只造数据与临时目录，不造行为；假适配器 / 假评分器 / 假文本 API 同在本文件
 * （它们要配合 vi.mock，放在同一模块里才能被 mock 工厂动态 import 到同一个实例）。
 */
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import {
  AGENT_KINDS,
  SETTINGS_DEFAULTS,
  ServiceError,
  composeTotalScore,
  rubricItemKeys,
  rubricMaxScore,
  type AgentEvent,
  type EvalCandidate,
  type EvalRun,
  type ExecutionMode,
  type McpServers,
  type Provider,
  type Rubric,
  type ScoreResult,
  type Settings,
  type SubagentRecord,
  type TestCase,
  type TurnInjectionCapability,
  type TurnInjectionCell,
} from '@aieval/contracts';
import {
  deleteCaseFile,
  getCasesRootOverrideForTesting,
  listCases,
  readCase,
  saveConfig,
  setCasesRootForTesting,
  setConfigDirForTesting,
  writeCase,
} from '@aieval/core';/**
 * ⚠️ **这一条必须是类型专用的**：`@aieval/agents` 是被 `vi.mock` 的模块之一，
 * 而本文件落在工厂的**动态 import 闭包**上（`orchestrator-seams.ts` 静态 import 本文件，
 * 而各测试文件的工厂又 `await import('./testing/orchestrator-seams')`）⇒ 只要 import 里多出
 * **一个值成员**，就构成「工厂 → seams → fixtures → **正在求值中**的 `@aieval/agents`」这条
 * vite ModuleRunner 解不开的 await 环：整个文件 **0 个用例、无报错、无超时、零 CPU**（本包实测
 * 19/27 个文件如此 ⇒ `pnpm test` 整个不可用）。
 * `tsconfig.base.json:5` 的 `verbatimModuleSyntax: true` 会把整条类型专用的 import **擦除**，
 * 运行时边随之消失 —— 这就是修复的全部机制。
 * 换来的那一格（`makeFakeProvider` 的 `messageCapability`）改用逐字字面量，见下面那里的注释。
 * 守卫：`static-assertions.test.ts` 的 `describe('工厂动态 import 的闭包不得运行时 import
 * 被 mock 的模块（防收集期静默挂死）')`。
 */
import type {
  AgentErrorCode,
  AgentExitReason,
  AgentKind,
  AgentPermission,
  AgentProvider,
  AgentProviderMetadata,
  AgentRunInput,
  AgentRunResult,
  AskUserReply,
  AskUserRequest,
  SkillRef,
} from '@aieval/agents';
import type { JudgeInput } from '../judge';
// 类型专用（理由同上）：judge-agent 是编排测试里会被 mock 的模块，值 import 会造出收集期环
import type { AgentJudgeInput } from '../judge-agent';
// 同样是**类型专用**：`text-api` 是被 `vi.mock` 的模块，值 import 会在这里造出第二条环
import type { TextContentBlock, TextUsage } from '../text-api';
import { removeTreeWithRetry } from './cleanup';

/** 一个用完即删的临时家目录 */
export interface TempHome {
  /** 临时根目录（仓库、产物都在它下面） */
  root: string;
  /** 临时配置目录（相当于测试期的 ~/.aieval） */
  configDir: string;
  /** 临时工作区根目录（相当于测试期的 ~/.aieval-runs） */
  workspaceRoot: string;
  /** 临时用例根目录（相当于测试期的 ~/.aieval-cases；用例一文件一落在这里） */
  casesRoot: string;
  cleanup: () => void;
}

/**
 * 建临时家目录并把 config-store 指过去。
 * **立刻写一份指向临时目录的配置**：不写的话 `settings.workspaceRoot` 会回落到默认的 `~/.aieval-runs`，
 * `listRuns()` / `getRun()` 就会去读真实目录——「测试不碰真实 ~/.aieval-runs」必须由夹具本身保证，
 * 不能指望每个用例都记得先 seedConfig。
 * `cleanup` 会把 override 复位成 null：不复位的话，同文件后续用例（或忘记 cleanup 的用例）
 * 会继续往已删除的目录里写，症状是莫名其妙的 ENOENT。
 */
export function createTempHome(): TempHome {
  const root = mkdtempSync(join(tmpdir(), 'aieval-evaluator-'));
  const configDir = join(root, 'config');
  const workspaceRoot = join(root, 'runs');
  const casesRoot = join(root, 'cases');
  setConfigDirForTesting(configDir);
  // 用例目录也必须指到临时目录：默认根目录是真实的 ~/.aieval-cases，而 config 目录的 override 管不到它
  setCasesRootForTesting(casesRoot);
  seedConfig({ workspaceRoot });
  return {
    root,
    configDir,
    workspaceRoot,
    casesRoot,
    cleanup: () => {
      setConfigDirForTesting(null);
      setCasesRootForTesting(null);
      /**
       * 清理必须带重试：Windows 上**刚退出的 git 进程还会短暂捏着它自己的 cwd 句柄**
       * （用例里最后一次 git 调用与这里的删除之间没有任何同步点），现象是一次全量里随机一条用例红在
       * 清理阶段，报 `EPERM, Permission denied: …\aieval-evaluator-xxxx`，而它要测的东西早就跑完了。
       *
       * 为什么不是 `rmSync(root, { …, maxRetries: 40, retryDelay: 100 })`：
       * 「口径与 `mirror-harness.ts` 一致」是**错的**——`fs.rmSync` 不走白名单（见 `./cleanup`），
       * 实测 3ms 就抛、一次都没重试。重试只能是自己的（同 `mirror-harness.ts` 的自写 10×200ms）。
       */
      removeTreeWithRetry(root);
    },
  };
}

/**
 * 造一条供应商记录（默认 **openai** 协议：够 `codex` 行用，也够 **`dsh` 行**用——见下）。
 *
 * 协议在**供应商**上是单值（`Provider.protocolType`），在**智能体**上是集合
 * （`AgentProviderMetadata.protocolTypes`）。所以判据不是「相等」，而是
 * `acceptsProtocol(agentProvider.metadata, providerRecord.protocolType)`（`orchestrator.ts`）。
 *
 * 为什么这里不要求「dsh 行必须显式配一条 `protocolType: 'anthropic'` 的供应商」：dsh 的协议集合是
 * `['openai', 'anthropic']`（见 `protocolTypes` 的双协议声明），默认的 openai 记录即可——要求那一条时，夹具里
 * 写错一格就会让那两条 dsh 用例的绿色建立在**被 mock 的假元数据**上；
 * `makeFakeProvider` 的元数据仍逐格照真值填，那才是防止假绿的那一道。
 */
export function makeProviderFixture(overrides: Partial<Provider> = {}): Provider {
  const now = new Date().toISOString();
  return {
    id: randomUUID(),
    name: '测试供应商',
    protocolType: 'openai',
    baseUrl: 'https://fake.invalid/v1',
    // 假凭据：测试里不存在任何真实网络调用（text-api 被 vi.mock 掉、适配器是假的）
    apiKey: 'sk-test-not-a-real-key',
    models: [{ id: 'test-model', source: 'manual' }],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

/**
 * 全测试共用的**评分表夹具**：一张最小的表——一组、两项，满分 30（20 + 10）。
 * 为什么满分刻意不是 100：旧体系的总分是「5 维均分映射成百分制」，30 这个数一眼就能看出
 * 分数来自**权重加总**而不是任何百分比公式——夹具若取 100，两种算法在断言里长得一模一样。
 * 用例 / 一轮 / 一次评分三处共用同一张表：`makeScoreFixture` 的逐项判定按它的引用键生成，
 * 而编排层把 `run.rubric` 快照交给评分器——两边必须是同一张表，引用键才对得上。
 */
export const RUBRIC_FIXTURE: Rubric = {
  groups: [
    {
      name: '一、生产代码',
      items: [
        { id: 'A1', goal: '追加 agent 字段', weight: 20 },
        { id: 'A2', goal: '补 Javadoc', weight: 10 },
      ],
    },
  ],
};

/** 造一条用例记录；需要真实仓库的用例自己覆盖 repoPath */
export function makeCaseFixture(overrides: Partial<TestCase> = {}): TestCase {
  const now = new Date().toISOString();
  return {
    id: randomUUID(),
    title: '测试用例',
    repoPath: join(tmpdir(), 'aieval-not-a-real-repo'),
    commitHash: null,
    repoBranch: null,
    taskPrompt: '把 README 的标题改成中文',
    rubric: RUBRIC_FIXTURE,
    includeSteps: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

/** 造一个候选（字段齐全，避免每个用例各写一遍；id 与 branch 自洽） */
export function makeCandidateFixture(overrides: Partial<EvalCandidate> = {}): EvalCandidate {
  const id = overrides.id ?? randomUUID();
  return {
    id,
    agentKind: 'codex',
    providerId: 'provider-placeholder',
    providerName: '测试供应商',
    baseUrl: 'https://fake.invalid/v1',
    modelId: 'test-model',
    status: 'pending',
    branch: `test/${id}`,
    workspacePath: '',
    // 占位基线：真实基线是 40 位具体 hash，要等准备阶段由 prepareCandidateWorkspace 解析出来。
    // 这里用 ''（= 尚未准备）：EvalCandidateSchema 就是 `z.string()`，run.test.ts 明确断言
    // 「空串必须解析成功」，所以夹具无需伪造一个假的 40 位 hash（实现层修正第 14 条已据此改写）。
    baselineCommit: '',
    tokens: null,
    turns: null,
    durationMs: null,
    diff: null,
    score: null,
    error: null,
    // 缺省「还没跑过」= 0 次尝试（与契约里这一格的缺省值一致）
    attempts: 0,
    sessionId: null,
    followUps: 0,
    followUpRounds: 0,
    ...overrides,
  };
}

/** 造一轮评测（不落盘：要不要 saveRun 由用例决定） */
export function makeRunFixture(input: {
  workspaceRoot: string;
  id?: string;
  caseId?: string;
  caseTitle?: string;
  repoPath?: string;
  commitHash?: string | null;
  /** 这一轮跟的分支（`null` = 远端默认分支）；不填即 `null` */
  repoBranch?: string | null;
  /**
   * 这一轮用的**评分表快照**；不填即 `RUBRIC_FIXTURE`。
   * 为什么它是快照而不是从用例现取：评分阶段读的是 `run.rubric`（契约），改了用例的评分表
   * 之后重评，用的仍是当初那把尺子。夹具的缺省必须给出一张**与 `makeScoreFixture` 同一张**的表，
   * 否则假评分器生成的引用键与编排层交给评分器的表对不上。
   */
  rubric?: Rubric;
  /** 这一轮的「包含步骤」快照；不填即 `false`（与 `EvalRunSchema.includeSteps` 的缺省一致） */
  includeSteps?: boolean;
  executionMode?: ExecutionMode;
  /** 这一轮是否由评分智能体评分；不填即 `false`（与 `RunCreate.useAgentJudge` 的缺省一致） */
  useAgentJudge?: boolean;
  /** 这一轮是否开启应答面；不填即 `false`（与 `RunCreate.askUser` 的缺省一致） */
  askUser?: boolean;
  /** 这一轮是否允许人往运行中的智能体发消息；不填即 `false`（与 `RunCreate.injectMessages` 的缺省一致） */
  injectMessages?: boolean;
  /** 这一轮的用户备注；不填即空串（与 `EvalRunSchema.note` 的缺省一致） */
  note?: string;
  candidates?: EvalCandidate[];
  status?: EvalRun['status'];
}): EvalRun {
  return {
    id: input.id ?? randomUUID(),
    caseId: input.caseId ?? randomUUID(),
    caseTitle: input.caseTitle ?? '测试用例',
    note: input.note ?? '',
    repoPath: input.repoPath ?? join(tmpdir(), 'aieval-not-a-real-repo'),
    commitHash: input.commitHash ?? null,
    repoBranch: input.repoBranch ?? null,
    rubric: input.rubric ?? RUBRIC_FIXTURE,
    includeSteps: input.includeSteps ?? false,
    status: input.status ?? 'idle',
    executionMode: input.executionMode ?? 'parallel',
    useAgentJudge: input.useAgentJudge ?? false,
    askUser: input.askUser ?? false,
    injectMessages: input.injectMessages ?? false,
    candidates: input.candidates ?? [makeCandidateFixture()],
    workspaceBase: input.workspaceRoot,
    createdAt: new Date().toISOString(),
    startedAt: null,
    finishedAt: null,
  };
}

/** 安全阀：夹具批量动用例文件之前，必须先确认用例目录被指向了临时目录 */
function assertCasesRootOverride(): void {
  if (getCasesRootOverrideForTesting() === null) {
    // 安全阀：没有测试 override 时 `listCases()` 读的是真实家目录下的 ~/.aieval-cases，
    // 这里的一句 deleteCaseFile 就会删掉开发者的真实用例
    throw new Error('夹具失败：调用用例夹具前必须先 createTempHome()（用例目录尚未指向临时目录）');
  }
}

/**
 * 删掉当前（临时）用例目录里的**全部**用例文件。
 * 夹具表达「用例已被删除 / 这一轮还没建用例」的唯一方式——用例是一文件一落，
 * 光把配置里的 `cases` 置空已经不再表达任何事（那一格已经不在配置里了）。
 */
export function clearCases(): void {
  assertCasesRootOverride();
  for (const existing of listCases().cases) deleteCaseFile(existing.id);
}

/**
 * 覆盖某条已落盘用例的字段，按「手改过用例文件」的真实来路造：**直接写文件**，绕过写侧自检
 * （`createCase` / `updateCase` 拦得住空表与坏来源，而盘上那一份只能从工具外来）。
 */
export function overwriteCase(caseId: string, patch: Partial<TestCase>): TestCase {
  assertCasesRootOverride();
  const current = readCase(caseId);
  if (current === null) throw new Error(`夹具失败：用例文件不存在 ${caseId}`);
  const next = { ...current, ...patch };
  writeCase(next);
  return next;
}

/** 写一份临时配置（settings + 供应商）并把用例落到临时用例目录：默认评分模型为 null，需要评分的用例自己给 */
export function seedConfig(input: {
  workspaceRoot: string;
  providers?: Provider[];
  cases?: TestCase[];
  diffBudgetBytes?: number;
  defaultJudge?: Settings['defaultJudge'];
  /** 默认评分智能体；不填即 `null`= 未配置，与 `SETTINGS_DEFAULTS` 一致） */
  defaultJudgeAgent?: Settings['defaultJudgeAgent'];
  /**
   * 设置页那份 **MCP 条目**。不填 = 用 `SETTINGS_DEFAULTS` 的预置两项——
   * 「没配」与「配了预置那两项」在注入侧是两件事，故要测「一台都没有」的用例必须显式传 `{}`。
   */
  mcpServers?: McpServers;
  /**
   * `settings.skills.entries`：**停用名单**（缺省 = 空名单 = 全部启用）。
   * 技能本身不在这里 seed——它们住在 `<配置目录>/skills/`（`home.configDir` 下），由用例直接造。
   */
  skills?: Settings['skills']['entries'];
  /** 设置页那份**自定义请求头**（不填 = 空表）：与 `mcpServers` 同一条口径 */
  customHeaders?: Settings['customHeaders'];
  /**
   * 模型请求失败后的重试次数（不填 = 契约默认 10）。
   * 它是「四家对齐」那一格：候选 / 追问 / 评分三处是否真把它交给了 `run()`，由假适配器记下的值判。
   */
  modelRetries?: Settings['modelRetries'];
}): void {
  // 用例是**一文件一落**，不再随 saveConfig 覆盖写：所以每次 seed 都要先把上一批清掉，
  // 否则「这一次 seed 没给用例」的用例（`seedConfig({ workspaceRoot })` 表示「用例已被删除」）
  // 会因为上一批文件还在而测不到它要测的那条分支
  assertCasesRootOverride();
  clearCases();
  for (const item of input.cases ?? []) writeCase(item);

  saveConfig({
    settings: {
      ...SETTINGS_DEFAULTS,
      workspaceRoot: input.workspaceRoot,
      diffBudgetBytes: input.diffBudgetBytes ?? SETTINGS_DEFAULTS.diffBudgetBytes,
      defaultJudge: input.defaultJudge ?? null,
      defaultJudgeAgent: input.defaultJudgeAgent ?? null,
      ...(input.mcpServers === undefined ? {} : { mcpServers: input.mcpServers }),
      ...(input.skills === undefined ? {} : { skills: { entries: input.skills } }),
      ...(input.customHeaders === undefined ? {} : { customHeaders: input.customHeaders }),
      ...(input.modelRetries === undefined ? {} : { modelRetries: input.modelRetries }),
    },
    providers: input.providers ?? [],
  });
}

/** 假文本 API 的一次调用记录：单轮与多轮共用同一个入口（多轮的 messages 长度会大于 1） */
export interface FakeTextCall {
  route: unknown;
  /**
   * 完整对话（单轮就是一条 user 消息；修复轮是 `user / assistant / user`）。
   * `content` 与真实 `ChatMessage` 同形：字符串（纯文本消息）或内容块数组（意图 + 附件）。
   */
  messages: { role: string; content: string | TextContentBlock[] }[];
  system?: string;
  /**
   * 实际交给文本 API 的**思考强度**（未给则 `undefined`）。
   * 为什么必须记录：它是「这一分用什么强度打的」在**评分器这一层**的唯一观测点——漏传是静默的
   * （评分照出，只是模型按网关的缺省档跑），而记账那一格写 `null` 与写真实档名在契约上都合法。
   */
  effort?: string;
}

/** 假文本 API 的状态：返回值 / 失败方式 / 收到的入参 */
export const fakeTextApi = {
  reply: '',
  /**
   * 按调用序号给不同答复（第 N 次调用用第 N 条；用完之后一律用**最后一条**）。
   * 为什么需要它：结构修复是**多轮**的，而「第一轮答错、第二轮答对」这条主路径
   * 必须能被真的走一遍——只有 `reply` 一个槽位时，用例只能造出「每轮都答错」。
   * `calls` 仍记录 mode；这里**不**在 mode 里加第四个值，是为了让既有用例的断言一字不改。
   */
  replies: [] as string[],
  /**
   * 每一次调用**上游自报的用量**。与 `replies` 同一套序号：第 N 次调用用第 N 条，
   * 越界取最后一条；`usages` 为空时一律用 `usage`。
   * 为什么要按序号给：结构修复是**多轮**的，而「用量跨轮累计」这条口径只有在两轮拿到
   * **不同的数**时才测得出来（两轮同值时，「累计」与「只记最后一轮」长得一模一样）。
   */
  usages: [] as (TextUsage | null)[],
  /** 每一次调用的默认用量；`null` = 上游没报（与真实外壳同一条口径，**绝不填 0**） */
  usage: { input: 10, cached: 0, output: 2 } as TextUsage | null,
  failure: null as Error | null,
  calls: [] as FakeTextCall[],
};

/** 每个用例开头调它：模块级状态在同一测试文件里是共享的 */
export function resetFakeTextApi(): void {
  fakeTextApi.reply = '';
  fakeTextApi.replies.length = 0;
  fakeTextApi.usages.length = 0;
  fakeTextApi.usage = { input: 10, cached: 0, output: 2 };
  fakeTextApi.failure = null;
  fakeTextApi.calls.length = 0;
}

/** 这一轮该回什么：`replies` 有值就按序号取（越界取最后一条），否则用 `reply` */
function replyForCall(): string {
  if (fakeTextApi.replies.length === 0) return fakeTextApi.reply;
  const index = Math.min(fakeTextApi.calls.length - 1, fakeTextApi.replies.length - 1);
  return fakeTextApi.replies[index] ?? fakeTextApi.reply;
}

/** 这一轮该报多少用量：与 `replyForCall` 同一套序号规则 */
function usageForCall(): TextUsage | null {
  if (fakeTextApi.usages.length === 0) return fakeTextApi.usage;
  const index = Math.min(fakeTextApi.calls.length - 1, fakeTextApi.usages.length - 1);
  return fakeTextApi.usages[index] ?? fakeTextApi.usage;
}

/**
 * 供 `vi.mock('./text-api', …)` 用作替代模块：`callTextApi` 与 `callTextApiConversation`
 * **都要给**——`judgeCandidate` 现在走多轮入口，只给单轮那一支会让整个评分域在测试里 import 到 undefined。
 * 两者记进同一个 `calls`（同一个边界、同一套断言），单轮被展开成一条 user 消息。
 */
export function fakeTextApiModule(): {
  callTextApi: (route: unknown, input: { system?: string; prompt: string; effort?: string }) => Promise<string>;
  callTextApiConversation: (
  route: unknown,
  input: { system?: string; messages: { role: string; content: string | TextContentBlock[] }[]; effort?: string },
  ) => Promise<{ text: string; usage: TextUsage | null }>;
} {
  const run = async (
    route: unknown,
    input: { system?: string; messages: { role: string; content: string | TextContentBlock[] }[]; effort?: string },
  ): Promise<{ text: string; usage: TextUsage | null }> => {
    fakeTextApi.calls.push({
      route,
      messages: input.messages,
      ...(input.system === undefined ? {} : { system: input.system }),
      effort: input.effort,
    });
    if (fakeTextApi.failure !== null) throw fakeTextApi.failure;
    return { text: replyForCall(), usage: usageForCall() };
  };
  return {
    // 单轮也是一条真的转发：真实 `callTextApi` 把 `effort` 一起交给 `buildBody`，
    // 夹具漏转的话「生成 / 识别那条路带没带强度」在测试里会永远看不见（假绿）
    callTextApi: (route, input) => run(route, {
      messages: [{ role: 'user', content: input.prompt }],
      ...(input.system === undefined ? {} : { system: input.system }),
      effort: input.effort,
    }).then((result) => result.text),
    callTextApiConversation: (route, input) => run(route, input),
  };
}

/**
 * 造一个**真实**的小 git 仓库（真 git，不是 mock）。
 * 为什么工作区相关的用例必须用真仓库：最重要的一条守卫是「每个候选工作目录互不相同」，
 * 而假造复制/checkout 等于把守卫建立在自己的假设上——真仓库能让 prepareCandidateWorkspace 真的
 * 复制目录、真的 checkout、真的建分支，共用目录的实现在它面前藏不住。
 */
export function initFixtureRepo(dir: string): { repoPath: string; commit: string } {
  mkdirSync(dir, { recursive: true });
  runGit(dir, ['init', '-q', '-b', 'main']);
  runGit(dir, ['config', 'user.email', 'test@example.invalid']);
  runGit(dir, ['config', 'user.name', 'aieval-test']);
  writeFileSync(join(dir, 'README.md'), '# 测试仓库\n', 'utf8');
  writeFileSync(join(dir, 'src.txt'), 'hello\n', 'utf8');
  runGit(dir, ['add', '.']);
  runGit(dir, ['commit', '-q', '-m', 'init']);
  return { repoPath: dir, commit: runGit(dir, ['rev-parse', 'HEAD']).trim() };
}

/**
 * 跑一条 git 命令；失败时把 stderr 一起抛出来（静默失败的夹具会把排查成本抬得很高）。
 *
 * `-c core.autocrlf=false` 不是可选的：Git for Windows 的**系统级** gitconfig
 * 就带 `core.autocrlf=true`，而产品的唯一 git 入口（core 的 `execute`，`git-exec.ts:26`）**总是**
 * 带这个 `-c`——口径是「工作树字节与仓库一致」。夹具不带它的话，`git clone` 检出的工作树是 CRLF
 * 而 blob 是 LF，于是 `collectDiff`（同样走 `execute`）把 README.md / src.txt 这类**一个字节都没被
 * 改过**的文本文件算成改动：`orchestrator-run-candidate` 的「改动前」diff 会从 0 个文件变成
 * `+3 −2`，用例红在 `filesChanged` 上，而真因与协议、与适配器都无关。
 * core 侧的三份 harness（`git-diff-harness` / `git-repo-harness` / `workspace-harness`）早就带着它，
 * evaluator 这边是漏了。
 */
function runGit(cwd: string, args: string[]): string {
  try {
    return execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' });
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr ?? '';
    throw new Error(`git ${args.join(' ')} 失败：${stderr || String(error)}`);
  }
}

/** 造一个合法的 ScoreResult（总分按 contracts 的 composeTotalScore 算，夹具里不另写一份公式） */
export function makeScoreFixture(
  achieved = true,
  judgeProviderId = 'judge-provider',
  judgeModelId = 'judge-model',
  judgeAgentKind: AgentKind | null = null,
): ScoreResult {
  const rubric = RUBRIC_FIXTURE;
  const keys = rubricItemKeys(rubric);
  const items = rubric.groups.flatMap((group) => group.items);
  const judgments = keys.map((key, index) => ({
    id: key,
    // 第一个参数改成布尔之后，`makeScoreFixture(false)` = 一项都没达成 = 0 分
    achieved,
    reason: `${items[index]?.goal ?? key}：假评分器给 ${achieved ? '达成' : '未达成'}`,
  }));
  return {
    judgments,
    totalScore: composeTotalScore(rubric, judgments),
    maxScore: rubricMaxScore(rubric),
    verdict: '假评分器的总评',
    raw: '{"fake":true}',
    judgeProviderId,
    judgeModelId,
    judgedAt: new Date().toISOString(),
    judgeAgentKind,
    judgeEffort: null,
    // 夹具一律走提示词契约（老记录读盘后同样是 false）：要造「被 schema 约束的那一份」，
    // 先给本夹具加一个可选入参，别在用例里手抄整个 ScoreResult
    structuredOutput: false,
    // 评分自己的花销：假评分器不记账，两格给 null（真实通路各有专门用例钉住）。
    // 需要「有用量那一份」的用例同样走「给夹具加可选入参」这条路，不要手抄整个 ScoreResult
    judgeTokens: null,
    judgeDurationMs: null,
  };
}

/** 一次假适配器调用的记录：编排层的用例靠它断言「谁在什么时候跑、并发峰值多少、拿到的路由是什么」 */
export interface FakeAgentCall {
  kind: AgentKind;
  cwd: string;
  configHome: string;
  baseUrl: string;
  modelId: string;
  /**
   * 实际交给适配器的**模型能力**两格（窗口 / 输出上限，原样记下）。
   * 为什么必须记录：route 是「事实 → 方言」的唯一通道，而编排层少填这一格的后果是
   * **静默**的——cc 不加后缀、codex 不写 `model_context_window`、dsh 不写 settings.yaml，
   * 三家的运行都照常成功，只是模型跑在另一个窗口上。没有这一格就没有任何用例能看见它。
   */
  contextWindow?: number;
  maxOutputTokens?: number;
  /** 实际交给适配器的思考强度（未选则 undefined）：与窗口同理，漏传是静默的（模型按默认档跑） */
  effort?: string;
  /**
   * 实际交给适配器的 Web Search 开关（候选执行**永远显式** true / false；评分 / 同步不传）。
   * 漏传这一格时适配器会按「未表态」走厂商默认——候选开关就静默失效了，故必须记录。
   */
  webSearch?: boolean;
  /**
   * 实际交给适配器的提示词（原样记下）。
   * 为什么必须记录：「拼出提示词」与「拼出来的那一份真的被送进 `run()`」是两件事，
   * 而智能体评分通路的全部理由（基线、按需读、只读）都只在这份文本里——不记录它，
   * 把 `prompt` 传空或把题面与评分标准项表格传反的改动能让所有用例保持全绿。
   */
  prompt: string;
  /**
   * 本次运行拿到的**权限档**（原样记下）。
   * 为什么必须记录：它是「候选能改、评审者不能改」这条例在**执行层**的唯一落点——
   * 编排层把两处都传成 `'full'`（或都传成 `'read-only'`）时，行照样跑完、分数照样出得来，
   * 没有任何别的可观测差异（提示词里那句「只读评审」只是要求，不是强制）。
   */
  permission: AgentPermission;
  /**
   * 实际交给适配器的 read-only 额外读放行路径（原样记下；`undefined` = 这一格根本没传）。
   *
   * 为什么必须记录：评分通路要把执行过程记录的磁盘路径透传进 `extraReadPaths`
   * （claude 据此把 `--add-dir` 扩进 `dontAsk` 的预授权范围），而**漏传是静默的**——评审者
   * 只是读不到 cwd 之外的记录文件，分数照样出得来；多传 / 传错同样没有任何别的可观测差异。
   * 故取值刻意保留 `undefined`，不兜成 `[]`。
   */
  extraReadPaths?: string[];
  /**
   * 实际交给适配器的结构化输出 schema（原样记下；`undefined` = 这一格根本没传）。
   *
   * 为什么必须记录：编排层总是传这一格（`outputSchema` 表达「我想要」），而**骨架一律把它交给
   * `start`**（不再替厂商摘键）⇒ 这一格是「调用方要的 schema 到底有没有走到适配器」的唯一观测点：
   * 若某处把它吞掉，别处没有任何可观测差异——行照样跑完、分数照样出得来，只是答复不再被约束。
   * 取值保留 `undefined`（而不是缺省成 `null`）：「这一格根本没传」正是要被钉住的事实。
   */
  outputSchema?: unknown;
  /**
   * 实际交给适配器的 **MCP 条目**（原样记下；`undefined` = 这一格根本没传）。
   *
   * 为什么必须记录：这一格的落点是「**只有**候选执行阶段、且由编排层从配置快照填入」
   * （控制权在编排层）——漏传是静默的（那一家照常跑完，只是仓库里一台 MCP 都没有，
   * 界面上的「候选 MCP」会记成 `unverified`），多传（评分那一次也带上）同样是静默的。
   * 两个方向都只有这一格看得见，故取值刻意保留 `undefined`，不兜成 `{}`。
   */
  mcpServers?: McpServers;
  /**
   * 实际交给适配器的**技能清单**（原样记下；`undefined` = 这一格根本没传）。
   *
   * 为什么必须记录：这一格的落点是「**只有**候选执行阶段、且由编排层从技能根扫出来」——
   * 漏传是静默的（那一行照常跑完，只是候选配置目录里一条 skill 都没有，而厂商侧对「没有这条 skill」
   * 不报任何错），多传（评分那一次也带上）同样是静默的。两个方向都只有这一格看得见，
   * 故取值刻意保留 `undefined`，不兜成 `[]`。
   */
  skills?: SkillRef[];
  /**
   * 实际交给适配器的**自定义请求头**（原样记下；`undefined` = 这一格根本没传）。
   *
   * 为什么必须记录：这一格的落点是「编排层从配置快照填、空集不给键」——**漏传是静默的**：
   * 四家都照常跑完、分数照样出得来，只是发往网关的请求里少了几条头（网关侧若有路由 / 计费规则
   * 认这几条头，表现是「行为变了但没有任何报错」）。候选执行、追问、评分三处都读同一张表，
   * 三处各会不会填只有这一格看得见；故取值刻意保留 `undefined`，不兜成 `{}`。
   */
  requestHeaders?: Record<string, string>;
  /**
   * 实际交给适配器的**模型请求重试次数**（原样记下；`undefined` = 这一格根本没传）。
   *
   * 为什么必须记录：与 `requestHeaders` 同一条判据面——漏传是静默的（四家各自回落到厂商默认
   * 10 / 1 / 5 / 0，行照常跑完、分数照样出得来，只是「四家对齐」这件事没发生），
   * 而这条只有假适配器记下的值看得见。取值保留 `undefined`，不兜成契约默认值。
   */
  modelRetries?: number;
  /**
   * 这一次运行拿到的入参上**有没有提问回调**（`input.onAskUser !== undefined`）。
   *
   * 为什么记「键在不在」而不是「被调用了几次」：应答面的**闸门**就是这一格——适配器按它决定
   * 挂不挂厂商钩子、开不开开关、改不改权限档（`AskUserPort.available`），故「不开启 ⇒ 这一格缺席」
   * 正是零回归那条判据在适配器边界上的形状。
   */
  askUserAttached: boolean;
  /** 假适配器**代模型问了几次**（脚本里写了 `askUser` 就是一次，与有没有人接无关） */
  askUserAttempts: number;
  /** 回调真的被调用了几次（编排层那一端收到几份请求）；`attempts - calls` = 没人接的次数 */
  askUserCalls: number;
  /** 回调交回来的那几份答复（顺序即提问顺序）：闸门开着时用来看「答复回到了适配器手里」 */
  askUserReplies: AskUserReply[];
  /**
   * 这一次运行拿到的入参上**有没有注入端口**（`input.inject !== undefined`），以及它开着没有。
   * 与 `askUserAttached` 同一用途：人工消息面的闸门就是这一格——
   * 「没开 ⇒ 适配器一格都不挂」这条零回归判据在适配器边界上的形状。
   */
  injectAttached: boolean;
  injectAvailable: boolean;
  /** 脚本让它取件之后交回来的那些 `messageId`（见 `FakeAgentScript.injectDrain`） */
  injectDelivered: string[];
  /**
   * 这一次运行拿到的**续接会话 id**（`input.resume?.sessionId`；`undefined` = 这一格根本没传）。
   *
   * 为什么必须记录：追问的全部价值就在这一格上——不传 / 传成另一候选的 id / 传成 `null` 时，
   * 行照样跑完、分数照样出得来（厂商那边只是开了一条空的新会话），而界面上一切正常。
   * 取值刻意保留 `undefined`（不兜成 `null`）：「没传这一格」正是「又从头开了一段」的判据。
   */
  resumeSessionId?: string;
  startedAt: number;
  finishedAt: number | null;
  exitReason: AgentExitReason | null;
  aborted: boolean;
}

/** 假适配器的候选为脚本（按 kind 设置） */
export interface FakeAgentScript {
  /**
   * ok=正常返回；error=返回 ok:false；gate=挂起等测试放行（被终止时按协作适配器返回 canceled）；
   * hang=永不返回且无视 signal（模拟非合作适配器，只有编排层的硬停能收场）；
   * throw=run() 直接抛异常（模拟契约违例：契约说 run() 返回 ok:false，不抛）；
   * late=睡到**编排层已经按超时收尾之后**才投递日志并成功返回（闸门守卫要用它）
   */
  mode?: 'ok' | 'error' | 'gate' | 'hang' | 'throw' | 'late';
  /** `mode: 'late'` 睡多久（毫秒）：要比外层硬停更长，才落在「已经收尾」之后 */
  lateMs?: number;
  /** `mode: 'late'` 迟到投递的那条日志文本 */
  lateText?: string;
  /** 适配器**自报**超时（`exitReason: 'timed-out'`）；没有内层 `timeoutMs` 了，这里直接收场 */
  selfTimeout?: boolean;
  /** 返回前写进工作区的文件（内容里建议带上 cwd，便于把调用对回具体行） */
  files?: { path: string; content: string }[];
  /** `mode: 'error'` 时**不带** error 字段：复现「ok:false 却没有原因」的契约违例 */
  omitError?: boolean;
  /**
   * `mode: 'error'` 时返回的归因码（缺省 `AGENT_FAILED`）。
   * 为什么需要这一格：评分通路要把上游归因（`AUTH_FAILED` / `RATE_LIMITED`）**原样**带出来，
   * 而归因码写死的话，「透传 `result.error.code`」与「写死 `'AGENT_FAILED'`」两种实现在用例面前没有区别
   *（与 `omitError` 同一类旋钮：都是为了让契约违例 / 各归因分支能被真的走一遍）。
   */
  errorCode?: AgentErrorCode;
  /**
   * `mode: 'error'` 时返回的**文案**（缺省那句「假适配器：进程非零退出」）。
   * 为什么需要这一格：有几条归因的文案是**适配器自己写的**（技能装不进去那条点名到条：
   * 「装入技能「x」失败：源目录读不到 …」），而「编排层原样照传」与「编排层重写一遍」
   * 在别的格子上没有任何区别。
   */
  errorMessage?: string;
  tokens?: { input: number; cached: number; output: number } | null;
  /**
   * 适配器自报的耗时（毫秒）。不写就按夹具自己的墙钟算（真实适配器也是自报值，见
   * `AgentRunResult.durationMs`）。
   * 为什么需要这一格：评分详情要显示**评分那一段**的耗时，而假适配器的墙钟是
   * 「几毫秒」——不钉住一个具体数字的话，「取适配器自报值」与「写死 0」「取我们的掐表」
   * 三种实现在用例面前一模一样（假绿）。
   */
  durationMs?: number;
  /**
   * **子智能体那一份**用量（`AgentRunResult.subagentTokens` 必填）。
   * 与 `tokens` 同一格口径：脚本没写这一项就是「没采到」（`null`），写了就原样透传（含显式的 `null`）。
   */
  subagentTokens?: { input: number; cached: number; output: number } | null;
  /**
   * **子智能体那一份**轮次（`AgentRunResult.subagentTurns` 必填）。
   * 与上面那一格同一条口径：脚本没写这一项就是「没采到」（`null`），写了就原样透传（含显式的 `null`）。
   * 数值上必须 ≤ `turns`（不变量）——夹具给出违反它的组合，等于把一份不可能落盘的快照
   * 当成正常输入。
   */
  subagentTurns?: number | null;
  turns?: number | null;
  /**
   * 适配器自报的会话 id（`AgentRunResult.sessionId` 必填）。
   * 不填即 `null`（= 这次没拿到）——夹具不替适配器编一条会话出来；要造「落盘后能续接」
   * 那种形态时显式给一个 id。
   */
  sessionId?: string | null;
  /**
   * `applied.structuredOutput`（适配器上报的**每-run**通道事实）。不写就按真适配器的候选为现算：
   * cc / codex 拿到 schema 时报 `true`（原生通道），dsh 恒 `false`（只有填充层）。
   * 为什么留这一格旋钮：要造「厂商这一轮没照做」（网关把 schema 丢了）这种形态时，
   * 写死现算式子就造不出来——而那一格正是记账与降级留痕的判据。
   */
  structuredOutput?: boolean;
  /**
   * 最终答复（`AgentRunResult.finalText`）。
   * 不填即 `null`（= 没采到），`''` 是「明确回了空答复」——两者含义相反，与 tokens/turns 同一格口径。
   */
  finalText?: string | null;
  /**
   * `finish()` 之前逐条投给 `input.onEvent` 的脚本事件：模拟适配器在跑动期发出的日志行
   * （评分通路的用例靠它钉住转发出去的日志**原样落流、不加前缀**）。
   * `seq` 由 core 的事件写入器分配（`events.ts` 的口径：调用方传进来的会被覆盖），这里给 0 即可。
   */
  events?: { stream: 'stdout' | 'stderr'; text: string }[];
  /**
   * `finish()` 之前**原样**投递的事件（不经任何加工）：用来钉住「所有类型逐字段透传、
   * 谁都不加前缀」这类透传口径。
   * 与 `events` 分开而不是合并成一格：后者是「日志行」的便捷写法（绝大多数用例只需要它），
   * 合并会变成「按 type 变形的联合」，用例读起来还得先解类型。
   */
  rawEvents?: AgentEvent[];
  /**
   * `finish()` 之前逐条投给 `input.onMessage` 的消息：用来验证编排层把
   * 「消息 → `messages.jsonl`」这条接线接上了（**只给消息内容，信封由夹具补全**，
   * 用例因此不必手写 `messageId` / `mergeKey` 这些与断言无关的格）。
   * `chunk` 缺省 `'snapshot'`；给 `'delta'` 的那条**不落盘、只广播**（编排层的分叉，
   * 用例靠它钉住「delta 只进实时通道」——夹具同步把 `assembly` 补成 `'open'`，形状与真实 delta 一致）。
   */
  messages?: { text: string; roundTrip?: number; subagentId?: string | null; chunk?: 'snapshot' | 'delta' }[];
  /**
   * `finish()` 之前逐条投给 `input.onSubagent` 的子任务行：验证「派发视图 → 同一个记录文件」这条接线。
   * 只给身份与状态，其余格由夹具补成合法形状。
   */
  subagents?: { subagentId: string; status?: SubagentRecord['status']; name?: string | null }[];
  /**
   * `finish()` 之前**代模型问一次**（`input.onAskUser`）：模拟适配器把厂商的提问钩子接到骨架的
   * 提问端口上。四家真实的问法各不相同（原生钩子 / 宿主工具 handler），但到了这一格都长成
   * 「拿一个请求、要一个答复」——夹具扮演的是**厂商那一端**，编排层那一端由被测代码实现。
   *
   * **只给请求、不给答复**：答复从哪来是**被测代码那一半**（挂起表 + 应答入口或预算），
   * 夹具替它编一份就等于把「有人答了」这条判据变成自述。它只负责问，并把交回来的那一份记下。
   *
   * 不填 = 这个候选不问。填了而回调缺席（闸门没开）时**如实记一次 attempts、零次 calls**：
   * 「不问就不动」与「一次都不被调用」两条判据靠这两个数分开。
   */
  askUser?: { request: AskUserRequest };
  /**
   * 在 `finish()` 之前**像真适配器那样取一次件并交出去**：`drain(boundary)` →
   * 逐条 `markDelivered(ids, retract)`。取到的 `messageId` 记在 `call.injectDelivered` 上。
   *
   * 为什么需要这一格：编排层那一侧的接缝（闸门 → 端口 → 账本 → 候选快照的计数）只有把
   * 「适配器真的取走并确认交付」这一步走一遍才连得起来。夹具扮演的是**适配器那一端**
   * （取件归它认边界），编排层那一端由被测代码实现。
   * 不填 = 这个候选不取件（一条消息就留在队列里，等编排层的等待预算收场）。
   */
  injectDrain?: 'round' | 'idle';
}

export const fakeAgents = {
  calls: [] as FakeAgentCall[],
  concurrent: 0,
  maxConcurrent: 0,
  /** gate 模式下挂起的 run：cwd → 放行函数 */
  gates: new Map<string, () => void>(),
  scripts: new Map<AgentKind, FakeAgentScript>(),
  /**
   * 「这一批假运行属于哪一代」的计数器（见 `resetFakeAgents`）。
   * 假适配器在 `run()` 入口把它抄一份，`finish()` / 抛异常两条出口只在**抄到的那一代还成立**时
   * 才动 `concurrent` / `maxConcurrent`。
   */
  generation: 0,
};

/**
 * 每个用例开头调它：模块级状态在同一测试文件里是共享的。
 *
 * `generation += 1` 是**载重**的，不是记账：`concurrent` 是模块级计数器，而 `resetFakeAgents()`
 * 只能把它清零、**没法让一个已经在 gate 里挂着的 `run()` 落定**。于是用例超时（本机上的
 * 环境性超时，实测有 60s 以上才建完夹具的）把一行丢在 gate 里之后，那一行唯一的终结者是
 * **编排层的候选兜底定时器**（默认配置下约 33 分钟后才响）；它迟到的那一次 `concurrent -= 1`
 * 会落进**后面某个用例**的断言窗口里，让「三个候选同时在跑」这条断言以 `expected 3, received 2`
 * 随机变红——已经真实发生过一次，且那种红不可复现、只能靠重跑碰运气。
 * 代际守卫把「上一代的出口」整条作废：它不再改任何计数，也不再改 `calls` / `gates`。
 * 注意它**只**管跨用例的迟到出口：同一代内部的并发计数一个字节都没动（那些峰值断言照旧）。
 */
export function resetFakeAgents(): void {
  fakeAgents.generation += 1;
  fakeAgents.calls.length = 0;
  fakeAgents.concurrent = 0;
  fakeAgents.maxConcurrent = 0;
  fakeAgents.gates.clear();
  fakeAgents.scripts.clear();
}

/** 放行某一候选的 gate（按 cwd）；没有等待者时是空操作 */
export function releaseAgent(cwd: string): void {
  fakeAgents.gates.get(cwd)?.();
}

/** 放行当前所有 gate */
export function releaseAllAgents(): void {
  for (const release of [...fakeAgents.gates.values()]) release();
}

/**
 * 假 provider 的**消息能力**声明：编排层不读它（它服务内容级视图），故这里用最宽松的一份形状桩，
 * 四家共用；各家的真值在各自的 `providers/<kind>/index.ts` 里，由 agents 包的一致性用例钉住。
 *
 * **为什么是逐字字面量、而不是 `permissiveMessageCapability()`**：那个函数要用就得从
 * `@aieval/agents` **运行时** import 进来，而它正是被 `vi.mock` 的模块之一 ⇒ 夹具会被卷进
 * 「工厂 → seams → fixtures → 在飞模块」那条环（见本文件 `:34` 那条 import 的注释）。
 * 字面量把这条运行时边**彻底去掉**，且不需要任何运行时读——**不要**改用
 * `vi.importActual('@aieval/agents')` 现取（那只是把边挪到执行期，风险面不明），
 * 也**不要**在夹具里另写一个同名复制函数（那是第二份真源）。
 * （那个函数只在 `agents` 包内测试里用，用不着再权衡。）
 *
 * 等价性：与 `agents/src/types.ts` 的 `permissiveMessageCapability()` 返回值**逐格等价**（17 格
 * = 6 个能力位 + 5 对 `Source`/`Reason` + `notes`）；将来 `MessageCapability`（`contracts/src/agent-message.ts:401-463`）
 * 新增必填格时 `tsc` 会**直接点名**，故这份字面量不会静默过期。
 */
const FAKE_MESSAGE_CAPABILITY: AgentProviderMetadata['messageCapability'] = {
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
  subagentSource: 'wire',
  subagentReason: null,
  streamingDeltaSource: 'wire',
  streamingDeltaReason: null,
  notes: [],
};

/**
 * 假 provider 的**注入面声明**（第五组）：只逐字照抄各家真值里**编排层会读的那一格**——
 * `resume`（追问那一格判据：`state !== 'yes'` ⇒ 拒绝追问）。
 *
 * 为什么投递 / 撤回那几格是同一份显式占位而不是各家真值：它们**没有一个消费方在本包内**
 * （投递由适配器按端口取件、撤回在 api 的端点上），抄一遍等于把四家各 30 候选的代价事实
 * 复制到第二个文件里，而两份必然漂移；占位值把这件事写在脸上（`unverified` + 说出原因），
 * 真值仍只有各家 `providers/<kind>/index.ts` 那一份。
 * `resume` 那一格必须照抄：追问的可用性与拒绝原因读的就是它，填错了整组用例都在测一个假前提。
 */
function fakeTurnInjection(resume: TurnInjectionCapability['resume']): TurnInjectionCapability {
  const placeholder: TurnInjectionCell = {
    state: 'unverified',
    reason: 'unverified',
    channel: 'wire',
    gate: null,
    experimental: false,
    proofDriver: 'synthetic-fixture',
    proofDriverReason: 'evaluator 夹具不模拟投递面（这一格在本包内没有消费方）：真值在各家 providers/<kind>/index.ts',
  };
  return {
    delivery: { round: placeholder, idle: placeholder },
    retract: {
      round: { state: 'unverified', reason: 'evaluator 夹具不模拟撤回面' },
      idle: { state: 'unverified', reason: 'evaluator 夹具不模拟撤回面' },
    },
    resume,
    notes: [],
  };
}

/** 续接那一格的真值（`channel` / `gate` / `proofDriver` 逐格照抄），四家各一条 */
const FAKE_RESUME_CELLS = {
  cc: {
    state: 'yes',
    reason: null,
    channel: 'wire',
    gate: null,
    experimental: false,
    proofDriver: 'real-path',
    proofDriverReason: null,
  },
  codex: {
    state: 'yes',
    reason: null,
    channel: 'wire',
    gate: null,
    experimental: false,
    proofDriver: 'real-path',
    proofDriverReason: null,
  },
  pi: {
    state: 'yes',
    reason: null,
    channel: 'in-process-sdk',
    gate: null,
    experimental: false,
    proofDriver: 'real-path',
    proofDriverReason: null,
  },
  dsh: {
    state: 'yes',
    reason: null,
    channel: 'wire',
    gate: null,
    experimental: false,
    proofDriver: 'real-path',
    proofDriverReason: null,
  },
  oc: {
    state: 'unverified',
    reason: 'unverified',
    channel: 'wire',
    gate: null,
    experimental: false,
    proofDriver: 'synthetic-fixture',
    proofDriverReason: 'evaluator 夹具不模拟 OpenClaw 的续接；真路径守卫在 providers/openclaw 的真机用例里',
  },
} satisfies Record<AgentKind, TurnInjectionCapability['resume']>;

/**
 * 假 provider 的元数据：与**真实注册表**逐格一致（各家真值在 `providers/<kind>/index.ts`，
 * 由 agents 包的元数据回归网钉住）。
 *
 * 为什么是 `Record<AgentKind, …>` 而不是一串 `kind === '…' ? … : …` 三元链：三元链漏掉一家时
 * **照样编译、照样有默认分支**，而这个文件是 evaluator 全部编排用例的元数据来源——新家接进来时
 * 「夹具悄悄给了它别家的协议集合」不会有任何判据发现（真值改动与夹具漂移只会在很久以后以
 * 某条用例的怪结论显形）。穷尽映射让漏格变成 `tsc` 当场点名。
 *
 * 为什么不能随手写个「默认值」：编排层的协议校验读的就是这份元数据
 *（`orchestrator.ts`：`acceptsProtocol(agentProvider.metadata, providerRecord.protocolType)`），
 * 夹具里写错一格，对应那几条用例的绿色就建立在**被 mock 的假元数据**上
 * （改回真值，两条 dsh 用例立刻以 `CONFLICT` 变红）。`run()` 的候选为完全由脚本决定。
 */
const FAKE_PROVIDER_METADATA = {
  cc: {
    protocolTypes: ['anthropic'],
    // capability 只有两格（照着真注册表）：结构化输出没有能力位——走没走原生通道由适配器按本次
    // 运行上报（`applied.structuredOutput`），框架里不留任何按家判能力的代码
    capability: { cancelMidTurn: true, usage: true },
    // 档位域照**真值**填（各家首项都是 `off`，claude 的关闭走
    // `thinking: { type: 'disabled' }`、codex 的走 `none`）。编排层不读它（交集在 api 层算），
    // 但填成一份万能表会让「假 provider 与真注册表逐格一致」这条前提在审计时看不出破绽。
    reasoningEfforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
    webSearch: true,
    /**
     * 注入面声明：照**真值**填（MCP 与 skill 两条下发通路都通）。编排层不读它，
     * 但「假 provider 与真注册表逐格一致」是这份夹具的前提——填一份宽松桩会让审计看不出破绽。
     */
    injection: {
      mcp: { state: 'yes', reason: null },
      skills: { state: 'yes', reason: null },
      notes: [],
    },
    /**
     * 交互面声明同真值（取值那几格；`notes` 与「凭什么是这个驱动」的散文不进逐格一致这条前提）。
     * 编排层只读 `askUserChannel` 一格（抄进行的级观测事件），抄错的表现是日志里写着「宿主工具」
     * 而这一家实际走的是厂商自己的提问工具。
     */
    interaction: { askUser: 'yes', askUserChannel: 'vendor-tool', askUserReason: null, askUserProofDriver: 'real-path', askUserProofDriverReason: null, notes: [] },
    /**
     * 耗时量级同真值（真机冒烟的等待预算按这一档派生）。编排层不读它，
     * 但「假 provider 与真注册表逐格一致」是这份夹具的前提。
     */
    timing: { runScale: 'minutes', notes: [] },
    messageCapability: FAKE_MESSAGE_CAPABILITY,
    turnInjection: fakeTurnInjection(FAKE_RESUME_CELLS.cc),
    // 推理证据需求同真值：只有 codex 的思考全文与工具结果正文只在 messages.jsonl 里，
    // 编排层据它决定「执行过程记录」证据要不要多拼一份消息账本
    needsMessagesForReasoningEvidence: false,
  },
  codex: {
    protocolTypes: ['openai'],
    capability: { cancelMidTurn: true, usage: true },
    reasoningEfforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
    webSearch: true,
    injection: {
      mcp: { state: 'yes', reason: null },
      skills: { state: 'yes', reason: null },
      notes: [],
    },
    // 交互面同真值：与 cc 同一档（厂商那条通道在，我们没开工具开关、收到请求也不回帧）
    interaction: { askUser: 'off-by-adapter', askUserChannel: null, askUserReason: 'not-observed', askUserProofDriver: 'synthetic-fixture', askUserProofDriverReason: '夹具扮演厂商那一端（测试夹具，只为形状）', notes: [] },
    timing: { runScale: 'minutes', notes: [] },
    messageCapability: FAKE_MESSAGE_CAPABILITY,
    turnInjection: fakeTurnInjection(FAKE_RESUME_CELLS.codex),
    needsMessagesForReasoningEvidence: true,
  },
  dsh: {
    protocolTypes: ['openai', 'anthropic'],
    // dsh 的 SDK 没有 wire-level cancel ⇒ 这一格是 false（与真值一致）
    capability: { cancelMidTurn: false, usage: true },
    reasoningEfforts: ['off', 'low', 'high', 'max'],
    webSearch: true,
    injection: {
      mcp: { state: 'yes', reason: null },
      skills: { state: 'yes', reason: null },
      notes: [],
    },
    // 交互面同真值：厂商侧有进程内提问服务，但不投送到 SDK 约定的那条通道
    interaction: { askUser: 'not-projected-by-vendor', askUserChannel: null, askUserReason: 'not-exposed', askUserProofDriver: 'synthetic-fixture', askUserProofDriverReason: '夹具扮演厂商那一端（测试夹具，只为形状）', notes: [] },
    timing: { runScale: 'minutes', notes: [] },
    messageCapability: FAKE_MESSAGE_CAPABILITY,
    turnInjection: fakeTurnInjection(FAKE_RESUME_CELLS.dsh),
    needsMessagesForReasoningEvidence: false,
  },
  oc: {
    // 两条 wire 都能收（host 配置的 models.providers.aieval.api 由协议决定）
    protocolTypes: ['openai', 'anthropic'],
    capability: { cancelMidTurn: true, usage: true },
    reasoningEfforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    webSearch: true,
    injection: { mcp: { state: 'yes', reason: null }, skills: { state: 'yes', reason: null }, notes: [] },
    interaction: { askUser: 'yes', askUserChannel: 'vendor-tool', askUserReason: null, askUserProofDriver: 'real-path', askUserProofDriverReason: null, notes: [] },
    timing: { runScale: 'minutes', notes: [] },
    messageCapability: FAKE_MESSAGE_CAPABILITY,
    turnInjection: fakeTurnInjection(FAKE_RESUME_CELLS.oc),
    needsMessagesForReasoningEvidence: true,
  },
  pi: {
    // 两条 wire 都能收（in-process SDK 自注册 provider，协议决定 wire）
    protocolTypes: ['openai', 'anthropic'],
    capability: { cancelMidTurn: true, usage: true },
    reasoningEfforts: ['off', 'minimal', 'low', 'medium', 'high'],
    webSearch: false,
    injection: {
      mcp: { state: 'yes', reason: null },
      skills: { state: 'yes', reason: null },
      notes: [],
    },
    /**
     * 交互面同真值：**宿主工具**那一档——厂商结构上没有提问工具，这一件由我们注册进会话装配面，
     * 陈述句的证明走真路径（真包 + 可编排的假网关）。
     * 这一格是本夹具唯一要「读」的能力格：编排层把它抄进行的级观测事件（提问工具来源），
     * 抄错的表现是日志里写着「厂商工具」而实际是我们注册的。
     */
    interaction: { askUser: 'yes', askUserChannel: 'host-tool', askUserReason: null, askUserProofDriver: 'real-path', askUserProofDriverReason: null, notes: [] },
    // 秒级：in-process SDK，没有子进程冷启动（另三家都要 spawn 一个 CLI）
    timing: { runScale: 'seconds', notes: [] },
    messageCapability: FAKE_MESSAGE_CAPABILITY,
    turnInjection: fakeTurnInjection(FAKE_RESUME_CELLS.pi),
    needsMessagesForReasoningEvidence: false,
  },
} satisfies Record<AgentKind, AgentProviderMetadata>;

function makeFakeProvider(kind: AgentKind): AgentProvider {
  const metadata: AgentProviderMetadata = FAKE_PROVIDER_METADATA[kind];
  return {
    kind,
    displayName: `假 ${kind}`,
    metadata,
    async run(input: AgentRunInput): Promise<AgentRunResult> {
      const script = fakeAgents.scripts.get(kind) ?? {};
      const mode = script.mode ?? 'ok';
      // 抄下「我属于哪一代」（见 resetFakeAgents 的注释）：这一次运行如果在用例结束之后才落定，
      // 它的收尾就属于上一代，不许再碰计数与记录
      const generation = fakeAgents.generation;
      const call: FakeAgentCall = {
        kind,
        cwd: input.cwd,
        configHome: input.configHome,
        permission: input.permission,
        extraReadPaths: input.extraReadPaths,
        outputSchema: input.outputSchema,
        mcpServers: input.mcpServers,
        skills: input.skills,
        baseUrl: input.route.baseUrl,
        modelId: input.route.modelId,
        contextWindow: input.route.contextWindow,
        maxOutputTokens: input.route.maxOutputTokens,
        effort: input.effort,
        webSearch: input.webSearch,
        prompt: input.prompt,
        askUserAttached: input.onAskUser !== undefined,
        askUserAttempts: 0,
        askUserCalls: 0,
        askUserReplies: [],
        injectAttached: input.inject !== undefined,
        injectAvailable: input.inject?.available ?? false,
        injectDelivered: [],
        resumeSessionId: input.resume?.sessionId,
        ...(input.requestHeaders === undefined ? {} : { requestHeaders: input.requestHeaders }),
        ...(input.modelRetries === undefined ? {} : { modelRetries: input.modelRetries }),
        startedAt: Date.now(),
        finishedAt: null,
        exitReason: null,
        aborted: false,
      };
      fakeAgents.calls.push(call);
      fakeAgents.concurrent += 1;
      fakeAgents.maxConcurrent = Math.max(fakeAgents.maxConcurrent, fakeAgents.concurrent);
      /** 这一代还成立吗：不成立就整条出口作废（跨用例的迟到收尾不该改任何共享状态） */
      const currentGeneration = (): boolean => fakeAgents.generation === generation;
      const finish = (exitReason: AgentExitReason, ok: boolean, error?: AgentRunResult['error']): AgentRunResult => {
        call.finishedAt = Date.now();
        call.exitReason = exitReason;
        if (currentGeneration()) fakeAgents.concurrent -= 1;
        const durationMs = script.durationMs ?? (call.finishedAt ?? Date.now()) - call.startedAt;
        // 计量**必须原样透传脚本里的 null**（「没采到」与「0」在横向对比里含义相反）。
        // 这里刻意不写 `script.tokens ?? 默认值`：`??` 会把 `null` **一并**兜掉（它只在左侧为
        // `null` / `undefined` 时取右侧，`null ?? 9 === 9` 是规范语义、不是运行时缺陷），
        // 而这一项只应兜 `undefined`（脚本没写这一项）——`null` 是「没采到」，必须原样透传。
        // 显式判 `undefined` 才与这里的意图等价（`??` 会把算子的语义误读成环境退化）。
        const tokens = script.tokens === undefined ? { input: 10, cached: 0, output: 20 } : script.tokens;
        // 子智能体那一份：**同一格口径**——脚本没写这一项就是「没采到」（`null`），
        // 写了就原样透传。这里同样**必须显式判 `undefined`**（理由与上面 tokens 逐字相同）：
        // `script.subagentTokens ?? null` 会把显式的 `null`（= 明确没采到，且要覆盖掉旧分量）一并兜住，
        // 两者在消费侧是「保持」与「清空」的区别。
        const subagentTokens = script.subagentTokens === undefined ? null : script.subagentTokens;
        // 轮次那一格的分量同一格口径：脚本没写 = 「没采到」（`null`），写了就原样透传，
        // 显式 `null` 因此不会被 `??` 一并兜掉（那是「保持」与「清空」的区别）
        const subagentTurns = script.subagentTurns === undefined ? null : script.subagentTurns;
        /**
         * `applied`（必填格）：**适配器上报的每-run 通道事实**，而假 provider 不走骨架 ⇒ 这里照真适配器
         * 的候选为现算：原生 schema 通道只有 cc / codex 有（claude 的 `outputFormat`、codex 的
         * `outputSchema`），dsh 与 pi 都没有 ⇒ 那一格恒 `false`。
         *
         * 为什么不写死 `false`：cc / codex 走真 `run` 时**真的**走原生通道，写死会让夹具的绿色建立在
         * 「与真行为相反」的假值上——正是本文件顶部那条「与真实注册表逐格一致」要防的事。
         * 有通道的那几家**逐家列名**（不写 `kind !== 'dsh'` 这类「除了某家都对」）：那种写法会给新家
         * 默认一条它可能没有的原生通道，而这一格要回答的正是「它到底有没有」。
         * `script.structuredOutput` 可以显式覆盖（要造「网关把 schema 丢了」这一类形态时用）。
         */
        const schemaWanted = input.outputSchema !== undefined && input.outputSchema !== null;
        const applied = {
          structuredOutput: script.structuredOutput ?? (schemaWanted && (kind === 'cc' || kind === 'codex')),
        };
        return {
          ok,
          exitReason,
          tokens,
          subagentTokens,
          subagentTurns,
          turns: script.turns === undefined ? 1 : script.turns,
          durationMs,
          // 最终答复：脚本没写这一项就是「没采到」（null），写了就原样透传（含显式的 `null` 与空串）。
          // 这里**必须显式判 `undefined`**，不能写 `script.finalText ?? null`：`??` 会把显式的 `null`
          // 一并兜掉，而 `null` 是「没采到」这个有意义的取值——判据上它与 `''`（空答复）相反。
          // 与上面 tokens/turns 的写法同一格口径（那是算子的规范语义，不是环境退化）。
          finalText: script.finalText === undefined ? null : script.finalText,
          applied,
          // 会话 id：脚本没写就是「没采到」（`null`）——夹具不替适配器编一条会话出来
          sessionId: script.sessionId ?? null,
          ...(error === undefined ? {} : { error }),
        };
      };
      const writeFiles = (): void => {
        for (const file of script.files ?? []) writeFileSync(join(input.cwd, file.path), file.content, 'utf8');
      };
      /**
       * 投递消息与子任务行。
       *
       * 两条刻意如此：① 与事件同一条**代际守卫**——上一代的运行往本代用例的消息流里灌内容，
       * 会把别人的断言搅红；② 信封里与断言无关的格（`messageId` / `mergeKey` / `assembly` …）
       * 由夹具补成**合法形状**，用例只写自己关心的那几格——否则每条用例都要手抄一遍信封，
       * 而抄错的那一格恰好是「契约校验失败」这种离断言很远的红。
       */
      const emitMessages = (current: NonNullable<typeof script>): void => {
        if (!currentGeneration()) return;
        if (!current.messages && !current.subagents) return;
        const emit = (): void => {
          for (const [index, item] of (current.messages ?? []).entries()) {
            const roundTrip = item.roundTrip ?? 1;
            // `chunk` 缺省快照；delta 那条 `assembly` 补成 `'open'`（真实形状：块没结束就没有快照）
            const chunk = item.chunk ?? 'snapshot';
            input.onMessage?.({
              messageId: `${generation}:${index + 1}`,
              vendorId: null,
              role: 'assistant',
              source: 'wire',
              origin: 'case-prompt',
              roundTrip,
              turn: null,
              step: null,
              parentCallId: null,
              subagentId: item.subagentId ?? null,
              chunk,
              assembly: chunk === 'delta' ? 'open' : 'snapshot',
              mergeKey: `${item.subagentId ?? 'main'}|${roundTrip}|assistant|-`,
              blocks: [{ type: 'text', text: item.text }],
              raw: null,
            });
          }
          for (const item of current.subagents ?? []) {
            input.onSubagent?.({
              subagentId: item.subagentId,
              name: item.name ?? null,
              kind: null,
              source: 'wire',
              status: item.status ?? 'running',
              statusMissing: null,
              outcome: null,
              parentCallId: null,
              parentSubagentId: null,
              usage: null,
            });
          }
        };
        emit();
      };
      input.signal.addEventListener('abort', () => { call.aborted = true; }, { once: true });

      if (mode === 'hang') {
        // 非合作适配器：无视 signal、永不返回。孤儿 promise 无法回收（JS 没有取消异步的机制），
        // 这正是适配器要自带 interrupt → dispose 有界清理的原因。
        // ⚠️ **没有兜底超时**能收这个候选了（用户口径「执行不限时间」）：用它造的用例
        // 必须自己把候选终止掉（abortCandidate / abortRun），否则会一直挂在 running 上。
        await new Promise<never>(() => {});
      }
      if (mode === 'throw') {
        // 契约违例：run() 直接抛，而不是返回 ok:false。并发计数要还原，否则会污染后续用例的峰值断言
        call.finishedAt = Date.now();
        // ⚠️ 这一处的代际守卫今天**恒真**（前面唯一的 await 在 mode==='hang' 那一支，两者互斥 ⇒
        // 走到这里还没让出过事件循环）。留着是为了「将来有人在前半段插入 await」时仍然成立，
        // 但**不能**拿它当守卫覆盖的证据：可达落点只有两处，逐处说明见 orchestrator.test.ts
        // 那个 describe 的头注
        if (currentGeneration()) fakeAgents.concurrent -= 1;
        throw new Error('假适配器：run() 直接抛了异常（契约违例）');
      }
      if (mode === 'late') {
        // 编排层**已经按超时收尾之后**才吐事件的那一档：无视 signal、睡够硬停的时长，
        // 然后投递一条日志并成功返回。真实形状就是「适配器收尾很慢」——dispose 之后才把最后几条日志
        // 交出来，而那时这个候选早已落了终态。闸门失效时它会静默追加进 events.jsonl（日志抽屉被拖长）。
        await new Promise((resolve) => setTimeout(resolve, script.lateMs ?? 4_000));
        if (currentGeneration()) {
          input.onEvent({
            seq: 0,
            at: new Date().toISOString(),
            type: 'log',
            stream: 'stdout',
            text: script.lateText ?? '迟到的日志：编排层已经收尾了',
          });
          // 消息与子任务行走**同一条迟到路径**（终态之后才投）：闸门必须是同一个 `settled`，
          // 否则「日志被拦住了、对话却还在长」——那是最难解释的一种半截行为。
          emitMessages(script);
        }
        return finish('completed', true);
      }
      if (mode === 'error') {
        // omitError 用来复现契约违例（ok:false 却不带 error）：编排层必须仍给出可读归因。
        // errorCode 让**各个**归因分支都能被真的走一遍（缺省仍是 AGENT_FAILED）。
        return finish(
          'error',
          false,
          script.omitError === true
            ? undefined
            : { code: script.errorCode ?? 'AGENT_FAILED', message: script.errorMessage ?? '假适配器：进程非零退出' },
        );
      }
      if (script.selfTimeout === true) {
        // **上游自己报**的超时（骨架的看门狗之外的另一条来路）：直接按 timed-out 收场。
        // 这一档让 `classifyStop` 的 timed-out 支在「不是看门狗掐的」那条路上也有守卫——
        // 候选状态 `timed-out` 的两个生产者在这一支上合流，编排层对两者一视同仁。
        return finish('timed-out', false, { code: 'AGENT_TIMED_OUT', message: '假适配器：自报超时' });
      }
      if (mode === 'gate') {
        const outcome = await new Promise<'released' | 'canceled'>((resolve) => {
          // 登记 gate 是**跨调用**可见的共享状态（`releaseAllAgents` 会遍历它），故与计数同一道代际守卫：
          // 上一代的挂起运行不许再把自己的放行函数插进来（同代的登记照旧，gate 的语义一个字没变）。
          // ⚠️ 与上面 `mode==='throw'` 那处同理：executor 是**同步**执行的 ⇒ 这一处今天恒真，
          // 不是「可达的守卫落点」（用例里 `gates.size === 0` 成立是因为 reset 清空过它）
          if (currentGeneration()) fakeAgents.gates.set(input.cwd, () => resolve('released'));
          input.signal.addEventListener('abort', () => resolve('canceled'), { once: true });
        });
        if (outcome === 'canceled') return finish('canceled', false, { code: 'AGENT_CANCELED', message: '假适配器：被终止' });
      }
      writeFiles();
      // 成功路径的脚本事件在 `finish()` **之前**逐条投出：与真适配器一致（日志先于运行结论），
      // 也保证用例在 `run()` resolve 时已经收到全部日志（不需要等下一个宏任务）。
      // 这一投递同样受代际守卫约束：上一代的运行往**本代用例**的事件流里灌日志，会把别人的断言搅红。
      if (currentGeneration()) {
        for (const item of script.events ?? []) {
          input.onEvent({ seq: 0, at: new Date().toISOString(), type: 'log', stream: item.stream, text: item.text });
        }
        // rawEvents 原样投递（连 seq / at 都不动）：用例据此断言非 log 类型被逐字段透传、没有被加上前缀
        for (const event of script.rawEvents ?? []) input.onEvent(event);
        emitMessages(script);
        /**
         * 代模型问一次（见 `askUser` 那一格）。放在事件与消息之后：真实顺序里模型先产出调用
         * 那一半、再阻塞在提问上，故这一幕落地时账本里已经有它那一轮的消息了。
         * `attempts` 与 `calls` 分开记：「问了几次」是脚本的事，「有没有人接」是闸门的事。
         */
        const ask = script.askUser;
        if (ask !== undefined) {
          call.askUserAttempts += 1;
          const callback = input.onAskUser;
          if (callback !== undefined) {
            call.askUserCalls += 1;
            call.askUserReplies.push(await callback(ask.request));
          }
        }
        /**
         * 取件并交付（见 `injectDrain` 那一格）：与真适配器同形——先把这一档的条目取走，
         * 再逐条确认「厂商收下了」。撤回句柄给一个恒 `unsupported` 的桩：
         * 夹具扮演的适配器没有厂商队列可撤，这与「这一家撤不了」在端口那四值上是同一档。
         */
        const boundary = script.injectDrain;
        if (boundary !== undefined && input.inject !== undefined) {
          const drained = input.inject.drain(boundary);
          if (drained.length > 0) {
            call.injectDelivered.push(...drained.map((message) => message.id));
            input.inject.markDelivered(drained.map((message) => message.id), async () => 'unsupported');
          }
        }
      }
      return finish('completed', true);
    },
  };
}

/**
 * 供测试里的 `vi.mock('@aieval/agents', …)` 用作替代模块：**只换注册表**（`getProvider` /
 * `listAgentProviders`），模块的其余导出**原样取自真模块**。
 *
 * 为什么必须带上真模块的其余导出：`@aieval/agents` 的公共面在协议集合化时
 * 多了 `acceptsProtocol` / `protocolMismatchMessage`，而 `vi.mock` 是**整模块替换**——
 * 工厂没给的导出在消费点上是 `undefined`，症状不是「mock 失效」，而是
 * `[vitest] No "acceptsProtocol" export is defined on the "@aieval/agents" mock`：编排层的协议复检
 * 当场抛 `INTERNAL`，整个候选落 `failed`（实测：evaluator 16 个文件、83 条用例一起红，而报错点离真因很远）。
 *
 * 为什么用 `vi.importActual` 而不是在夹具里再写一遍那个判据与文案：`acceptsProtocol` 是**四个消费点
 * 唯一的判据**（A3），`protocolMismatchMessage` 是**唯一文案**；夹具里复制一份就是第五、第六份真源，
 * 而它漂移的表现恰好是「测试全绿、生产报错」。真模块这里**只被拉到仓库内的注册表与三个适配器模块**，
 * 厂商 SDK 全是 `createSdkLoader(async () => import(...))` 懒加载 ⇒ 不会因此加载任何厂商包。
 *
 * 返回 Promise 是刻意的：`vi.importActual` 是异步的，而**每个**调用点都写在
 * `vi.mock(…, async () => …)` 的工厂里（async 箭头会把嵌套 promise 摊平）⇒ 调用点一个都不用改。
 */
export async function fakeAgentsModule() {
  const actual = await vi.importActual<typeof import('@aieval/agents')>('@aieval/agents');
  return {
    // 真模块的一切（`acceptsProtocol` / `protocolMismatchMessage` 这两格**必须**同源，
    // 将来新增的导出也自动跟上）——只把注册表换成假的
    ...actual,
    getProvider: (kind: AgentKind) => makeFakeProvider(kind),
    listAgentProviders: () => AGENT_KINDS.map((kind) => makeFakeProvider(kind)),
  };
}

/** 假评分器的状态 */
export const fakeJudge = {
  calls: [] as JudgeInput[],
  /**
   * ok=返回固定判定；fail=抛 JUDGE_PARSE_FAILED（带 raw）；conflict=抛未配置评分模型；
   * gate=挂起等放行（**无视 signal**：比真实的滴流响应还恶劣）；abort=挂起但**如实响应 signal**
   * （模拟真实 `fetch`：abort 会让它立刻以「已中止」拒绝）。
   */
  mode: 'ok' as 'ok' | 'fail' | 'conflict' | 'gate' | 'abort',
  /**
   * 假评分器返回的读数：`true` = 评分表里每一项都达成（满分），`false` = 一项都没达成（0 分）。
   * 为什么是布尔而不是旧体系的分数：判据已经换成**逐项二元判定**，中间分不存在——
   * 留一个数字旋钮会让用例继续按「5 维各 4 分 ⇒ 80」那套算术写断言，而那个尺度早就不存在了。
   */
  achieved: true,
  gates: [] as (() => void)[],
  /**
   * 每次 `judgeCandidate` 调用若为 `true`：**这一次调用**先抛一次 `JUDGE_PARSE_FAILED`
   * 并报一轮「修复进度」，再成功返回分数。
   *
   * 为什么需要它（而不是再加一个 mode）：真实评分器内部有一套**结构检查 + 回问模型**的修复循环，
   * 而「第一轮答错、第二轮答对」正是那条循环的主路径。用 `mode: 'fail'` 只能造出「每次都失败」，
   * 于是「修复循环在最外层看来就是一次成功的评分」这条不变量在编排层完全没有观测点。
   *
   * **为什么是 boolean 而不是「前 N 次调用」**：修复循环、候选级自动重试、手动重试三层都会调
   * `judgeCandidate`，一个**跨调用**的计数器会让「第 2 次调用」的含义随上下文漂移——实测踩过：
   * 候选级自动重试的第二个 attempt 因为「已经失败过一次」而连第一次评分都直接失败，
   * 用例再也造不出「重试之后成功」这条主路径。语义收窄成「这一次调用先失败一次、再成功」之后，
   * 三个层次的候选为都可预期。
   */
  failOnceThenSucceed: false,
  /** 前 `N` 次 `judgeCandidate` 调用抛结构失败，之后成功（计数由 `onAttemptStart` 在每次尝试开始时复位） */
  failFirstNCalls: 0,
  /**
   * 当前**尝试**内已经发生的 `judgeCandidate` 调用次数。
   *
   * 复位点是生产代码里的那个接缝：编排层每次进入评分阶段都会调 `input.onAttemptStart?.()`
   * （真实评分器把它当 no-op）。为什么需要这个边界：`failFirstNCalls = 1` 要表达的是
   * 「这一次跑起来时评分第一次失败、第二次成功」——把计数做成跨 attempt 累加的话，
   * 候选级自动重试的第二个 attempt 会看到「已经失败过一次」，于是它连第一次评分都直接失败，
   * 用例再也造不出「重试之后成功」这条主路径（实测踩过）。
   * 同一 attempt 内的多次调用不触发复位 ⇒ 计数继续累加（那正是「这一次尝试里第一次失败」的语义）。
   */
  callCount: 0,
};

/** 每个用例开头调它 */
export function resetFakeJudge(): void {
  fakeJudge.calls.length = 0;
  fakeJudge.mode = 'ok';
  fakeJudge.achieved = true;
  fakeJudge.gates.length = 0;
  fakeJudge.failOnceThenSucceed = false;
  fakeJudge.failFirstNCalls = 0;
  fakeJudge.callCount = 0;
}

/** 放行当前所有评分 gate */
export function releaseJudge(): void {
  for (const release of fakeJudge.gates.splice(0)) release();
}

/** 假评分智能体的状态（与 fakeJudge 同形，但记的是 `judgeCandidateByAgent` 的入参） */
export const fakeJudgeAgent = {
  calls: [] as AgentJudgeInput[],
  /** ok=返回固定判定；fail=抛 JudgeAgentError（记完入参再抛，用例仍能看到证据传没传） */
  mode: 'ok' as 'ok' | 'fail',
  achieved: true,
};

/** 每个用例开头调它 */
export function resetFakeJudgeAgent(): void {
  fakeJudgeAgent.calls.length = 0;
  fakeJudgeAgent.mode = 'ok';
  fakeJudgeAgent.achieved = true;
}

/**
 * 供测试里的 `vi.mock('./judge-agent', …)` 用作替代模块：只换 `judgeCandidateByAgent`，
 * `JudgeAgentError` 必须是真的（编排层靠 `instanceof` 分路，换成假类会静默走错归因）。
 * 失败档刻意抛**假类的裸 Error** 而不是真 `JudgeAgentError`：编排层把它折成 INTERNAL 的
 * 行为由别处测，本夹具只服务「证据有没有传进智能体通路」这一件事。
 */
export function fakeJudgeAgentModule(): { judgeCandidateByAgent: (input: AgentJudgeInput) => Promise<ScoreResult> } {
  return {
    judgeCandidateByAgent: async (input) => {
      fakeJudgeAgent.calls.push(input);
      if (fakeJudgeAgent.mode === 'fail') {
        throw new Error('假评分智能体：脚本要求失败（证据入参已记入 fakeJudgeAgent.calls）');
      }
      return makeScoreFixture(fakeJudgeAgent.achieved, input.judgeProviderId, input.route.modelId, input.kind);
    },
  };
}

/** 供 `vi.mock('./judge', …)` 用作替代模块 */
export function fakeJudgeModule(): { judgeCandidate: (input: JudgeInput) => Promise<ScoreResult> } {
  return {
    judgeCandidate: async (input) => {
      fakeJudge.calls.push(input);
      // 编排层在每次尝试开始时通过这个接缝复位计数（见 `callCount` 的注释）
      input.onAttemptStart?.();
      fakeJudge.callCount += 1;
      // 两种失败脚本（可以叠加）：
      //   · `failOnceThenSucceed` —— **这一次调用**先失败一次再成功（模拟评分器内部的修复循环）；
      //   · `failFirstNCalls`     —— 跨调用的真计数（模拟「整个 attempt 都失败」，用于候选级重试）
      if (fakeJudge.failOnceThenSucceed) {
        // 「这一次调用先失败一次」：报一轮修复进度（真实评分器的 onProgress 就是这个形状），
        // 再把这一次调用标记成已失败——**下一次调用**（真实实现里是修复后的第二轮）返回分数
        input.onProgress?.({ round: 1, message: '缺少对 D1（补透传用例）的判定：评分表里的每一项都必须恰好给出一条判定' });
      }
      const scriptedFailure = fakeJudge.failOnceThenSucceed || fakeJudge.callCount <= fakeJudge.failFirstNCalls;
      if (fakeJudge.mode === 'fail' || scriptedFailure) {
        throw new ServiceError('JUDGE_PARSE_FAILED', '评分解析失败：缺少对 D1（补透传用例）的判定', {
          context: { raw: '{"judgments":[]}' },
        });
      }
      if (fakeJudge.mode === 'conflict') {
        throw new ServiceError('CONFLICT', '未配置评分模型：请先到「设置 → 评分配置」里选择默认评分模型');
      }
      if (fakeJudge.mode === 'gate') {
        await new Promise<void>((resolve) => { fakeJudge.gates.push(resolve); });
      }
      if (fakeJudge.mode === 'abort') {
        // 如实响应 signal 的那一档（守卫要用它）：真实 `fetch` 在 signal 被 abort 时
        // **立刻**以 AbortError 拒绝，而 `gate` 那一档连 signal 都不看——两者测的是两件不同的事：
        // 「我们有没有把 signal 递下去并正确归因」（这一档）与「就算对方无视 signal，我们也有上界」（gate）。
        await new Promise<void>((_resolve, reject) => {
          const signal = input.signal;
          if (signal === undefined) {
            reject(new ServiceError('INTERNAL', '假评分器：这一路没有拿到 signal（调用方必须把它递下来）'));
            return;
          }
          const abort = (): void => reject(new ServiceError('INTERNAL', '调用文本 API 已中止（假评分器：如实响应了 signal）'));
          if (signal.aborted) { abort(); return; }
          signal.addEventListener('abort', abort, { once: true });
        });
      }
      return makeScoreFixture(fakeJudge.achieved, input.judgeProviderId, input.route.modelId);
    },
  };
}
