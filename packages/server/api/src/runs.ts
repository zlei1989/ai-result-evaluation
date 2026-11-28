/**
 * 评测服务：创建（含候选池投影）、列表/详情读取、启动与终止。
 * 四条口径：
 *   1. 创建只**落库**，不自动开跑——「开始」是评测详情页的显式动作；
 *   2. 供应商名与 baseUrl 在创建时**快照**进行里：供应商改名或删除后，
 *      历史评测仍能说清这个候选当时用的是什么；
 *   3. 候选池的协议判据来自 agents 注册表元数据——本文件里**没有**
 *      「哪家智能体配哪种协议」的映射表，那张表只有注册表一份；
 *   4. 开了「使用智能体评分」就在**创建时**把评分配置问题拦下来：
 *      配置不对的表现原本是「候选跑完几分钟后才在评分阶段炸」，两处判定共用
 *      evaluator 的 `resolveJudgeRoute` / `requireJudgeAgent`（评分阶段还会再校验一次，配置可能被改过）。
 */
import { randomUUID } from 'node:crypto';
import {
  AGENT_KINDS,
  EFFORT_OFF,
  ServiceError,
  hasLiveCandidates,
  intersectEfforts,
  isRunnableCandidate,
  isSameCandidateTarget,
  type AgentKind,
  type EvalCandidate,
  type EvalRun,
  type MessageCapability,
  type Provider,
  type ProtocolType,
  type Rubric,
  type RunCreate,
  type RunUpdate,
  type TurnInjectionCapability,
} from '@aieval/contracts';
import { createLogger, candidateWorkspaceDir } from '@aieval/core';
import { acceptsProtocol, getProvider, protocolMismatchMessage } from '@aieval/agents';
import {
  abortCandidate as abortCandidateInOrchestrator,
  abortRun as abortRunInOrchestrator,
  assertRunMutable,
  deleteRun as deleteRunInOrchestrator,
  getRun as getRunSnapshot,
  listRuns as listRunsFromDisk,
  requireJudgeAgent,
  rescoreCandidate as rescoreCandidateInOrchestrator,
  resolveJudgeRoute,
  retryCandidate as retryCandidateInOrchestrator,
  saveRun,
  startRun as startRunInOrchestrator,
} from '@aieval/evaluator';
import { getCase } from './cases';
import { listProviders } from './providers';
import { getSettings } from './settings';

const log = createLogger('runs');

/** 候选池里的一个模型：字段与下拉选项一一对应 */
export interface AgentModelOption {
  providerId: string;
  providerName: string;
  /** 供应商侧的模型 id（选它就是选「这个供应商的这个模型」） */
  modelId: string;
  /** 自动拉取 vs 手工维护：界面用 Tag 区分来源 */
  source: 'fetched' | 'manual';
  /** 上下文窗口（token）；缺省 = 未知（界面显示「未知」，绝不兜底一个数字） */
  contextWindow?: number;
  /**
   * 该组合**可选**的思考强度档位（规则在 contracts 的 `intersectEfforts` 里）：
   * 上游声明过 ⇒ 交集，再**并上关闭档** `EFFORT_OFF`（关闭不受交集裁剪）；上游**没声明** ⇒
   * 该家**完整档位域**。缺省 = 一个档位都没有（界面只给「未指定」）——只有该家档位域为空时才会。
   * 为什么在投影时求交（而不是把上游档位原样给界面）：dsh 侧对不支持的档位是**硬报错**，
   * 原样列等于让人选完到运行时才炸；而「就近取整」是静默改语义。
   */
  efforts?: string[];
  /** 上游推荐档，**且落在交集里**时才有值（推荐了一个这家智能体收不了的档 ⇒ 不显示推荐） */
  recommendedEffort?: string;
}

/**
 * 一种智能体的创建期元数据 + 候选池。
 * 这是新增的传输形状（只钉了单 kind 的 `listModelOptions`）：界面除了候选池，
 * 还需要 `usage` / `cancelMidTurn` 才能把「不支持计量」与「关闭运行时」这两处文案做对
 * 而它们的唯一来源同样是注册表元数据。
 */
export interface AgentOptionGroup {
  agentKind: AgentKind;
  /** 该智能体接受的协议**集合**（注册表元数据；DSH 两条 wire ⇒ 两个元素），界面据此判断默认评分智能体是否兼容 */
  protocolTypes: readonly ProtocolType[];
  /** false ⇒ 该适配器采不到 token，界面显示「不支持计量」而不是「未采集」/0 */
  usage: boolean;
  /** false ⇒ 「终止」按钮文案退化为「关闭运行时」 */
  cancelMidTurn: boolean;
  /** 该智能体能收的思考强度档位（注册表元数据）；界面用它解释「为什么只有这几档」 */
  efforts: readonly string[];
  /**
   * 这一家**有没有内置 Web Search 工具**（注册表元数据的 `webSearch`）。
   * 界面用它把候选的 Web Search 开关置灰；`false` 的家由创建 / 编辑校验再拒一次。
   */
  webSearch: boolean;
  /**
   * **消息能力声明**。
   *
   * 五格（思考文本 / 工具入参 / 工具结果 / 子任务 / 流式增量）各自带 `source` 与 `reason`，
   * 是界面那四句「这家结构上不支持 / 厂商没投送 / 我们还没接 / 没验证过」的**唯一**来源。
   *
   * 为什么必须在这里透出来：三家各自在 `providers/<kind>/index.ts` 里声明了它，而
   * `CapabilityNotes` 与 `AgentLogLayout` 的「这一类没被转发」提示条都吃它。
   * 出口少这一格时，整条链路会在 api 处静默断掉——界面拿不到声明就一律回落成 `unverified`，
   * 三家被说成同一句「没验证过」，而真相是「codex 的思考正文只在会话文件里」这种具体原因
   * （把「没投送」说成「没验证过」正是契约反复禁的那类误读）。
   */
  messageCapability: MessageCapability;
  /**
   * **注入面声明**（`turnInjection`）：人往运行中的一轮送话（两档边界各一格）、已经交给厂商的
   * 那一条能不能按条撤回（两档各一格），以及能不能接着一条已有会话再跑一段。
   *
   * 为什么必须在这里透出来：输入区的可用性、两颗操作按钮的禁用与 tooltip 文案全靠它，
   * 而它唯一的长处就是**如实**——「这家结构上没有」与「厂商有、我们还没接」是两句不同的话，
   * 下一步动作也不同（别指望了 vs 等接线）。出口少这一格时整条链路在 api 处静默断掉：
   * 界面一律读到「不知道」⇒ 连真机已证可用的那一家也一起置灰。
   *
   * **可选**：还没接这一面的家整组不交（缺席读作「不知道」，不读作「支持」）。投影按
   * 「有意义才出现」写，故缺席时这一格**不存在**，界面拿 `?? null` 处置。
   */
  turnInjection?: TurnInjectionCapability;
  options: AgentModelOption[];
}

/**
 * 评测列表：最新创建的排在最前。
 * 排序放在服务层而不是页面里——「最新在前」是列表语义的一部分，两个消费方各排一次必然漂移。
 * 用 `[...listRuns()]` 复制再排：原地 sort 会把「读接口不改写入参」这条隐性约定变成陷阱。
 */
export function listRunsView(): EvalRun[] {
  return [...listRunsFromDisk()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** 单轮评测快照；不存在时由编排层抛 NOT_FOUND（api 不重复造这个判定） */
export function getRunView(runId: string): EvalRun {
  return getRunSnapshot(runId);
}

/** 校验链解析出来的一行：候选本身 + 服务端快照（供应商名 / baseUrl）+ 编辑才有的原候选 id */
export interface ResolvedRunCandidate {
  /** 编辑时指认「原来那一行」；创建路径恒为 undefined */
  id?: string;
  agentKind: AgentKind;
  providerId: string;
  providerName: string;
  baseUrl: string;
  modelId: string;
  /**
   * 这个候选要求的思考强度（可选）：创建与编辑共用同一条校验链，故也由这里带出来。
   * 缺省 = 表单没选——「没说」与「说了 high」在快照里必须分得开，落盘时**不写这个键**。
   */
  effort?: string;
  /**
   * 这个候选要不要在模型请求里带 Web Search 工具。**由这里归一成布尔**：
   * 入参缺席（老客户端 / 老数据）读作 `false`——开关只有两态，没有「未指定」。
   * 落盘时总是显式写这个布尔值（新快照不再有「缺这一格」的形态）。
   */
  webSearch: boolean;
}

/**
 * 候选的校验链 + 供应商快照：**创建与编辑共用一份**。
 * 顺序逐字沿用创建时的口径（供应商存在 → 模型在该供应商清单里 → 协议兼容 → 强度在候选里）：
 * 顺序反了会把「供应商不存在」报成「模型不存在」，让用户往错误的方向排查。
 * 四个判定**都不在这里重写**：协议判据来自 agents 注册表元数据，强度候选来自
 * contracts 的 `intersectEfforts`（交集并上关闭档；上游未声明时给该家完整域）——本文件里既没有
 * 「哪家智能体配哪种协议」的映射表，也没有第二份档位算法（候选池与评分共用它，落在 contracts）。
 */
export function resolveRunCandidates(
  candidates: RunUpdate['candidates'],
  // 只要求校验链真正读到的字段：`listProviders()` 下候选的是脱敏后的 `ProviderView`（没有 `apiKey`），
  // 而落盘的 `Provider` 与测试夹具同样满足这个形状。写成 `readonly Provider[]` 会让真实调用方
  // （创建 / 编辑都传 `listProviders()`）传不进来——它缺的是明文密钥，而校验链一个字节都不需要它。
  providers: readonly Pick<Provider, 'id' | 'name' | 'protocolType' | 'baseUrl' | 'models'>[],
): ResolvedRunCandidate[] {
  return candidates.map((candidate) => {
    const provider = providers.find((item) => item.id === candidate.providerId);
    if (provider === undefined) {
      throw new ServiceError('NOT_FOUND', `供应商不存在或已被删除（${candidate.providerId}），请重新选择模型`);
    }
    const model = provider.models.find((item) => item.id === candidate.modelId);
    if (model === undefined) {
      throw new ServiceError(
        'NOT_FOUND',
        `供应商「${provider.name}」的模型清单里没有 ${candidate.modelId}，请重新选择，或到设置里为它补上这个模型`,
      );
    }
    const { displayName, metadata } = getProvider(candidate.agentKind);
    if (!acceptsProtocol(metadata, provider.protocolType)) {
      throw new ServiceError(
        'CONFLICT',
        protocolMismatchMessage({
          agentLabel: displayName,
          accepted: metadata.protocolTypes,
          subject: `供应商「${provider.name}」的模型`,
          actual: provider.protocolType,
        }),
      );
    }
    // Web Search 能力校验（第二道闸）：表单已经把不支持的家置灰，这里拦的是**绕过表单直接打接口**。
    // 开关只有两态：`webSearch === true` 才算「要开」；缺席 / false 都不需要校验。
    if (candidate.webSearch === true && !metadata.webSearch) {
      throw new ServiceError(
        'INVALID_QUERY',
        `${displayName} 没有内置 Web Search 工具：不能为它开启网络搜索。请关闭这一格，或改用支持 Web Search 的智能体（Claude Code / Codex / DeepSeek Harness / OpenClaw）`,
        {
          context: { agentKind: candidate.agentKind, webSearch: candidate.webSearch },
        },
      );
    }
    // 强度校验（第二道闸）：表单只列候选，这里拦的是**绕过表单直接打接口**。
    // **只有显式选过才校验**：未选 = 各适配器一个强度键都不下发（由厂商 / 模型默认决定），
    // 拿任何预设档来拦都是替用户做了他没做的决定；这一道只拦「说了某个档、该档不可用」。
    if (candidate.effort !== undefined) {
      const allowed = intersectEfforts(model, metadata.reasoningEfforts, metadata.reasoningEfforts) ?? [];
      if (!allowed.includes(candidate.effort)) {
        throw new ServiceError(
          'INVALID_QUERY',
          `${displayName} 不能按 ${candidate.effort} 跑 ${candidate.modelId}：该模型支持的档位是 ` +
            `${model.supportedEfforts?.join(' / ') ?? '（上游未声明）'}，${displayName} 能收的是 ` +
            `${metadata.reasoningEfforts.join(' / ')}，可选的是 ${allowed.join(' / ') || '（只有未指定）'}` +
            `（其中 ${EFFORT_OFF} = 显式关闭思考）`,
          {
            context: {
              effort: candidate.effort,
              modelSupported: model.supportedEfforts,
              agentSupported: metadata.reasoningEfforts,
            },
          },
        );
      }
    }
    return {
      ...(candidate.id === undefined ? {} : { id: candidate.id }),
      agentKind: candidate.agentKind,
      providerId: provider.id,
      providerName: provider.name,
      baseUrl: provider.baseUrl,
      modelId: candidate.modelId,
      ...(candidate.effort === undefined ? {} : { effort: candidate.effort }),
      // 开关只有两态：入参缺席读作 false，落盘总是显式布尔（新快照不再有「缺这一格」的形态）
      webSearch: candidate.webSearch === true,
    };
  });
}

/**
 * 候选的初值：创建与「编辑新增」**共用这一处**。
 *
 * 为什么必须共用：两条路径的那十几格初值必须永远一致——`effort` 落地时它就被迫在三处各改一遍；
 * 而漏掉一格（或写歪一格）的后果不是「少显示一个字段」：`EvalCandidateSchema` 的必填格缺失会让 `saveRun` 拒绝，
 * 或让 `listRuns()` **静默跳过整轮**（使用者看到的是「我的评测记录凭空少了几轮」）。
 * 两条路径唯一该有的差别由入参表达：`candidateId`（新候选 id）与 `workspaceBase`（这个候选的工作区根）——
 * 创建时是**创建那一刻**的 `settings.workspaceRoot`（与落库的 `run.workspaceBase` 是同一个值），
 * 编辑新增时是 `run.workspaceBase`（按当前设置算会让新候选的产物落在另一个根里，两边都不报错）。
 *
 * 注意「缺省」在这里有**两种写法**、各有理由：`effort` 缺省时**不写这个键**（可选展开，落盘物干净，
 * 且「没说」与「说了 high」要分得开），其余可空格则**显式写 null**（`baselineCommit` 写空串、
 * `attempts` 写 0 也是显式）——前者是「键在不在这件事」，后者是「值是什么」。
 * 移进来之前先读一遍各自的候选内注释。
 */
function buildCandidate(input: {
  candidateId: string;
  runId: string;
  workspaceBase: string;
  agentKind: AgentKind;
  providerId: string;
  providerName: string;
  baseUrl: string;
  modelId: string;
  effort?: string;
  /** 候选级 Web Search 开关；调用方已归一成布尔（入参缺席读作 false） */
  webSearch: boolean;
}): EvalCandidate {
  return {
    id: input.candidateId,
    agentKind: input.agentKind,
    providerId: input.providerId,
    providerName: input.providerName,
    baseUrl: input.baseUrl,
    modelId: input.modelId,
    // 强度进快照：它是**这个候选的配置**，必须跟着行一起被重跑、被展示、被比较。
    // 缺省时**不写这个键**（而不是写 undefined）：落盘物要干净，且「没说」与「说了 high」要分得开。
    ...(input.effort === undefined ? {} : { effort: input.effort }),
    // 开关总是显式写：新快照没有「缺这一格」，旧 run.json 由契约的 optional 读成关闭
    webSearch: input.webSearch,
    status: 'pending',
    branch: `test/${input.candidateId}`,
    // 工作区路径在创建时就能算出来：编排层建目录时用的是同一个 core 函数，不会漂移。
    // 落进去省掉「还没准备」这一种额外的空值状态（按需读产物时要按它定位）。
    workspacePath: candidateWorkspaceDir(input.workspaceBase, input.runId, input.candidateId),
    // 基线在准备阶段才解析成 40 位 hash，创建时还没有
    baselineCommit: '',
    tokens: null,
    turns: null,
    durationMs: null,
    diff: null,
    score: null,
    error: null,
    // 还没跑过 ⇒ 0 次尝试（契约里这一格的缺省值也是 0，显式写出来是为了让落盘物自解释）
    attempts: 0,
    sessionId: null,
    followUps: 0,
    followUpRounds: 0,
  };
}

/**
 * 创建一轮评测：校验 → 快照 → 落库 idle。
 * 校验顺序固定为「**用例 → 评分通路 → 供应商 → 模型 → 协议**」（原注释把
 * 「评分通路」写在「用例」前面，而代码里 `getCase` 是最先跑的那一步），因为它们是递进的：
 * 先确认用例还在（题面与仓库来源都要它——评分表随创建快照进这一轮，不再回头查用例；
 * 后面每一步都拿它的字段），再确认这一轮
 * **怎么评分**这件事本身成立（它只看用例与设置，与候选无关），然后逐行确认「谁来跑、跑哪个模型」
 * 可行，最后才用注册表元数据判协议兼容。
 * 顺序反了会把「供应商不存在」报成「模型不存在」，让用户往错误的方向排查。
 */
export function createRun(input: RunCreate): EvalRun {
  const testCase = getCase(input.caseId);
  const providers = listProviders();
  const settings = getSettings();
  const runId = randomUUID();
  const now = new Date().toISOString();

  if (input.useAgentJudge) {
    // 「不要让人选完到运行时才失败」：智能体评分需要设置页那一格，而评分模型只有全局默认这一个来源
    // （用例上不再有覆盖）。评分阶段还会再校验一次（配置可能被改过），两处都留——
    // 与协议过滤「创建时拦一次、编排层再拦一次」同一模式。
    const route = resolveJudgeRoute();
    requireJudgeAgent({ defaultJudgeAgent: settings.defaultJudgeAgent, route });
  }

  const candidates: EvalCandidate[] = resolveRunCandidates(input.candidates, providers).map((candidate) =>
    buildCandidate({
      candidateId: randomUUID(),
      runId,
      // 创建这一刻的根就是这一轮的 workspaceBase：落库的那一格取的是同一个 settings.workspaceRoot
      workspaceBase: settings.workspaceRoot,
      agentKind: candidate.agentKind,
      providerId: candidate.providerId,
      providerName: candidate.providerName,
      baseUrl: candidate.baseUrl,
      modelId: candidate.modelId,
      effort: candidate.effort,
      webSearch: candidate.webSearch,
    }),
  );

  const run: EvalRun = {
    id: runId,
    caseId: testCase.id,
    caseTitle: testCase.title,
    // 备注是这一轮自己的用户注解（不是用例快照）：缺省（老客户端 / 手工 POST 不带）落空串。
    // trim 在落盘边界做：列表标题列把它接在用例标题后面，首尾空白会变成肉眼可见的「 ·  」。
    note: (input.note ?? '').trim(),
    repoPath: testCase.repoPath,
    commitHash: testCase.commitHash,
    // 与 caseTitle / commitHash 同为一轮评测的冗余快照；旧配置里的用例没有这一列，故 ?? null 兜住 undefined
    repoBranch: testCase.repoBranch ?? null,
    // 与 caseTitle / repoPath 同一套冗余快照：这一轮用的是哪张评分表。
    // 评分阶段读的是它而不是 testCase.rubric——改了用例的评分表之后，历史记录与「重新评分」仍按当初那把尺子
    rubric: testCase.rubric,
    // 与 rubric 同一条快照链：这一轮是否把候选的执行过程记录纳入评分证据。
    // 评分阶段读的是它而不是用例现取的那一份——之后改用例的开关，不影响这一轮当初的口径（rescore 也沿用快照）
    includeSteps: testCase.includeSteps,
    status: 'idle',
    executionMode: input.executionMode,
    // 这一轮**怎么评分**的快照：不写这一格，`EvalRunSchema` 的 `.default(false)` 会在落盘时
    // 悄悄把它变成 false——界面显示着「使用智能体评分」，跑的却是模型评分，两端都不报错
    useAgentJudge: input.useAgentJudge,
    // 与 useAgentJudge 逐字同一条理由：不写这一格，`EvalRunSchema` 的 `.default(false)`
    // 会在落盘时把「界面打开了应答面」悄悄改成关，而那一轮的产物看起来与「从来没开过」一模一样
    askUser: input.askUser,
    // 与 askUser 逐字同一条理由：不写这一格，`.default(false)` 会在落盘时把「界面打开了输入区」
    // 悄悄改成关，而那一轮的产物看起来与「从来没开过」一模一样。关着时适配器一格都不挂，
    // 既有行为逐字不变。
    injectMessages: input.injectMessages,
    candidates,
    workspaceBase: settings.workspaceRoot,
    createdAt: now,
    startedAt: null,
    finishedAt: null,
  };

  saveRun(run);
  log.info('创建评测', { runId, caseId: testCase.id, executionMode: input.executionMode, candidates: candidates.length });
  return run;
}

/**
 * 启动：只跑未完成的候选（「开始」语义）。
 * 「没有可执行的候选」在 api 层就拦掉并抛 CONFLICT：编排层的 startRun 只承诺「已有运行中的候选则抛
 * CONFLICT」，全是 judged 时它会安静地什么都不做——而界面刚点过「开始」，静默无反应是最难排查的反馈。
 */
export function startRun(runId: string): EvalRun {
  const before = getRunSnapshot(runId);
  const runnable = before.candidates.filter((candidate) => isRunnableCandidate(candidate.status));
  if (runnable.length === 0) {
    throw new ServiceError('CONFLICT', '这一轮没有可执行的候选：全部候选都已评分，或正在运行中');
  }

  const run = startRunInOrchestrator(runId);
  log.info('启动评测', { runId, runnable: runnable.length });
  return run;
}

/** 终止整轮：在跑的候选 → canceled、串行未轮到的 → skipped（两者的划分由编排层负责） */
export function abortRun(runId: string): EvalRun {
  // 先做存在性检查：编排层的 abortRun 对未知 id 的候选为没有契约保证，而界面必须拿到 404
  getRunSnapshot(runId);

  const run = abortRunInOrchestrator(runId);
  log.info('终止评测', { runId });
  return run;
}

/** 终止单个候选：全开并发下某一行明显跑歪时不必等它超时 */
export function abortCandidate(runId: string, candidateId: string): EvalRun {
  const before = getRunSnapshot(runId);
  if (!before.candidates.some((candidate) => candidate.id === candidateId)) {
    throw new ServiceError('NOT_FOUND', `该评测里没有这个候选（${candidateId}）`);
  }

  const run = abortCandidateInOrchestrator(runId, candidateId);
  log.info('终止候选', { runId, candidateId });
  return run;
}

/**
 * 重新评分：只重跑评分步骤。
 * 判据（`canRescoreCandidate`）与拒绝原因是编排层的活——api 层只做存在性检查与转出，
 * 与 `abortCandidate` 同一条分工（界面不该给它按钮，真调到了要明确报出来，而不是静默成功）。
 */
export function rescoreCandidate(runId: string, candidateId: string): EvalRun {
  const before = getRunSnapshot(runId);
  if (!before.candidates.some((candidate) => candidate.id === candidateId)) {
    throw new ServiceError('NOT_FOUND', `该评测里没有这个候选（${candidateId}）`);
  }

  const run = rescoreCandidateInOrchestrator(runId, candidateId);
  log.info('重新评分', { runId, candidateId });
  return run;
}

/**
 * 单个候选**执行**（内部名 retry；界面文案按候选状态分叉：没跑过 = 「开始执行」、跑过 = 「重新执行」）：
 * 只把这个候选的 agent 与评分整段跑一遍，本轮其他行一律不动。
 * 可用判据 `canRunCandidate` 只要求「不在跑」（**包含没跑过的候选**——用户口径
 * 「只执行当前候选项，不要完成后重新执行下方已经执行过的候选项」）；
 * 「跑过没跑过」只决定界面文案与确认框措辞（`canRetryCandidate`），不再决定能不能跑。
 * 与 `rescoreCandidate` 同一条分工：存在性检查在 api 层，可用性判据与拒绝原因在编排层
 * （界面不该给它按钮，真调到了要明确报出来）。
 */
export function retryCandidate(runId: string, candidateId: string): EvalRun {
  const before = getRunSnapshot(runId);
  if (!before.candidates.some((candidate) => candidate.id === candidateId)) {
    throw new ServiceError('NOT_FOUND', `该评测里没有这个候选（${candidateId}）`);
  }

  const run = retryCandidateInOrchestrator(runId, candidateId);
  log.info('单候选执行', { runId, candidateId });
  return run;
}

/**
 * 候选池投影：某种智能体可用的全部模型。
 * 过滤判据是注册表元数据的**协议集合**（`protocolTypes` + `acceptsProtocol`）——**不硬编码**
 * 「Codex 用 openai」这类对应关系（A3）：将来加第四家智能体、或某一家从单协议变成双协议
 * （DSH 就是这样），这里一个候选都不用改。
 */
export function listModelOptions(agentKind: AgentKind): AgentModelOption[] {
  const { metadata } = getProvider(agentKind);
  return listProviders()
    .filter((provider) => acceptsProtocol(metadata, provider.protocolType))
    .flatMap((provider) =>
      provider.models.map((model) => {
        // 兜底那一位传的是 metadata.reasoningEfforts **本身**：候选池列什么，这里就放什么过去
        // （传规范五档会让 codex 的 xhigh / ultra 变成「界面能选、建候选被拒」）
        const efforts = intersectEfforts(model, metadata.reasoningEfforts, metadata.reasoningEfforts);
        return {
          providerId: provider.id,
          providerName: provider.name,
          modelId: model.id,
          source: model.source,
          // 三格都按「有意义才出现」写：缺省 = 未知 / 无可选档，界面据此只给「默认」
          ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
          ...(efforts === undefined ? {} : { efforts }),
          // 推荐档只在**交集里**才有意义：推荐一个这家智能体收不了的档，界面会把它当可选档显示
          ...(model.recommendedEffort !== undefined && (efforts ?? []).includes(model.recommendedEffort)
            ? { recommendedEffort: model.recommendedEffort }
            : {}),
        };
      }),
    );
}

/** 三种智能体的元数据 + 候选池，一次取全：创建表单与候选卡片共用同一份真源 */
export function listAgentModelOptions(): AgentOptionGroup[] {
  return AGENT_KINDS.map((agentKind) => {
    const { metadata } = getProvider(agentKind);
    return {
      agentKind,
      protocolTypes: metadata.protocolTypes,
      usage: metadata.capability.usage,
      cancelMidTurn: metadata.capability.cancelMidTurn,
      efforts: metadata.reasoningEfforts,
      // 能力位逐格透出：界面据此把不支持的家置灰，API 校验也读注册表的同一格
      webSearch: metadata.webSearch,
      // 能力声明**逐格原样透出**（含每格自己的 source / reason 与 notes）：api 不做任何裁剪，
      // 裁一格就等于替厂商重写一句「为什么没有」（见 `AgentOptionGroup.messageCapability`）
      messageCapability: metadata.messageCapability,
      // 注入面声明同样**逐格原样透出**（含四档撤回能力与各自的 reason）：api 一格都不裁。
      // 这一组是可选的 ⇒ 按「有意义才出现」投影，缺席时这一格不存在（界面据此读到「不知道」）
      ...(metadata.turnInjection === undefined ? {} : { turnInjection: metadata.turnInjection }),
      options: listModelOptions(agentKind),
    };
  });
}

/** 编辑时这一轮指向的用例（六格冗余快照的来源） */
export interface RunTargetCase {
  caseId: string;
  caseTitle: string;
  repoPath: string;
  commitHash: string | null;
  repoBranch: string | null;
  /**
   * 这张评分表（`EvalRunSchema.rubric` 的来源）。
   * 与其余六格同一个来路：换用例时重取、`caseId` 没变时**逐字保留**——
   * 「改了用例的评分表不许改写历史」这条不变式在**换用例**这条路上同样成立，
   * 而换过去的那张表必须跟着走（否则新用例的候选会拿旧用例的尺子评分）。
   */
  rubric: Rubric;
  /**
   * 这一轮的「包含步骤」开关（`EvalRunSchema.includeSteps` 的来源）。
   * 与 `rubric` 同一条链：换用例时跟着新用例重取，`caseId` 没变时逐字保留这一轮当初的快照。
   */
  includeSteps: boolean;
}

/**
 * 重置一行：保留行身份（id / 分支 / 工作区路径），清掉它的全部结果。
 *
 * 为什么必须清干净而不是只把 status 打回 pending：留着一份旧分数，界面就会出现
 * 「待开始的候选挂着上一轮的分数」——正是本仓最反对的「把旧数据渲染成新数据」。
 * `attempts` **也清零**，与 `retryCandidate` 刻意不清零**相反**：重试重跑的是同一件事（同一模型、同一用例），
 * 尝试次数是那一候选的累计事实；而编辑换掉的是**被评对象**，留着「尝试 3 次」等于让新模型凭空背上
 * 旧模型的账（编排层的注释写明了 retryCandidate 那一条的理由，两处的差别是刻意的）。
 */
function resetCandidate(current: EvalCandidate, candidate: ResolvedRunCandidate): EvalCandidate {
  const next: EvalCandidate = {
    ...current,
    agentKind: candidate.agentKind,
    providerId: candidate.providerId,
    providerName: candidate.providerName,
    baseUrl: candidate.baseUrl,
    modelId: candidate.modelId,
    status: 'pending',
    baselineCommit: '',
    tokens: null,
    turns: null,
    durationMs: null,
    diff: null,
    score: null,
    error: null,
    attempts: 0,
  };
  // 强度**不能**跟着 `...current` 留下：用户可能正是把它清回「默认」（表单不再带这一格），
  // 留着等于让这个候选继续按旧档位跑，而界面显示的是「默认」——静默的错配。
  // 故按 resolved 的那一格重建，与 `createRun` 同为「缺省不写这个键」。
  delete next.effort;
  if (candidate.effort !== undefined) next.effort = candidate.effort;
  // Web Search 与强度同一条：必须按 resolved 的那一格重建（开关只有两态，缺省即 false）。
  // 留着 `...current` 的旧值等于让用户「关掉搜索」后仍按开着跑，而界面显示关闭——静默的错配。
  next.webSearch = candidate.webSearch;
  /**
   * 「候选未作答」是同一种「**上一趟**的观测结果」：重置后这个候选还没跑，
   * 留着它会让候选卡片一直挂着上一趟的断言（换模型 / 换用例后尤其刺眼 —— 界面显示
   * 「候选未作答」，而这一趟根本还没开始）。与落盘那侧同口径：**「未记录」是键缺席**，
   * 不是 `null`，所以用 `delete` 而不是赋 `null`（照上面 `effort` 的写法）。
   */
  delete next.emptyAnswer;
  return next;
}

/**
 * 新增一行：新 id、新分支、新工作区路径，其余字段与 `createRun` 的候选初值逐字相同（含强度的写法）。
 *
 * ⚠️ `workspacePath` 必须按 **`run.workspaceBase`**（这一轮自己记录的根）算，**不能**用当前
 * `settings.workspaceRoot`：`prepareCandidateWorkspace` 拿的就是 `run.workspaceBase`，按当前设置算会让新行
 * 的工作区落在另一个根里——这一轮的产物裂成两半，而两边都不报错。
 */
function newCandidate(run: EvalRun, candidate: ResolvedRunCandidate): EvalCandidate {
  return buildCandidate({
    candidateId: randomUUID(),
    runId: run.id,
    // ⚠️ 必须按 **`run.workspaceBase`**（这一轮自己记录的根）算，**不能**用当前 `settings.workspaceRoot`：
    // `prepareCandidateWorkspace` 拿的就是 `run.workspaceBase`，按当前设置算会让新候选的工作区落在另一个根里——
    // 这一轮的产物裂成两半，而两边都不报错。
    workspaceBase: run.workspaceBase,
    agentKind: candidate.agentKind,
    providerId: candidate.providerId,
    providerName: candidate.providerName,
    baseUrl: candidate.baseUrl,
    modelId: candidate.modelId,
    effort: candidate.effort,
    webSearch: candidate.webSearch,
  });
}

/**
 * 编辑之后的轮级状态。
 * **不复用编排层的 `finalizeRun`**：它对「全行 pending」会落 `partial`，把一个从没跑过的轮次
 * 显示成「部分完成」。三条分支：
 *   · 全行 judged ⇒ `done`（`finishedAt` 已是非 null 就保留原值，否则填当前时刻）；
 *   · 一次都没跑过（`startedAt === null`）⇒ `idle`、`finishedAt = null`；
 *   · 其余（跑过一轮、现在又有行待跑）⇒ `partial`、`finishedAt = null`。
 */
function settleRunAfterEdit(run: EvalRun, candidates: readonly EvalCandidate[], now: string): Pick<EvalRun, 'status' | 'finishedAt'> {
  const allJudged = candidates.length > 0 && candidates.every((candidate) => candidate.status === 'judged');
  if (allJudged) return { status: 'done', finishedAt: run.finishedAt ?? now };
  if (run.startedAt === null) return { status: 'idle', finishedAt: null };
  return { status: 'partial', finishedAt: null };
}

/**
 * 算「编辑之后这一轮长什么样」（逐行处置表）：行对齐 → 原地重置 / 新增 / 删除 → 轮级收敛。
 *
 * 纯函数：不读盘、不查配置与注册表、**不写盘**（调用方负责 `saveRun`）。唯一的外部状态是
 * 新增候选的 `randomUUID()` 与时间戳——用例对新增行只断言「id 非空且不等于任何原候选 id」。
 * 抽出它的理由：页面与组件层的间接断言盖不住「哪一个候选被重置了」，这条规则必须能被**直接**测到。
 *
 * 行对齐的**唯一键是候选 id**：
 *   · 带 id 且命中 ⇒ 原地更新（目标没变就逐字保留，变了就重置）；
 *   · 带 id 但不命中 ⇒ `NOT_FOUND`，**不静默当新行**（静默会造出一行用户没打算要的候选）；
 *   · 带 id 但**重复** ⇒ `INVALID_QUERY`（见下面的 `seen`）；
 *   · 不带 id ⇒ 新增；
 *   · 现有行不在入参里 ⇒ 删除（从快照移除；它的磁盘产物留给整轮删除时回收）。
 * 「改了才重置」按**值**判：表单交回来的永远是全量行集合，按「字段出现没有」判会把每次保存
 * 都变成全行清空重来（与 `updateCase` 同口径，判据是 contracts 的 `isSameCandidateTarget`）。
 *
 * 轮级那七格用例快照（`caseId` / `caseTitle` / `repoPath` / `commitHash` / `repoBranch` / `rubric` /
 * `includeSteps`）**只在换用例时**重取；`caseId` 没变就逐字保留这一轮的原快照，理由见函数体里那段注释
 * （无条件重写会让一轮里出现两条基线）。
 */
export function planRunUpdate(
  run: EvalRun,
  input: RunUpdate,
  resolved: readonly ResolvedRunCandidate[],
  target: RunTargetCase,
): EvalRun {
  const caseChanged = target.caseId !== run.caseId;
  const currentById = new Map(run.candidates.map((candidate) => [candidate.id, candidate]));
  // 同一个候选 id 出现两次 ⇒ 拒绝：两条会落到**同一个**现有候选上，快照里那一个候选就出现两次——
  // 候选数、进度分母、排名全部多算一份，而两端都不报错。放在这里而不是契约的 schema 里，
  // 是因为孪生的那条（id 不在这一轮里 ⇒ NOT_FOUND）本来就只能在这里判，两条 id 完整性检查同一处。
  const seen = new Set<string>();

  const candidates: EvalCandidate[] = resolved.map((candidate) => {
    if (candidate.id !== undefined) {
      if (seen.has(candidate.id)) {
        throw new ServiceError('INVALID_QUERY', `编辑入参里重复引用了同一行（${candidate.id}）：每个候选只能出现一次`, {
          context: { runId: run.id, candidateId: candidate.id },
        });
      }
      seen.add(candidate.id);
    }
    const current = candidate.id === undefined ? undefined : currentById.get(candidate.id);
    if (candidate.id !== undefined && current === undefined) {
      throw new ServiceError('NOT_FOUND', `该评测里没有这个候选（${candidate.id}），请刷新后重试`, {
        context: { runId: run.id, candidateId: candidate.id },
      });
    }
    if (current === undefined) return newCandidate(run, candidate);
    // 换用例 ⇒ 题面与基线都变了，**所有行**作废；否则只看这个候选的目标变没变
    if (caseChanged || !isSameCandidateTarget(current, candidate)) return resetCandidate(current, candidate);
    return current;
  });

  const now = new Date().toISOString();
  return {
    ...run,
    // 用例快照（`caseId` + 六格冗余字段）**只在换了用例时**重取——逐行处置表里，
    // 只有「换来用例」那一行写了「重取 caseTitle / repoPath / commitHash / repoBranch 快照」，
    // `rubric` 与它们同路：换过去的那张评分表必须跟着走，否则新用例的候选会拿旧用例的尺子评分。
    // 无条件按 `target` 重写的后果：用户改的是**用例自己**的 `commitHash` / `repoPath`
    // （`CasePatchSchema` 是 `CaseCreateSchema.partial()`，允许改），此后哪怕只是把这一轮的执行模式
    // 从串行改成并行，这一轮的「复现条件」也会悄悄变成新 commit，而每个候选还挂着在**旧** commit 上
    // 挣来的分；再点「开始」时 pending / failed 的候选按 `run.commitHash` 重跑（编排层 prepare 用的就是它）
    // ⇒ 一轮里出现两条基线，而两端都不报错。`rubric` 同理：无条件重写会把「这一轮当初那把尺子」
    // 换成用例当前那张表，历史分数与自己那一轮的满分不再自洽。`includeSteps` 也同理：
    // 无条件重写会把「这一轮当初的评分证据口径」换成用例当前的开关值。
    // 也不改成「按值比较这几格」：那要连带改客户端的 `invalidatedCandidates`（「同一用例」的第二份判据），
    // 而「改了才重置」这一条判据只有一份（那一份是**行**的 `isSameCandidateTarget`）。
    ...(caseChanged
      ? {
        caseId: target.caseId,
        caseTitle: target.caseTitle,
        repoPath: target.repoPath,
        commitHash: target.commitHash,
        repoBranch: target.repoBranch,
        rubric: target.rubric,
        includeSteps: target.includeSteps,
      }
      : {}),
    executionMode: input.executionMode,
    useAgentJudge: input.useAgentJudge,
    // 备注是**这一轮自己的注解**，不随用例快照走：显式给值就改（trim 后落盘），缺席按空串处置
    // ——编辑载荷是全量替换语义，表单两条路径都显式给 `note`，界面上「清空备注再保存」照常生效。
    // 它不参与任何候选的「同一件事」判定：只改备注时下面那一段一个候选都不会重置。
    note: (input.note ?? '').trim(),
    // 编辑时这两格是**全量替换表单值**：不回传就等于把「这一轮开着应答面 / 输入区」改成关
    askUser: input.askUser,
    injectMessages: input.injectMessages,
    candidates,
    ...settleRunAfterEdit(run, candidates, now),
  };
}

/**
 * 更新一轮评测（「修改」）：校验 → 算新快照 → 落盘。
 *
 * 顺序与失败语义都是承重的：
 *   1. **先判「能不能改」**（`hasLiveCandidates`）：正在跑的候选有自己的生命周期，处置是「先终止」，
 *      与后面那几条「改法不成立」完全不同，必须先分开；
 *   2. **再全校验**（用例存在 → 评分通路 → 每个候选的供应商 / 模型 / 协议），任何一步抛都**一个字节
 *      都不写**——半份快照比「什么都没发生」危险得多（与 `retryCandidate` 的「入口区必须能整体回退」同源）；
 *   3. **最后才落盘**，且落盘前再调一次编排层的 `assertRunMutable`，位置在 `planRunUpdate`
 *      **之前**：规划器自己没有活性守卫，读的又是上面那一份快照，而行刚落终态、任务还在收尾的那一拍
 *      快照上确实「没有活」——按它规划出来的新快照会盖掉编排层正在写的那一份。
 *
 * 「使用智能体评分」的判定与创建**共用同一份**（`resolveJudgeRoute` 无参读全局默认 + `requireJudgeAgent`）：
 * 判据只有那一处，这里抄第二份必然漂移（评分阶段还会再校验一次，配置可能被改过）。
 * 指向的用例只取 `input.caseId` 那一份，`planRunUpdate` 的七格用例快照与换用例判定都由它来，
 * 故「行引用了一个这一轮并不拥有的用例」不需要另一条一致性检查。
 */
export function updateRun(runId: string, input: RunUpdate): EvalRun {
  const before = getRunSnapshot(runId);
  if (hasLiveCandidates(before)) {
    throw new ServiceError('CONFLICT', `这一轮还有候选在运行（${runId}）：请先终止它，再修改`);
  }

  const testCase = getCase(input.caseId);
  const providers = listProviders();
  const settings = getSettings();
  if (input.useAgentJudge) {
    // 与 createRun 逐字同一份判定：智能体评分需要设置页那一格，而评分模型只有全局默认这一个来源
    const route = resolveJudgeRoute();
    requireJudgeAgent({ defaultJudgeAgent: settings.defaultJudgeAgent, route });
  }

  const resolved = resolveRunCandidates(input.candidates, providers);
  assertRunMutable(runId);
  const next = planRunUpdate(before, input, resolved, {
    caseId: testCase.id,
    caseTitle: testCase.title,
    repoPath: testCase.repoPath,
    commitHash: testCase.commitHash,
    repoBranch: testCase.repoBranch ?? null,
    rubric: testCase.rubric,
    includeSteps: testCase.includeSteps,
  });

  saveRun(next);
  log.info('评测已修改', { runId, caseId: next.caseId, candidates: next.candidates.length, executionMode: next.executionMode });
  return next;
}

/**
 * 删除一轮评测：存在性检查 → 转编排层（那里才有在途任务表与产物路径）。
 * 为什么存在性检查在这里而不是只靠编排层：编排层的 `getRunForWrite` 有「按进程内记忆兜底」的
 * 分支，直接转过去的话，一个**别的根**下的同名轮次可能被解析到——而删除的语义是
 * 「删掉**当前工作区根里可见的这一轮**」（与读侧口径一致）。
 */
export function deleteRun(runId: string): { workspaceRemoved: boolean } {
  getRunSnapshot(runId);
  const result = deleteRunInOrchestrator(runId);
  log.info('评测已删除', { runId, workspaceRemoved: result.workspaceRemoved });
  return result;
}
