/**
 * 一轮评测的编排：**单候选执行**（含失败隔离）与**轮级状态机**（并行 / 串行 /
 * 终止）。
 *
 * 六条不许动的口径： *   1. **每个候选一个独立工作区**：串行只省 CPU 与供应商配额，不省工作区——串行共用一个目录会让
 *      第二个 agent 在第一个的改动上继续写，分数无意义、整轮作废；
 *   2. **停止只有两个来源：用户终止，或适配器自己收场**（用户口径「执行不限时间、
 *      评分不限轮次和时间」）：本层**不再有任何兜底定时器**，`signal` 只表示「外部要求停止」、
 *      不带原因，故原因由本层记账（`userAborted`）；
 *   3. **失败隔离**：任何异常都在本层折成该候选的终态，绝不让一候选的问题冒到轮级；
 *   4. **终止是「同步落库、异步收尾」**：先改状态并写 `end` 事件，再给适配器发停止信号；
 *      在途任务稍后回来看到终态只记日志、不改状态（用户按了终止，几秒后状态跳回 `failed` 是最难解释的候选为）；
 *   5. **状态变更的单一写入点**：候选级只由 `setCandidateStatus`（同时写快照与追加事件）、轮级只由 `setRunStatus`
 *      落库；别处不许出现 `saveRun` / `status` 事件的第二个写入点（结构式守卫在 static-assertions.test.ts）；
 *   6. **在途轮次的读写走 `getRunForWrite`**：它按「这一轮自己的根」解析，用户在评测期间改工作区
 *      根目录也不会把在途的一轮打死；`getRun` 的对外语义不变（列表 / 详情仍只扫当前根）。
 *
 * **删掉时间上限的代价（照实登记）**：一行除非用户点「终止」，否则不会自己结束。原契约里
 * 「一行不会永远停在 running」那条不变量随 `candidateTimeoutMs` 一起作废——上游滴流响应、忽略停止信号的
 * 适配器都可能把一行挂住，出路只剩界面上的「终止」。这是用户的明确取舍。
 *
 * 注意：本模块不写 `process.env`（硬性不变量）、不拼 git 命令（走 core）、不发 HTTP（走 judge）。
 * 另：`caseCacheDir` / `ensureCaseCache` **刻意不在这里调用**——`prepareCandidateWorkspace` 内部已经按
 * 三参数形态调过一次，编排层再调一遍会落在 `commitHash = null` 分支上（逐行 fetch +
 * `reset --hard`，且源仓库不可达时直接抛 `NOT_A_GIT_REPO`）。
 * 远端来源（`repoPath` 是 git 地址）在交给 core 之前先被物化成「本地镜像路径 + 具体 40 位 hash」
 * core 那条接缝只认本地路径，不需要知道 URL 的存在。
 */
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  AGENT_LABELS,
  JUDGE_OUTPUT_JSON_SCHEMA,
  CANDIDATE_STATUS_LABELS,
  ServiceError,
  TERMINAL_CANDIDATE_STATUSES,
  canFollowUpCandidate,
  canRescoreCandidate,
  canRetryCandidate,
  canRunCandidate,
  enabledCustomHeaders,
  hasLiveCandidates,
  isRunnableCandidate,
  isRunningCandidate,
  parseRepoSource,
  resolveMcpServers,
  rubricMaxScore,
  type AgentEvent,
  type AgentKind,
  type AgentMessage,
  type EvalCandidate,
  type EvalCandidateStatus,
  type EvalRun,
  type FollowUpAttachmentFact,
  type FollowUpAvailability,
  type FollowUpFacts,
  type InjectAttachment,
  type Provider,
  type CandidateFailureStage,
  type CandidateRecord,
  type ScoreResult,
  type Settings,
  type SubagentRecord,
  type TestCase,
} from '@aieval/contracts';
import {
  collectDiff,
  createLogger,
  ensureMirror,
  ensureCandidateJudgeHome,
  installableSkills,
  candidateAttemptsFile,
  loadConfig,
  prepareEmptyCandidateWorkspace,
  prepareCandidateWorkspace,
  // 题面从**用例文件**读（`<casesRoot>/<case-id>.json`），配置文件里没有 `cases` 那一段
  readCase,
  resetEvents,
  resetRecords,
  resolveRemoteRef,
  candidateAgentHomeDir,
  candidateAttachmentsDir,
  candidateEventsFile,
  candidateJudgeEventsFile,
  candidateJudgeMessagesFile,
  candidateMessagesFile,
  runDir,
  runSnapshotFile,
  truncateDiff,
} from '@aieval/core';
import {
  acceptsProtocol,
  carrierKeyOf,
  getProvider,
  protocolMismatchMessage,
  type AgentRunInput,
  type AgentRunResult,
} from '@aieval/agents';
import { createAskUserSettlement } from './ask-user-settlement';
import {
  createInjectionPort,
  hasPendingInjectMessages,
  readAttachmentSize,
  resolveIdleWithPending,
  settleInjectQueueOnCandidateEnd,
  waitForInjectQueue,
} from './inject-port';
import { composeInjectedText } from './inject-queue';
import { publishJudgeEvent, publishCandidateEvent } from './events';
import {
  broadcastJudgeMessage,
  broadcastCandidateMessage,
  publishJudgeMessage,
  publishJudgeSubagentRecord,
  publishCandidateMessage,
  publishSubagentRecord,
} from './candidate-messages';
import { judgeCandidate } from './judge';
import { deriveCandidateMcpServers, AGENT_MCP_UNAVAILABLE, mcpUnavailableMessage, type CandidateMcpEvidence } from './candidate-mcp';
import {
  AGENT_SKILLS_UNAVAILABLE,
  deriveCandidateSkillInstall,
  skillMissingMessage,
  type CandidateSkillEvidence,
} from './candidate-skill';
import { judgeCandidateByAgent, JudgeAgentError } from './judge-agent';
import { requireJudgeAgent, requireJudgeEffort, resolveJudgeEffort, resolveJudgeRoute } from './judge-route';
import { assembleProcessEvidence } from './process-evidence';
import { forgetRunRoot } from './run-root-memory';
import { getRunForWrite, listRuns, saveRun } from './run-store';

const log = createLogger('evaluator');

/**
 * 用户终止之后，再给适配器多久把**已经算出来的**结算值交回来（毫秒；见 `runCandidateAttempt` 里那段注释）。
 * 与 `turn.ts` 的 `RELEASE_GRACE_MS` 同量级、同一条思路：它只量「终止之后的交卷窗口」，
 * **不是**这个候选的执行上限——执行本身仍然不限时间。
 */
const TERMINATION_GRACE_MS = 5_000;

/**
 * 候选级自动重试的预算：最多重试几次、每次之间等多久。
 * 与 `TEXT_API_RETRY` 同一形状的**可变对象**：用例要能钉住「重试真的发生了、且用的是同一行」
 * 而真等 2×3 秒会让每条负例都慢六秒（在满载的全量套件里成倍放大）。
 * 产品默认值由 `orchestrator.test.ts` 里一条独立用例钉住。
 */
export const CANDIDATE_RETRY = {
  /** 最多重试几次（**不含**首次执行） */
  maxRetries: 2,
  /** 两次尝试之间的等待（毫秒）：够网关从「维护中」缓过来，又不至于让人以为卡住了 */
  delayMs: 3_000,
};

/**
 * 值得**自动重试**的失败码（**只增不减**）。
 *
 * 它只回答「值不值得再试一次」；**重试什么**由失败发生在哪一段决定（见 `CandidateFailure.stage`）：
 * 候选段 ⇒ 整个候选重跑；评分段 ⇒ 只重跑评分（候选产出不动）。两张判断刻意分开——
 * 把「重跑什么」也塞进码表，就得维护一份「哪些码属于评分段」的名单，而那份名单会随错误码增加而腐烂。
 * `RATE_LIMITED` 是「稍后重试」的正式语义；`AGENT_FAILED` 是「CLI 起不来 / 进程非零退出」，
 * 成因是网关瞬时不可用（`Codex Exec exited with code 1` 之前跟着一串
 * 「We're currently experiencing high demand」）；`AGENT_LOAD_FAILED` 是厂商包加载失败
 * （镜像抖动，重试可能就过去了，且它只在该家失败、不影响别的候选）。
 * `INTERNAL` 也收进来：文本评分通路的网络与 5xx 都折成它（见 text-api 的折错口径）。
 * `JUDGE_PARSE_FAILED` 同样收（目标口径「评分失败支持重试」）：**评分那一步**失败时
 * 行落在 `failed`，而它是可以重跑的——评分是一次廉价、可重复的动作，再问一次可能就过了
 *（真实成因见 `judge.ts`：模型偶尔回散文 / 半截 JSON）。它属于**评分段**⇒ 重试只重跑评分，
 * 候选产出一个字都不动（为评分侧的打嗝重新生成候选会换掉被打分的对象，而界面上看不出来）。
 * **不收**：`AUTH_FAILED`（密钥错）、`CONFLICT`（配置不成立）、`NOT_FOUND`、`INVALID_*`，
 * 以及 `AGENT_SKILLS_UNAVAILABLE`——技能装不进去（源目录读不到 / 复制失败）是**本次配置的直接后果**，
 * 不是瞬时故障：重试只会把同一个失败延后 `3s × N`，而它**必须**重跑的那一步是「回设置页把源目录修好」。
 * 同一个字符串在编排层还有第二个来源（`missing`：厂商清单采到了、里面没有它），那条同样不进这张表——
 * 理由逐字相同，且它与 `AGENT_MCP_UNAVAILABLE` 一样属于**编排层的判定**，不由厂商归因。
 * 同一条口径的还有 `SESSION_ID_SHARED`（行间会话隔离漏了）：那不是瞬时故障，重跑也接不上，
 * 而它刻意**不搭** `INTERNAL` 的车——`INTERNAL` 在这张表里，借它的码等于把「重跑也不会好」
 * 的失败变成自动重跑。
 */
const TRANSIENT_CANDIDATE_RETRY_CODES: readonly string[] = [
  'AGENT_FAILED',
  'AGENT_LOAD_FAILED',
  'RATE_LIMITED',
  'INTERNAL',
  'JUDGE_PARSE_FAILED',
];

/**
 * 跑动期把「已耗时」回写快照的间隔（用户口径）。
 *
 * 为什么值得写：耗时是**客观事实**（不是估算），而行结束前快照里它是 null——刷新页面、抓磁盘、
 * 或者任何一个不接 SSE 的消费方都只能看到「未采集」。5s 是「看得出来在走」与「不把写盘变成噪音」
 * 之间的折中（快照是整份 run.json 覆盖写，一轮 10 分钟的评测因此多出约 120 次小文件写）。
 * 导出它是为了让用例能用**同一个常量**推进假定时器：抄一个 5000 进用例，改这里时用例会静默失配。
 */
export const CANDIDATE_HEARTBEAT_MS = 5_000;

/** 在途候选的终止控制器：abortRun / abortCandidate 靠它把「停止」交给适配器 */
const candidateAborts = new Map<string, AbortController>();
/**
 * 被**用户**要求停止的候选（`signal` 不带原因，原因必须由编排层记账）。
 * 这是**唯一**一张停止原因的记账表：没有单个候选超时，「外层兜底超时」这个原因不存在。
 */
const userAborted = new Set<string>();

/**
 * **已判定终态**的候选（`runId:candidateId`）：迟到事件闸门的**状态面**。
 *
 * 为什么需要它：「适配器收尾期间吐出来的事件不再落盘」那道闸门**不能只靠硬停**（先把行收掉、
 * `settled` 随之置真）——没有硬停之后，用户终止同样会让行**当场**落终态、
 * 而适配器的 `run()` 可能还在飞（`turn.ts` 明写可能无界返回）
 * ——少了这张表，那些事件会继续追加进 `events.jsonl`，日志抽屉里就出现「这个候选已经结束了，
 * 却还在往外冒日志」。放一个 `Set` 而不是每次去读快照：事件是热路径（一行几千条），
 * 每条都读一次 run.json 不划算。
 *
 * 写入点是 `setCandidateStatus`（状态变更的唯一入口）——终态入表、非终态出表（重跑 / 重评会把行推回
 * `preparing`，闸门必须重新打开）。代价照实登记：每个跑过的候选会在表里留一个短字符串
 * （单机单用户工具，量级与「这一轮跑过多少行」同阶），不值得为此再加一套回收。
 */
const settledCandidates = new Set<string>();

/** 这个候选是否已判定终态（迟到事件的闸门；见 `settledCandidates`） */
function isCandidateSettled(runId: string, candidateId: string): boolean {
  return settledCandidates.has(candidateKey(runId, candidateId));
}

/**
 * 「这个候选已经落终态了」的**唤醒器**（每个在跑的候选一个）：行任务在等适配器返回时，同时等它。
 *
 * 为什么必须有：没有候选级时间上限之后，「适配器一直不返回」再没有任何
 * 兜底——用户点了终止、候选状态**当场**落 `canceled`，而 `runCandidateAttempt` 还挂在
 * `await agentProvider.run(...)` 上（`turn.ts` 明写 `runTurn` 可能无界返回：`dispose` 只能尽力
 * 让迭代结束）。后果是该候选的**轮级任务**永不收尾 ⇒ 轮状态一直停在 `running`，
 * 列表显示「执行中」、「开始」被 `runTasks` 挡着拒绝，而用户以为已经停了。
 *
 * 所以这里只做一件事：**行一落终态就唤醒行任务**（不是时间上限，是用户动作的送达）。被放弃的
 * `run()` 仍在后台收尾（`abort` 已经递给适配器，`turn.ts` 的释放路径照常跑），它随后吐出来的事件
 * 由 `settledCandidates` 那道闸门挡在盘外——两件事合起来才是「终止真的生效」的完整形状。
 *
 * 生命周期：登记在每个行任务的入口（`runCandidateAttempt` / `rescoreAttempt`），清理点唯一——
 * `clearCandidateRuntime`（`runCandidate` 与 `rescoreCandidate` 各自的收尾都会调它）。**别**把清理挪进行任务的中途
 * ：评分阶段用的是同一个 `terminalReached`，中途摘掉就等于
 * 让它变回一条没人唤醒的 promise。
 */
const terminalWaiters = new Map<string, () => void>();

/**
 * 候选级**耗时心跳**的登记表（key → 计时器与它的起点）：**行一落终态就当场拆掉**（见 `setCandidateStatus`）。
 *
 * 为什么需要这张表：只靠 `runCandidateAttempt` 的 `finally` 拆心跳是不够的——那条路要等适配器交卷，
 * `TERMINATION_GRACE_MS` 只是它的**下限**，实测一次拖了两分钟。期间使用者早已看到「已终止」，
 * 快照里的 `durationMs` 却还在每 5s 往上涨（`canceled` 落在 18:25:31，读数到 18:27:33 仍在变），
 * 而界面在终态读的正是快照值（`MetricLine` 的实时叠加层只在 `running` 时生效）⇒
 * 症状就是「候选已经手动停止，耗时还在增加」。
 *
 * 结论：终止是**同步**动作，撤心跳也必须同步——不能把它挂在「适配器什么时候愿意交卷」上。
 */
/**
 * 心跳那一格的形状：`baseMs` 是**这个候选在这一次运行之前已经累计的耗时**。
 *
 * 为什么它是心跳的一部分：落终态时 `setCandidateStatus` 会把耗时**冻结**成 `此刻 − startedAt`，
 * 而追问的耗时口径是**累加**（`runCandidate` 那五格是「本次尝试的产出」、追问是「这个候选的累计产出」）
 * ⇒ 不带基数的话，用户终止一次追问会把这个候选之前那几十分钟的耗时一起抹掉
 * （`0 + 本段` 覆盖掉累计值），而那个数正是「这个候选花了多久」的答案。
 * 完整跑一行时基数是 0（它是第一次尝试），行为逐字不变。
 */
const candidateHeartbeats = new Map<string, { timer: ReturnType<typeof setInterval>; startedAt: number; baseMs: number }>();

/**
 * 拆掉这个候选的心跳（**幂等**），返回它登记的起点（没登记过 ⇒ `null`）。
 * 幂等是必须的：`setCandidateStatus` 与 `runCandidateAttempt` 的 `finally` 都会调它，先到的那一次生效。
 */
function stopCandidateHeartbeat(key: string): number | null {
  const entry = candidateHeartbeats.get(key);
  if (entry === undefined) return null;
  clearInterval(entry.timer);
  candidateHeartbeats.delete(key);
  return entry.startedAt;
}

/**
 * 这个候选此刻是否还在**候选阶段**（心跳就是在这一档里建立的）。
 * 判据只有一个用处：落终态时该不该把耗时冻结在「此刻」——行进了 `judging` 之后，
 * `Date.now() - startedAt` 里混着评分那一段，而 `durationMs` 的口径是**候选那一段**
 * （见 `runCandidateAttempt` 的注释）；正常收尾的 `judged` 正落在那一档，绝不能被这里覆盖。
 * 注意它判的**不是**「心跳在不在跑」：心跳一直活到 `runCandidateAttempt` 收尾，`judging` 期间照走。
 */
function isCandidatePhase(status: EvalCandidateStatus): boolean {
  return status === 'preparing' || status === 'running';
}

function candidateKey(runId: string, candidateId: string): string {
  return `${runId}:${candidateId}`;
}

/**
 * 取快照 + 取行；行不存在抛 NOT_FOUND（带两个 id，便于从日志反查）。
 *
 * 走 `getRunForWrite` 而不是 `getRun`：本层是**在途轮次**的读写者。用户在这期间把工作区根目录从 A 改到 B
 * 之后，`getRun`（只扫当前根）会抛 NOT_FOUND ⇒ 本函数第一次调用就炸，而 `settleFailed` 也要先走这里
 * ⇒ 行停在非终态、只留一行 ERROR 日志。`getRunForWrite` 用「当前根优先、进程内记忆兜底」
 * 解析出**这一轮自己的根**（与 events.ts 的事件路径同一个入口）。
 * 对外的读侧口径不受影响：`getRun` 仍只扫当前根（列表 / 详情路由用它是正确的）。
 */
function requireCandidate(runId: string, candidateId: string): { run: EvalRun; candidate: EvalCandidate } {
  const run = getRunForWrite(runId);
  const candidate = run.candidates.find((item) => item.id === candidateId);
  if (candidate === undefined) throw new ServiceError('NOT_FOUND', `评测 ${runId} 里没有候选 ${candidateId}`);
  return { run, candidate };
}

/** 改一候选的字段并落盘快照；行不存在即抛 NOT_FOUND */
function mutateCandidate(runId: string, candidateId: string, mutate: (candidate: EvalCandidate) => void): EvalRun {
  const { run, candidate } = requireCandidate(runId, candidateId);
  mutate(candidate);
  saveRun(run);
  return run;
}

/**
 * 候选状态变更的**唯一**入口：写快照（run.json）+ 追加状态事件（events.jsonl）。
 * 为什么合成一个函数：事件日志是唯一真相源，而真相源一旦有两个写入点就必然漂移；
 * 状态只在这里改，别处只补字段（patchCandidate）。`patch` 先合并、`status` 后覆盖，避免 patch 顺手改掉状态。
 * 全仓**不许**出现「直接 `candidate.status = …` 再 `saveRun`」的第二条路径——那是漂移的开始。
 */
function setCandidateStatus(runId: string, candidateId: string, status: EvalCandidateStatus, patch?: Partial<EvalCandidate>): EvalRun {
  const key = candidateKey(runId, candidateId);
  const heartbeat = candidateHeartbeats.get(key);
  mutateCandidate(runId, candidateId, (candidate) => {
    /**
     * **落终态 = 这个候选不再有时长了**：把耗时**冻结在「此刻」**（用户口径）。
     * 三档判据缺一不可：
     *   · 落的是终态；
     *   · 落状态**之前**这个候选还在候选阶段（`judging` 之后 `Date.now() - startedAt` 混进了评分那一段，
     *     而 `durationMs` 的口径是候选那一段——正常收尾的 `judged` 正落在那一档，不许被这里覆盖）；
     *   · 这个候选确实有心跳（`preparing` 阶段就被终止的候选还没有心跳，那时它的耗时本就该保持 null）。
     * 合并顺序是 `patch` → 冻结值 → `status`：冻结值代表「此刻」，比调用方可能顺手带进来的旧值更准，
     * 所以排在 `patch` 之后（今天没有调用方带这一格，这个顺序是给它兜底的）。
     */
    const frozen =
      heartbeat !== undefined && TERMINAL_CANDIDATE_STATUSES.includes(status) && isCandidatePhase(candidate.status)
        ? { durationMs: heartbeat.baseMs + (Date.now() - heartbeat.startedAt) }
        : {};
    Object.assign(candidate, patch ?? {}, frozen, { status });
  });
  // 迟到事件闸门的状态面（见 `settledCandidates`）：终态入表、非终态出表
  if (TERMINAL_CANDIDATE_STATUSES.includes(status)) {
    settledCandidates.add(key);
    // 心跳随终态**当场**拆掉。放在写盘之后：写盘失败（磁盘满 / 快照被删）时这个候选照旧在跑，
    // 它不能连心跳都没了——那种「状态没落地、心跳也没了」的形状比多写几拍糟得多。
    stopCandidateHeartbeat(key);
    // 唤醒正在等适配器返回的那一次行任务（见 `terminalWaiters`）：用户终止必须真的能收尾轮级状态
    terminalWaiters.get(key)?.();
  } else {
    settledCandidates.delete(key);
  }
  publishCandidateEvent(runId, candidateId, { type: 'status', status });
  /**
   * **候选终止 ⇒ 人工消息面一起收场**：还没投递的条目落 `gone`（原因「这个候选已经结束」）+
   * 各一条候选级事件，并清表。挂在**状态收口**这一处而不是某一条终止路径上：终止有用户终止 /
   * 看门狗 / 失败 / 正常收尾好几条，漏掉任何一条都会让一条投不出去的消息在界面上永远「排队中」。
   *
   * 包一层 try/catch：状态那一次写入才是权威，一条观测事件写不进去不该把它顶掉
   * （`settleInjectQueueOnCandidateEnd` 内部也逐条兜了，这里是最后一道）。
   */
  if (TERMINAL_CANDIDATE_STATUSES.includes(status)) {
    try {
      settleInjectQueueOnCandidateEnd(runId, candidateId);
    } catch (error) {
      log.error('候选收场时人工消息面没能一起收场（该候选状态已落定）', {
        runId,
        candidateId,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  // 回读也走 in-flight 的入口：否则改过根目录之后，这一次状态变更写进了旧根、这里却在新根读不到
  return getRunForWrite(runId);
}

/**
 * **跨行串味的那条断言**：同一轮里同一个会话 id 不许出现在两个候选上（在写进行的快照**之前**查）。
 *
 * 为什么值得单列一条：这一格的隔离一旦漏，症状不是报错而是**静默的候选为污染**——
 * 两个候选接着同一条会话跑，看起来只是「这一轮模型变笨了」，而两个候选的分数都不再可信。
 *
 * 命中即 `SESSION_ID_SHARED`（我们自己的隔离漏了，不是用户输入的问题）。**为什么单起一个码**：
 * 「值不值得自动重跑」按码判（`TRANSIENT_CANDIDATE_RETRY_CODES`），而 `INTERNAL` 在那张表里
 * （文本评分通路的网络与 5xx 都折成它）；隔离漏了**重跑也不会好**，沿用 `INTERNAL` 会让这种行
 * 被自动重跑——把同一个失败延后 `3s × N`，还多跑一轮可能同样被污染的运行。
 * 也不把 `INTERNAL` 从那张表里摘掉：那会波及所有内生失败。
 */
function assertSessionIdNotShared(runId: string, candidateId: string, sessionId: string): void {
  const { run } = requireCandidate(runId, candidateId);
  const other = run.candidates.find((candidate) => candidate.id !== candidateId && candidate.sessionId === sessionId);
  if (other === undefined) return;
  throw new ServiceError(
    'SESSION_ID_SHARED',
    `同一轮的候选 ${candidateId} 与 ${other.id} 跑在了同一条厂商会话上（${sessionId}）：`
      + '「每个候选一份配置目录 / 一份工作区」这条隔离漏了，这一轮的分数不可信',
    { context: { runId, candidateId, otherCandidateId: other.id, sessionId } },
  );
}

/** 只补字段、不动状态：计量 / diff 摘要在跑的过程中逐步落库，状态由 setCandidateStatus 管 */
function patchCandidate(runId: string, candidateId: string, patch: Partial<EvalCandidate>): void {
  mutateCandidate(runId, candidateId, (candidate) => {
    Object.assign(candidate, patch);
  });
}

/** 让出一次事件循环：工作区准备是同步重活（整目录复制 + checkout），留在调用方栈里会让「开始」这个请求卡住整段复制时长 */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/** 错误对象 → ServiceError：已是 ServiceError 就原样透传（错误码要保留给该候选的 `error.code`） */
function toServiceError(error: unknown): ServiceError {
  if (error instanceof ServiceError) return error;
  return new ServiceError('INTERNAL', error instanceof Error ? error.message : String(error), { cause: error });
}

/** 从 `ServiceError.context` 里取回解析失败时保留的原文（编排层要把它写进事件日志） */
function rawFromContext(context: unknown): string | null {
  if (typeof context !== 'object' || context === null) return null;
  const raw = (context as { raw?: unknown }).raw;
  return typeof raw === 'string' && raw !== '' ? raw : null;
}

/* ===================================================================================================
 * 评分阶段（行流程的最后一步）
 *
 * 这一段的定位是**候选级**的，故放在轮级状态机之前。三条不变式：
 *   ① 尺子（`resolveJudgeRoute`）与「这一分是哪把尺子打的」（`judgeProviderId`）取自**同一份配置快照**
 *      （两次同步读之间没有 `await`，等于同一瞬间的快照）——变的只是谁去驱动那把尺子；
 *   ② **评分阶段没有上限**（用户口径「评分不限轮次和时间」）：没有「内层超时 + 外层兜底 + 硬停」
 *      三件套。代价照实登记：一次滴流的上游响应、或一个忽略停止信号的适配器，
 *      会把这个候选一直挂在 `judging`，
 *      而出路只剩用户点「终止」——`signal` 仍然是两条通路共用的那一把，终止照样能切断它；
 *   ③ 评分前后的改动摘要必须一致（污染对照）：不一致说明评审者动了工作区，而
 *      「查看改动」抽屉是按需现算的——它显示的不再是候选的产出，这件事绝不静默。
 * =================================================================================================== */

/** 评分阶段的可复用输入：完整跑一行与重新评分走**同一条**路径（两处各写一遍必然漂移） */
interface JudgeStageContext {
  runId: string;
  candidateId: string;
  run: EvalRun;
  testCase: TestCase;
  workspacePath: string;
  baselineCommit: string;
  /** 候选用的智能体（执行过程证据按它的注册表元数据决定要不要补 messages.jsonl） */
  agentKind: AgentKind;
  /** 第 6 步已算好的裁剪后正文；重新评分传 null（自己现算） */
  diffText: string | null;
  /** 第 6 步已算好的改动摘要（污染对照的「评分前」那一份）；重新评分传 null（自己现算） */
  diffSummary: NonNullable<EvalCandidate['diff']> | null;
  controller: AbortController;
  /**
   * 「这个候选落终态」的唤醒器（同 `terminalWaiters` 的语义：不是时间上限，是用户动作的送达）。
   *
   * 为什么它在 ctx 上而不是在 `judgeStageAttempt` 里现造：唤醒器是**逐行一次性**的，注册点在行任务的
   * 入口（`runCandidateAttempt`）——评分阶段只是它的一个消费者；在这里再造一个就没人注册它，
   * 等于没有。两条评分通路各有一个生产者：完整跑一行用候选阶段那一个（同一个行任务），
   * 重新评分那条旁路自己造一个并注册（见 `rescoreAttempt`）。
   */
  terminalReached: Promise<'terminal'>;
}

/**
 * 改动摘要（与 `EvalCandidate.diff` 同形）：污染对照用，只看计数、不需要正文与裁剪。
 * `truncated` 恒为 `false` 是**刻意的**：这一份只参与「文件数 / 增删行数」三者的比对，
 * 正文有没有被 `diffBudgetBytes` 裁掉与「评审者是否动过工作区」无关（被裁掉的文件数不是改动）。
 */
function diffSummaryOf(workspacePath: string, baselineCommit: string): NonNullable<EvalCandidate['diff']> {
  const collected = collectDiff(workspacePath, baselineCommit);
  return {
    filesChanged: collected.filesChanged,
    insertions: collected.insertions,
    deletions: collected.deletions,
    truncated: false,
  };
}

/** 按 `diffBudgetBytes` 裁剪后的改动正文：完整跑一行与重新评分共用同一个算法 */
function clippedDiffText(workspacePath: string, baselineCommit: string, budgetBytes: number): string {
  return truncateDiff(collectDiff(workspacePath, baselineCommit).text, budgetBytes).text;
}

/**
 * 评分阶段的执行骨架（**无界**，用户口径「评分不限轮次和时间」）。
 * 两条通路（智能体 / 文本 API）共用它——分开写必然在某一处漏掉记账或污染对照。
 *
 * 它现在做四件事：
 *   ① **迟到事件闸门**：本函数一落定就 `settled = true`，此后适配器收尾期间吐出来的事件不再落盘
 *      （它们会把「已结束」的日志拖长）。`events.ts` 的写入是无条件的，闸门只能设在这里。
 *   ② **用户终止的归因**：适配器 / HTTP 客户端只会报「被中止」（`signal` 不带原因），
 *      只有本层的 `userAborted` 记账能把它翻成 `AGENT_CANCELED`。没有「外层兜底超时」这一支 ⇒ 能到这里的中止**只可能**是用户点的终止。
 *   ③ **污染对照**（智能体通路专有）：评分前后的改动摘要必须一致，不一致就落一条
 *      带 `[ERROR]` 前缀的候选日志——**拿到分就判失败**（`AGENT_FAILED` + `stage: 'judge'`），
 *      没拿到分则只留痕（真因优先）。「查看改动」抽屉是按需现算的，评审者动过工作区就不再是候选的产出。
 *   ④ **终止 race**（`ctx.terminalReached`）：`Promise.race([attempt, terminalReached])`，终止那一支赢就
 *      **不改状态**（这一分不落快照），在途结果回来后只落一条 `[已终止的尝试]` log + 一条 `score` 事件。
 *
 * `label` 是点名那一段（评分智能体 / 评分模型（文本 API））；`beforeSummary` 由调用方在
 * **进入本函数之前**算好（完整跑一行用第 6 步那一份、重新评分现算）：那一步自己会抛
 * （工作区被删 / git 不可用），而它抛在 `try` 之外时就没有 `finally` 能做对照了。
 */
/**
 * 评分阶段的三个外发出口（与候选阶段 `agentProvider.run` 的 `onEvent` / `onMessage` / `onSubagent`
 * 同形）：三条都受**同一道迟到闸门**约束，也都落在**评分自己那条流**里（与执行日志分开）。
 */
interface JudgeSinks {
  onEvent: (event: AgentEvent) => void;
  onMessage: (message: AgentMessage) => void;
  onSubagent: (record: SubagentRecord) => void;
}

async function judgeStageAttempt(input: {
  ctx: JudgeStageContext;
  label: string;
  /** 真正去拿这一次分：智能体通路启动评审者，文本通路调一次文本 API（signal 都由 ctx 那一把提供）。
   *  `sink` 的三个出口都**受 settled 闸门约束**（见下面 forward*）：智能体通路把它们接到
   *  `onEvent` / `onMessage` / `onSubagent` 上，文本通路没有内容可转、整个忽略。 */
  attempt: (sink: JudgeSinks) => Promise<ScoreResult>;
  /** 污染对照的「评分前」那一份摘要；不传 / null = 不做对照（文本通路） */
  beforeSummary?: NonNullable<EvalCandidate['diff']> | null;
  /** 智能体名（只有智能体通路有）：只进服务端日志，便于从一堆失败里认出是哪一家 */
  agentKind?: AgentKind;
}): Promise<ScoreResult> {
  const { ctx } = input;
  const key = candidateKey(ctx.runId, ctx.candidateId);

  // 污染对照：评分前后的改动摘要必须一致。不一致说明评审者动了工作区，而
  // 「查看改动」抽屉是按需现算的 ⇒ 它显示的不再是候选的产出。
  // 用户裁决：**拿到分时该候选失败**——那一份分建立在一个被改过的现场上，
  // 不自动回滚（没有干净基线可退），但也不许当作正常分数收下；拿不到分时只留痕（见 finally）。
  const before = input.beforeSummary ?? null;

  /** 迟到事件闸门（两道）：本函数自身落定之后，以及**行已被判定终态**之后（用户终止会让后者先发生，
   *  而适配器的 `run()` 可能还在飞——见 `settledCandidates` 的注释）。 */
  let settled = false;
  /** 闸门的唯一判据：三条出口（事件 / 消息 / 子任务）共用它，免得三处各写一遍条件而漏掉一条 */
  const gateOpen = (): boolean => !settled && !isCandidateSettled(ctx.runId, ctx.candidateId);
  /**
   * 评审者的事件（`log` / `usage` / `vendor-system` / `error`）→ **评分自己的事件流**
   * （`judge-events.jsonl`）。候选级那条流因此只讲候选发生了什么；编排层自己的留痕
   * （降级、终止、失败归因）仍走 `publishCandidateEvent`——判据是**产出者**，不是事件类型。
   */
  const forward = (event: AgentEvent): void => {
    if (!gateOpen()) return;
    publishJudgeEvent(ctx.runId, ctx.candidateId, event);
  };
  /**
   * 评审者的内容消息：与候选阶段**同一套分叉**（快照落盘、增量只广播），只是落在评分那条流
   * （`judge-messages.jsonl`）。**刻意不记 `streamingDelta`**：那一格是**候选**的流式观测
   * （`EvalCandidate.streamingDelta` 回答「候选到底有没有在打字」），把评审者的帧数写进去就是答非所问。
   */
  const forwardMessage = (message: AgentMessage): void => {
    if (!gateOpen()) return;
    if (message.chunk === 'delta') {
      broadcastJudgeMessage(ctx.runId, ctx.candidateId, message);
      return;
    }
    publishJudgeMessage(ctx.runId, ctx.candidateId, message);
  };
  /** 评审者自己派发的子任务行（同一道闸门、同一条评分流） */
  const forwardSubagent = (record: SubagentRecord): void => {
    if (!gateOpen()) return;
    publishJudgeSubagentRecord(ctx.runId, ctx.candidateId, record);
  };

  /** 这一次拿到分了吗：污染判定据此决定「升级为失败」还是「只留痕」（见 finally） */
  let scored: ScoreResult | null = null;
  try {
    /**
     * 等这一次评分，**同时等「行落终态」**：评分阶段只有裸 `await` 时，适配器不响应
     * abort 会让用户点了「终止」也收不了场（行已同步落 `canceled`，任务却一直挂着 ⇒ `runCandidate` 的 finally
     * 不执行、`candidateAborts` 记账不清、`drainRunningTasks` 空转）。宽限为 **0**：这一分反正落不了快照
     * （行已是终态，用户意图优先），没必要为交卷多等（与候选阶段的 `TERMINATION_GRACE_MS` 5 秒不同）。
     */
    const attempt = input.attempt({ onEvent: forward, onMessage: forwardMessage, onSubagent: forwardSubagent });
    // 先挂一个 catch：race 输了之后它仍在飞（适配器可能永远不交卷），而裸的孤儿 promise 一旦 reject
    // 就是 unhandledRejection（Node 默认 `--unhandled-rejections=throw`，能打崩进程）——
    // 与候选阶段那句 `runPromise.catch(() => {})` 同一条理由
    attempt.catch(() => {});
    const first = await Promise.race([attempt.then(() => 'done' as const), ctx.terminalReached]);
    /**
     * 终态优先：这个候选已经落了终态（用户终止），这一分**不落快照**——但**证据不能凭空消失**：
     * 口径是「在途任务稍后回来看到终态就只记日志、不改状态」，这里保留的就是那条日志。
     * 宽限为 0 之后调用方那条终态复检（`runCandidateAttempt` / `rescoreAttempt` 的 `afterJudging`）已经等不到
     * 交卷了，这份证据只能在这里产出（落点：不改状态 + 只记日志，两者缺一不可）。
     * 末尾那个 `.catch` 管两件事：这个 `.then` 自己抛（事件写不进去——这一轮可能已被删、目录已回收），
     * 以及 `attempt` 最终 reject（经 `.then` 转发过来）——两件都不该影响本函数即将抛出的终止归因。
     */
    if (first === 'terminal') {
      attempt
        .then((late) => {
          /**
           * **先留来源标识，再发那条分**：这一笔续作跑的时候，行任务早已收尾——
           * `clearCandidateRuntime` 释放了 `candidateAborts`，用户甚至可能已经点了「重新执行 / 重新评分」。
           * 于是这条孤儿的 `score` 会**夹在新一轮的事件之间**（行任务不再等评分返回才结束），
           * 在「事件日志是唯一真相源」下会被误读成**新一轮的分数**。紧邻在它前面的一条带标记 log
           * 就是它的来源：读日志的人一眼能看出「这条分属于上一次已被终止的尝试，没写进行里」。
           */
          publishCandidateEvent(ctx.runId, ctx.candidateId, {
            type: 'log',
            stream: 'stderr',
            text: `[已终止的尝试] 这一次${input.label}在终止之后才交回结果：分数未写入该候选，以下这一条仅为证据`,
          });
          publishCandidateEvent(ctx.runId, ctx.candidateId, { type: 'score', score: late });
          log.warn('行已被终止，评分结果只记入事件日志', { runId: ctx.runId, candidateId: ctx.candidateId, label: input.label });
        })
        .catch(() => {});
      throw new JudgeAgentError('AGENT_CANCELED', `${input.label}已被终止`);
    }
    // 'done' 那一支重取一次：此刻它已解决，不会二次等待（也让 `scored` 的赋值留在原来的位置上）
    scored = await attempt;
    return scored;
  } catch (error) {
    // 停止归因**只按本层记账**（`signal` 不带原因）：判据是 `signal.aborted`（不是错误类型）——
    // 停止只可能来自我们交出去的那把 signal，而它在中止路径上抛出的形状因运行时/阶段而异
    // （适配器归一化后的 AGENT_CANCELED、undici 的 AbortError、我们自己在 fetchFailure 里折的
    // ServiceError），按错误类型判必然漏一种。
    // 这里**只有**用户终止这一种可能：没有外层兜底超时，也没有单个候选超时。
    if (ctx.controller.signal.aborted && userAborted.has(key)) {
      throw new JudgeAgentError('AGENT_CANCELED', `${input.label}已被终止`);
    }
    throw error;
  } finally {
    // 先闸住迟到事件：这段 finally 之后调用方立刻要写终态
    settled = true;
    if (before !== null) {
      /**
       * 对照本身失败（工作区被删、git 不可用）不该顶替评分结论 ⇒ 只记 WARN。
       * **它必须与「发现污染」分开**：下面的升级是 `throw`，被这里的 catch 兜住就永远不会生效。
       */
      let after: NonNullable<EvalCandidate['diff']> | null = null;
      try {
        after = diffSummaryOf(ctx.workspacePath, ctx.baselineCommit);
      } catch (error) {
        // 对照失败（工作区被删、git 不可用）不该顶替评分本身的结论，只记 WARN
        log.warn('评分后的改动对照失败（不影响本次结论）', {
          runId: ctx.runId,
          candidateId: ctx.candidateId,
          reason: toServiceError(error).message,
        });
      }
      if (after !== null && diffChanged(before, after)) {
        const detail =
          `（评分前 ${before.filesChanged} 个文件 +${before.insertions} −${before.deletions}，`
          + `评分后 ${after.filesChanged} 个文件 +${after.insertions} −${after.deletions}）`;
        const message =
          `${input.label}执行期间改动了工作区${detail}：评审者只能读，改动会让「变更详情」抽屉显示的不再是候选的产出`;
        publishCandidateEvent(ctx.runId, ctx.candidateId, { type: 'log', stream: 'stderr', text: `[ERROR] ${message}` });
        /**
         * **有分才算污染**：拿到分说明评审者跑完了，那一份分建立在一个它自己改过的现场上——不可信，
         * 直接判这一次失败（上层的 `catch` 把它折成候选的 `failed` + `stage: 'judge'`）。
         * 拿不到分时不抛：那种情况下的第一归因是**它为什么没跑完**（认证失败 / 网络 / 被终止），
         * 拿污染顶掉它等于把真因换成一句副作用描述。
         */
        if (scored !== null) throw new JudgeAgentError('AGENT_FAILED', message);
      }
    }
  }
}

/** 两次改动摘要是否不同（只看三格：文件数、增、删）——评分前后对照的唯一判据 */
function diffChanged(before: NonNullable<EvalCandidate['diff']>, after: NonNullable<EvalCandidate['diff']>): boolean {
  return (
    after.filesChanged !== before.filesChanged ||
    after.insertions !== before.insertions ||
    after.deletions !== before.deletions
  );
}

/**
 * 评分前的档位校验（**第二道门**）：把 `settings.defaultJudge.effort` 交给
 * `requireJudgeEffort` 判一次，越域 / 空串当场抛 CONFLICT + 指向评分配置。
 *
 * 为什么在编排层也要有（生成 / 识别那条通路另有自己的一道）：`effort` 的 schema 守卫只作用于走 schema
 * 的**写下侧**，而 `loadConfig()` 刻意不做校验 ⇒ 手改 `config.json` 写进的档位、或换掉评分智能体之后
 * 留下的悬空档位会一路到消费方。不拦就要跑到 dsh 的 `UNSUPPORTED_REASONING_EFFORT` 才失败。
 *
 * 三处刻意的口径：
 *   · `config` 由调用方传进来（`runJudgeStage` 手里那份快照）：找模型记录用的就是**同一份**快照里的
 *     同一对 id，不必再读一次盘；
 *   · 模型记录查不到就**跳过**——那一支由 `resolveJudgeRoute()` 负责报错（两者的查找判据逐字相同，
 *     故这道门永远不会顶掉路由那句更准的中文原因）；
 *   · 两个分支**各调一次**，因为「评分智能体域」依分支而异：文本通路压根不用智能体，故按设置里
 *     那一格判（与设置页给出候选档位时用的是同一条口径），智能体通路则用它自己那个已校验过的 kind。
 */
function requireConfiguredJudgeEffort(
  config: ReturnType<typeof loadConfig>,
  effort: string | undefined,
  agentKind: AgentKind | null,
): void {
  const pair = config.settings.defaultJudge;
  const model = config.providers
    .find((item) => item.id === pair?.providerId)
    ?.models.find((item) => item.id === pair?.modelId);
  if (model === undefined) return;
  requireJudgeEffort({ effort, model, agentKind });
}

/**
 * 评分阶段：解析尺子 → 按 `run.useAgentJudge` 选通路 → 出分。
 * 尺子只有**一个**来源：设置页「评分配置」的全局默认评分模型（`resolveJudgeRoute()`，无参）；
 * 「这一分是哪把尺子打的」也取自**同一份配置快照**（两次同步读之间没有 `await`，等于同一瞬间的快照）。
 * 变的一直只是谁去驱动那把尺子。用例上不再有评分模型覆盖：`judgeProviderId` 与 `route`
 * 来自同一个 `defaultJudge`，不存在「优先级表达式两处恒等」那条接缝。
 *
 * **两条通路都走 `judgeStageAttempt`**：文本通路必须与智能体通路共用同一套记账（`userAborted`）
 * 与同一套终态映射（`settleAgentJudgeStop`），否则「终止」按了只是把状态同步改成 `canceled`、
 * 调用照旧在飞。
 *
 * 抛出的两类错误由调用方分别处置：`ServiceError`（配置缺失 / 解析失败）→ `settleFailed`；
 * `JudgeAgentError`（评分阶段的终止 / 失败，两条通路共用）→ `settleAgentJudgeStop`。
 * **绝不把 `AGENT_*` 折成 `ServiceError`**：它们不是 contracts 的 `ErrorCode`。
 */
async function runJudgeStage(ctx: JudgeStageContext): Promise<ScoreResult> {
  setCandidateStatus(ctx.runId, ctx.candidateId, 'judging');

  // 兜底守卫：评分表为空（满分 0）时这个候选**没法评**。`RubricSchema` 刻意不设 `.min(1)`
  // （空表是新建用例的真实初态），而空表**是一张合法的 `Rubric`**：用例的写入路径由 `assertStorable`
  // 拦住，但读侧只拒过不了 schema 的形状（见 `asUsableRubric`），于是一张手改 `config.json` 留下的空表
  // 照样能被 `getCase` 读出来、被 `createRun` 原样快照进 `run.json`——这条守卫就是为它准备的。
  // 放它走下去的话 `maxScore` 会是 0，而契约要求它为正，于是抛出一句「本不该发生」的 INTERNAL；
  // 这里把它变成一个能讲清楚的状态，且**评分器一次都不调用**（没有表就没有判定依据）。
  //
  // 文案为什么必须点名「快照」与「新建一轮评测」：判据读的是 `ctx.run.rubric`——**创建这一轮时**
  // 拍下的那份快照。于是「去用例里补上评分项」对用空表建出来的这一轮**不成立**：用户照做之后，
  // `开始` / `重新执行` / `重新评分` 会再次撞上同一条守卫（快照还是那张空表），
  // 唯一解得开这个状态的动作是**新建一轮评测**（那时才会重新拍一张非空快照）。
  // 一句话里三件事缺一不可：这是**这一轮**用的表、它**创建时已快照**（改用例不影响它）、出路是**新建**。
  if (rubricMaxScore(ctx.run.rubric) <= 0) {
    throw new ServiceError(
      'CONFLICT',
      '这一轮用的评分标准项是空的，无法评分：这一轮的评分表在创建时就已快照，改用例不会影响它——请在用例里补上评分项后新建一轮评测',
    );
  }

  const config = loadConfig();
  const route = resolveJudgeRoute();
  // 强度与尺子同源（同一份 `defaultJudge`；这两次读之间没有 await，等于同一瞬间的快照）。
  // 走 `resolveJudgeEffort()` 而不是从上面的 `config` 里现取：那是**唯一读点**，
  // 多一处直读就多一处会漂移的地方。校验（第二道门）紧挨着读点，但落在**各分支**里——
  // 「评分智能体域」那一格依分支而异（见 `requireConfiguredJudgeEffort`），且必须在**花掉任何一次
  // 上游调用之前**判掉：越域档位是配置问题，不该等到 dsh 的 `UNSUPPORTED_REASONING_EFFORT` 才现形。
  const judgeEffort = resolveJudgeEffort();
  // 冗余快照的同一理由：这一分是哪把尺子打的必须留在候选上。取值与上面 `resolveJudgeRoute`
  // 内部的 `providerId` 是同一个来源（同一份 `config` 快照里的 `defaultJudge`），不再有两处表达式要对齐。
  const judgeProviderId = config.settings.defaultJudge?.providerId ?? '';

  /**
   * 执行过程记录证据：`EvalRun.includeSteps` 快照门控 → events.jsonl raw 原文 →
   * codex 按注册表元数据补 messages.jsonl → 按 `diffBudgetBytes` 逐行截断。
   * 在选通路**之前**组装一次，两条通路共用同一份产物——文本通路（judgeCandidate）拿
   * `content` 拼 text 块，智能体通路（judgeCandidateByAgent）拿 `absolutePath` 写提示词；
   * 同一份输入里结构修复的多轮重发也不再重读盘（截断结果一致）。
   */
  const processEvidence = assembleProcessEvidence({
    workspaceBase: ctx.run.workspaceBase,
    runId: ctx.runId,
    candidateId: ctx.candidateId,
    includeSteps: ctx.run.includeSteps,
    agentKind: ctx.agentKind,
    budgetBytes: config.settings.diffBudgetBytes,
  });

  if (!ctx.run.useAgentJudge) {
    // 文本通路没有智能体驱动它，故「评分智能体域」按设置里那一格判：与设置页给出候选档位时同一条口径
    // （这一格没配、或是个枚举之外的坏值时，`requireJudgeEffort` 自己取规范五档）
    requireConfiguredJudgeEffort(config, judgeEffort, config.settings.defaultJudgeAgent ?? null);
    return judgeStageAttempt({
      ctx,
      label: '评分模型（文本 API）',
      attempt: () =>
        judgeCandidate({
          // 尺子是**这一轮的快照**（`run.rubric`），不是用例现取的那一份：改了用例的评分表之后重评，
          // 用的仍应是当初那把尺子，历史分数的满分也仍与它自己自洽
          rubric: ctx.run.rubric,
          diffText: ctx.diffText ?? clippedDiffText(ctx.workspacePath, ctx.baselineCommit, config.settings.diffBudgetBytes),
          taskPrompt: ctx.testCase.taskPrompt,
          route,
          judgeProviderId,
          // 「包含步骤」的执行过程证据（快照门控 + 截断已在进入评分前完成；文本通路按此拼 text 块）
          processEvidence,
          // 强度按需带（没配就一个键都不出现）：与候选执行同一条口径——**请求参数**由两条通路
          // 各自递下去，不在 `route` 上（那是连接事实）。记账在评分器里做（`finalizeScore`）
          ...(judgeEffort === undefined ? {} : { judgeEffort }),
          // 文本通路的停止信号：它与智能体通路共用编排层那一把控制器，
          // 于是「终止」真的能切断这次调用（没有外层兜底给它上界）。
          signal: ctx.controller.signal,
          // 结构检查不合格 ⇒ judgeCandidate 会回问模型（多轮修复）。每一轮都写进该候选日志：
          // 「为什么这个候选多花了一次请求的时间」必须能从日志抽屉里看出来（静默重试不可接受）。
          onProgress: (progress) => {
            publishCandidateEvent(ctx.runId, ctx.candidateId, {
              type: 'log',
              stream: 'stderr',
              text: `[评分] 第 ${progress.round} 步返回未通过结构检查：${progress.message}；已把该原因回问评分模型，重新请求评分结果`,
            });
          },
          // 「一次新的候选尝试」的接缝（生产代码里是 no-op）：夹具靠它知道 attempt 的边界，
          // 从而能分别造出「这一次尝试里评分第一次失败、第二次成功」与「跨尝试重跑之后成功」
          onAttemptStart: () => {},
        }),
    });
  }

  const kind = requireJudgeAgent({ defaultJudgeAgent: config.settings.defaultJudgeAgent, route });
  // 档位校验放在 `requireJudgeAgent` **之后**：那一格是坏值时，先由它给出「默认评分智能体不是可用的
  // 智能体」这句准确的中文原因，而不是被这里按「未配智能体」的域去报一个档位问题（归因会指错方向）
  requireConfiguredJudgeEffort(config, judgeEffort, kind);
  // 在进入执行骨架**之前**把评分智能体的配置目录建出来：
  // 建目录失败（磁盘满 / 目录形状非法）该是一次普通的 `failed`，不该混进「评审者本身失败」那条路。
  const judgeHome = ensureCandidateJudgeHome(ctx.run.workspaceBase, ctx.runId, ctx.candidateId);
  // 设置页那张表里禁用的条目在这里被滤掉：评分与候选执行带的是**同一批启用的头**，
  // 否则同一个网关、两处换身份（被禁用的一条只在一路跟出去）。
  const judgeRequestHeaders = enabledCustomHeaders(config.settings.customHeaders ?? {});
  const score = await judgeStageAttempt({
    ctx,
    label: '评分智能体',
    agentKind: kind,
    // 第 6 步已经算过一份（`ctx.diffSummary`）；重新评分没有它，现算一份（对照不能省）
    beforeSummary: ctx.diffSummary ?? diffSummaryOf(ctx.workspacePath, ctx.baselineCommit),
    attempt: (sink) =>
      judgeCandidateByAgent({
        kind,
        cwd: ctx.workspacePath,
        configHome: judgeHome,
        route,
        baselineCommit: ctx.baselineCommit,
        // 与文本通路同一份快照、同一个表达式（两条通路必须是同一把尺子）
        rubric: ctx.run.rubric,
        taskPrompt: ctx.testCase.taskPrompt,
        signal: ctx.controller.signal,
        judgeProviderId,
        // 「包含步骤」的执行过程证据（与文本通路同一份产物；智能体通路按 absolutePath 写提示词）
        processEvidence,
        // 与文本通路同一格、同一份快照（两条通路的要求强度必须是同一个值，否则分数不可比）
        ...(judgeEffort === undefined ? {} : { judgeEffort }),
        // 自定义请求头：与候选执行读的是**同一张表**（同一个网关，两处带上不同的头就等于换了个身份）。
        // 空集不给键，口径与候选那一路逐字相同；禁用条目不进 `requestHeaders`。
        ...(Object.keys(judgeRequestHeaders).length === 0 ? {} : { requestHeaders: judgeRequestHeaders }),
        // 重试次数：与候选执行、用例同步同一个设置读点（「同一份配置、两套重试次数」是不允许的）
        ...(config.settings.modelRetries === undefined ? {} : { modelRetries: config.settings.modelRetries }),
        // 总是表达「我想要 schema」：能不能给由适配器按能力决定，降级会经 applied 报回来
        outputSchema: JUDGE_OUTPUT_JSON_SCHEMA,
        // 三条出口一起接上：评审者的事件、消息、子任务行都落**评分自己那条流**，
        // 执行日志那条只讲候选做了什么
        onEvent: sink.onEvent,
        onMessage: sink.onMessage,
        onSubagent: sink.onSubagent,
      }),
  });
  /**
   * 通道留痕。判据来自**结果**（`applied.structuredOutput`）而不来自注册表：包外不预读任何能力表，
   * 「这一次有没有走原生 schema 通道」由**适配器**按本次运行如实上报，编排层只负责把那个结论留在
   * 这个候选的日志上。
   *
   * 为什么必须在**拿到分之后**才留痕：判据本身来自这一次运行的结果，跑之前无从得知。
   * 为什么留痕不能省：没有原生通道是允许的，**静默**才是问题——「这一分由厂商按 schema 保证形状」
   * 与「这一分靠提示词约束 + 自校验 + 修正轮兜住」在分数与界面上长得一模一样，横向比较时
   * （同一批用例、改过评分配置前后、重评过的候选）必须能从这个候选的日志里读出这个差别。
   */
  if (score.structuredOutput === false) {
    publishCandidateEvent(ctx.runId, ctx.candidateId, {
      type: 'log',
      stream: 'stderr',
      text:
        `[评分] ${AGENT_LABELS[kind]} 这一次没有走原生 schema 通道：`
        + '输出约束由提示词交代，适配器另做一次自校验与最多两轮同会话修正；仍不合格时按答复不可解析处置',
    });
  }
  return score;
}

/**
 * 把评分阶段的停止 / 失败折成行终态。**两条通路共用**：
 * 名字里的「Agent」来自入参类型（携带归因码的 `JudgeAgentError`），
 * 而两条通路的终态口径必须**逐字一致**——否则两条通路同一件事在界面上长得不一样。
 * 映射是**规定动作**，不是随手兜底：
 *   · `AGENT_CANCELED` → `canceled`（用户意图优先，与候选 agent 阶段同一口径）；
 *   · `AGENT_TIMED_OUT` → `timed-out`：**生产者是骨架的看门狗**（两级静止上限，候选与评分两个阶段
 *     都缺省常亮）——评分阶段同样会被它收掉；上游自己报这个码时走的也是这一支。归因码是
 *     `JudgeAgentError` 类型的一部分（`judgeCandidateByAgent` 会把适配器给出的 `result.error.code`
 *     原样转出来），且磁盘上的历史行还带着 `timed-out`——删掉这一支会让历史数据的读侧缺少对应映射；
 *   · 其余（`AGENT_FAILED` / `AGENT_LOAD_FAILED` / `AUTH_FAILED` / `RATE_LIMITED`）→ `failed`，
 *     `error.code` **原样保留 agents 的归因码**（`EvalCandidate.error.code` 是自由字符串，正是为它留的）。
 *
 * 注意**停止这一侧只有第一臂**：评分阶段的「停下来」只可能是用户点的「终止」——没有外层兜底超时，
 * `judgeStageAttempt` 的 catch 里只剩 `userAborted` 一条记账。
 *
 * 失败留一条 WARN（AGENTS.md 的日志表）。为什么不只靠上面那条行事件：事件日志是**候选级**的，
 * 而运维看的是服务端日志——评分阶段反复失败如果只在抽屉里，排障时没有任何线索。
 *
 * 落终态时**一律带 `stage: 'judge'`**：这一路的失败全部发生在评分那一段，而两段失败落的
 * 候选状态与归因码可以逐字相同（候选超时与评分超时都是 `timed-out` + `AGENT_TIMED_OUT`）——少了这一笔，
 * 事后复盘时读不出「刚才坏的是哪一段」。**它不参与任何按钮判定**（两个「重跑」按钮
 * 的判据都不读 `error` / `error.stage`）：这一格是事实记录，不是控制流。
 */
function settleAgentJudgeStop(runId: string, candidateId: string, error: JudgeAgentError): void {
  if (error.agentCode === 'AGENT_CANCELED') {
    settleStopped(runId, candidateId, { status: 'canceled', error: null, exitReason: 'canceled', stage: 'judge' });
    return;
  }
  if (error.agentCode === 'AGENT_TIMED_OUT') {
    log.warn('评分阶段超时，按超时收尾', { runId, candidateId, code: error.agentCode, message: error.message });
    settleStopped(runId, candidateId, {
      status: 'timed-out',
      error: { code: 'AGENT_TIMED_OUT', message: error.message },
      exitReason: 'timed-out',
      stage: 'judge',
    });
    return;
  }
  log.warn('评分阶段失败', { runId, candidateId, code: error.agentCode, message: error.message });
  settleStopped(runId, candidateId, {
    status: 'failed',
    error: { code: error.agentCode, message: error.message },
    exitReason: 'error',
    stage: 'judge',
  });
}

/**
 * 终止类结果的判定结果（也是 `runCandidateAttempt` 交回给 `runCandidate` 的失败面：
 * 候选阶段的 `failed` 与评分阶段的 `failed` 都以它出门，自动重试据此判定）。
 *
 * `stage` 是**这一笔失败发生在哪一段**，会随快照落进 `EvalCandidate.error.stage`：
 * 两段的失败落的候选状态与归因码可以逐字相同，从终态本身读不出「是哪一段坏了」。
 * 它今天只用于**叙述与排障**（曾有版本靠它决定给「重新执行」还是「重新评分」，那次判定已取消）。
 * 两条产出路径各自给值：`classifyStop` 恒为 `agent`（它只在候选阶段被调用），
 * `settleAgentJudgeStop` 恒为 `judge`。
 */
interface CandidateOutcome {
  status: 'canceled' | 'timed-out' | 'failed';
  error: EvalCandidate['error'];
  exitReason: string;
  /** 失败发生在哪一段（`canceled` 没有 error，这一格只为 `failed` / `timed-out` 服务） */
  stage: CandidateFailureStage;
}

/**
 * 判定终止类结果（只认「用户终止」这一条）：
 *   用户终止 → `canceled`；适配器违约（`run()` 抛了）→ `failed`；适配器自报的 `exitReason` 照它的来。
 * 返回 null 表示「正常完成」，交给评分阶段。
 *
 * 没有「外层兜底超时」这一档：一行既不正常完成、又没被用户终止，只可能是适配器自己收场（失败或违约）。
 * `result === null && agentError === null` 现在**不可达**（`Promise.race` 的另一条腿已经删掉，
 * 唯一的 `null` 来源是适配器违约时 `agentError` 非空）——留着它是纵深防御：真出现时按 `failed`
 * 归因，绝不再冒充「超时」（那个方向会让人去调一个已经不存在的超时设置）。
 * 「适配器抛了、但同时也被用户终止」由第一候选的 userAborted 覆盖：用户意图优先。
 */
function classifyStop(input: {
  userAborted: boolean;
  result: AgentRunResult | null;
  agentError: ServiceError | null;
}): CandidateOutcome | null {
  if (input.userAborted) return { status: 'canceled', error: null, exitReason: 'canceled', stage: 'agent' };
  // 适配器违约（契约说 run() 返回 ok:false，不抛）：它比「没拿到结果」更具体，优先归因
  if (input.agentError !== null) {
    return {
      status: 'failed',
      error: {
        code: input.agentError.code,
        message: input.agentError.message,
        ...(input.agentError.stack === undefined ? {} : { stack: input.agentError.stack }),
      },
      exitReason: 'error',
      stage: 'agent',
    };
  }
  if (input.result === null) {
    // 不可达的纵深防御（见函数头）：没有内层/外层超时了，唯一的 null 来源是上面的违约分支
    return {
      status: 'failed',
      error: { code: 'AGENT_FAILED', message: '智能体既没有返回结果、也没有报错（适配器违约）' },
      exitReason: 'error',
      stage: 'agent',
    };
  }
  const { result } = input;
  if (result.exitReason === 'canceled') {
    return { status: 'canceled', error: null, exitReason: 'canceled', stage: 'agent' };
  }
  if (result.exitReason === 'timed-out') {
    // 生产者是**骨架的看门狗**（静止超时）：照它给出的原文落地——是哪一级（空闲 / 单次模型往返）、
    // 上限多少秒都在那句话里，本层不另编一句概括（编了就把排障线索丢了）。
    // `error` 缺席只可能是适配器违约，那时给一句中性说明，不冒充具体原因。
    const detail = result.error;
    return {
      status: 'timed-out',
      error:
        detail === undefined
          ? { code: 'AGENT_TIMED_OUT', message: '该候选静止超时（未给出具体原因）' }
          : {
            code: detail.code,
            message: detail.message,
            ...(detail.stack === undefined ? {} : { stack: detail.stack }),
          },
      exitReason: 'timed-out',
      stage: 'agent',
    };
  }
  if (!result.ok || result.exitReason === 'error') {
    // 适配器违约（ok:false 却没给 error）也要给出可读归因，不能让界面显示空白原因
    const detail = result.error;
    return {
      status: 'failed',
      error:
        detail === undefined
          ? { code: 'AGENT_FAILED', message: '智能体执行的失败（适配器未给出原因）' }
          : { code: detail.code, message: detail.message, ...(detail.stack === undefined ? {} : { stack: detail.stack }) },
      exitReason: 'error',
      stage: 'agent',
    };
  }
  return null;
}

/**
 * 清掉这个候选的在途状态：控制器、「终止原因」的记账与「落终态的唤醒器」，避免长驻进程里累积。
 *
 * 三个条目是**同一条生命周期**（一次行任务：从控制器登记到任务收尾），所以同处清理。
 * 调用点**四处**：
 *   · 清理：`runCandidate` 的 finally（完整跑一行：候选 + 评分）与 `rescoreCandidate` 任务自己的 finally（重评）；
 *   · **入口区回退**另有两处（`retryCandidate` / `rescoreCandidate` 的 entry `catch`）：那三步（落状态 → 起任务）
 *     中途抛时任务压根没起来，抹掉痕迹＝「什么都没发生」——对唤醒器同样成立（那两处还没有人登记过它，
 *     删的是空条目，幂等无副作用）。
 *
 * `terminalWaiters` 为什么也在这里：它若挂在候选阶段那个 `Promise.race` 的 finally 上，候选跑完
 * **评分才刚开始**（`runCandidateAttempt` 第 7 步）——评分阶段拿到的那个 `terminalReached` 就成了
 * 一条没人唤醒的 promise：适配器在评分阶段不理 abort 时，用户终止后这个候选照样收不了场。
 * 唤醒器必须活到**整次行任务**结束，而这里正是那个边界。
 *
 * ⚠️ **清理点必须在这里，别挪回行任务中途**：唤醒器一被提前摘掉，评分阶段手上那条 `terminalReached`
 * 就是**死 promise**——race 永远不会被「终止」赢下，用户按了终止这个候选仍挂在评分调用上。
 * `runCandidateAttempt` 与 `rescoreAttempt` 两处同理。
 */
function clearCandidateRuntime(runId: string, candidateId: string): void {
  const key = candidateKey(runId, candidateId);
  candidateAborts.delete(key);
  userAborted.delete(key);
  terminalWaiters.delete(key);
}

/**
 * 落一个终止类终态。**终态优先**：abortRun / abortCandidate 是同步落库的，在途任务稍后带着
 * 终止结果回来时不能再写一次状态（用户明明按了终止，几秒后状态跳回 timed-out 是最难解释的候选为）。
 *
 * 失败（`failed`）时与 `settleFailed` 同口径补发一条 `error` 事件：事件日志是唯一真相源，
 * 「这一类失败有 error、那一类没有」会让日志抽屉里缺掉原因——适配器违约与 `ok:false` 都属这一类。
 * 顺序也与 `settleFailed` 一致：error 先于终态 status，`end` 收尾。
 *
 * 落库时把 `outcome.stage` 拼进 `error.stage`：`canceled` 没有 error，其余两种终态
 * 都带上「失败发生在哪一段」——它是排障时最常问的那个问题的事实记录（不参与任何按钮判定）。
 */
/**
 * 归因之外**补一句本产品的处置建议**。
 *
 * 为什么落在编排层：`@aieval/agents` 是**业务无关**的适配层，它只该说技术事实
 * （「密钥无效或无权访问（host）」「上游限流（host）」）；「去哪儿改、按哪个按钮」是本产品的知识
 * （设置页在哪、执行模式能不能切成串行）。这两句以前写在适配器的文案里——等于让适配层替产品说话，
 * 而这个包本来就该能被换一处复用。
 *
 * 判据**只看归因码**、不认识的一律原样返回：它因此不会与厂商文案耦合，也不需要在适配器里
 * 留一个「这句话该不该带建议」的开关。
 */
function withProductHint(code: string, message: string): string {
  if (code === 'AUTH_FAILED') return `${message}；请到「设置 → 模型供应商」核对该供应商的密钥`;
  if (code === 'RATE_LIMITED') return `${message}；可把本评测的执行模式改为串行以减少并发`;
  return message;
}

function settleStopped(runId: string, candidateId: string, outcome: CandidateOutcome): void {
  const { candidate } = requireCandidate(runId, candidateId);
  if (TERMINAL_CANDIDATE_STATUSES.includes(candidate.status)) {
    log.debug('行已被同步终止，执行侧不再改状态', { runId, candidateId, status: candidate.status });
    return;
  }
  // 带建议的文案**算一次用两处**（日志与快照）：两处各拼一遍必然漂移，
  // 而漂移的表现是「抽屉里说去设置页、候选卡片上没说」
  const error = outcome.error === null
    ? null
    : {
      ...outcome.error,
      message: withProductHint(outcome.error.code, outcome.error.message),
      stage: outcome.stage,
    };
  if (outcome.status === 'failed' && error !== null) {
    publishCandidateEvent(runId, candidateId, {
      type: 'error',
      message: `${error.code}：${error.message}`,
      ...(error.stack === undefined ? {} : { stack: error.stack }),
    });
  }
  // 只有真的有 error 时才落 stage：`canceled` 的 error 是 null，多挂一个「失败阶段」是假语义
  setCandidateStatus(runId, candidateId, outcome.status, { error });
  publishCandidateEvent(runId, candidateId, { type: 'end', exitReason: outcome.exitReason });
}

/**
 * 把一行落成 `failed`（终态优先，理由同 settleStopped）。
 *
 * `stage` 由**调用方显式给出**：这一条路接收的是抛出来的 `ServiceError`，
 * 而同一个错误对象既可能来自行的阶段（准备失败 / git 不可达），也可能来自评分阶段
 * （评分配置缺失 / `JUDGE_PARSE_FAILED`）。判据只有调用方知道，本函数不猜。
 */
function settleFailed(
  runId: string,
  candidateId: string,
  error: ServiceError,
  durationMs: number | null,
  stage: CandidateFailureStage,
): void {
  // 与 `settleStopped` 同一条处置：建议补一次，事件与快照共用同一份文案
  const message = withProductHint(error.code, error.message);
  publishCandidateEvent(runId, candidateId, {
    type: 'error',
    message: `${error.code}：${message}`,
    ...(error.stack === undefined ? {} : { stack: error.stack }),
  });
  const raw = rawFromContext(error.context);
  if (raw !== null) {
    // 评分解析失败时把模型原文摊进日志：日志抽屉是唯一能回答「是提示词的问题还是模型的问题」的地方
    publishCandidateEvent(runId, candidateId, { type: 'log', stream: 'stderr', text: `评分模型原始返回（截断）：\n${raw}` });
  }

  const { candidate } = requireCandidate(runId, candidateId);
  if (TERMINAL_CANDIDATE_STATUSES.includes(candidate.status)) {
    log.warn('候选已是终态，错误只记入事件日志、不改状态', { runId, candidateId, status: candidate.status, code: error.code });
    return;
  }
  setCandidateStatus(runId, candidateId, 'failed', {
    error: { code: error.code, message, ...(error.stack === undefined ? {} : { stack: error.stack }), stage },
    durationMs: candidate.durationMs ?? durationMs,
  });
  publishCandidateEvent(runId, candidateId, { type: 'end', exitReason: 'error' });
}

/**
 * 跑一行并**保证它离开在途集合**：所有失败都在这里折成终态（失败隔离在行这一级落地）。
 * 唯一可能停在非终态的情况是「连落盘都失败」（磁盘满 / 目录被删），那种情况会打 ERROR。
 *
 * **自动重试**：失败面是**瞬时**的（`shouldRetryFailedCandidate`）就在同一次调用里
 * 再跑一遍整个候选，最多 `CANDIDATE_RETRY.maxRetries` 次。
 * 为什么把重试放在这一层而不是 `startRun` 那一层（外层重试）：
 *   · 这一层的 finally 已经保证「离开在途集合」，重试循环跑在同一段生命周期里，
 *     候选的状态机不需要新增状态（仍是 `failed → preparing → running`）；
 *   · 外层重试要么自己再造一套记账，要么让 `executeRun` 的串行队列提前推进（队列在等 promise），
 *     两条都比这里复杂。
 * 与「单个评测项重新执行」的手动出口（`retryCandidate`）共用同一个执行体 `runCandidateAttempt`：
 * 自动重试是同一件事的自动版，两处各写一份必然漂移。
 *
 * **留痕落在两个地方，缺一不可**：
 *   · 该候选**事件日志**：本次尝试的过程（每次尝试开始时被 `resetEvents` 清空）；
 *   · 该候选**尝试账本**（`attempts.jsonl`，追加、永不清空）：第 N 次尝试的开始与结局——
 *     否则「已重试 5 次」在日志抽屉里一条证据都没有（症状是 `attempts = 6`，
 *     而事件日志里零条重试记录）。
 */
export async function runCandidate(runId: string, candidateId: string): Promise<void> {
  try {
    /**
     * 这一次尝试要跑哪一段：首轮永远是整个候选；重试的**单位**由上一次失败发生在哪一段决定
     * （`'judge'` ⇒ 只重跑评分段，候选产出一个字都不动）。
     */
    let scope: 'candidate' | 'judge' = 'candidate';
    for (let attempt = 0; ; attempt += 1) {
      let failure: CandidateFailure | null = null;
      let outcome: 'judged' | 'failed' | 'stopped' | 'skipped' = 'judged';
      appendAttemptRecord(runId, candidateId, { attempt: attempt + 1, phase: 'start', scope });
      try {
        // `outcome` 为 null = 这个候选已经**成功**落终态（judged）或被终止后跳过，不该再有任何动作；
        // 非 null = 它落了 failed，由下面决定要不要自动重试
        const settled = scope === 'judge' ? await judgeRetryAttempt(runId, candidateId) : await runCandidateAttempt(runId, candidateId);
        if (settled === null) {
          appendAttemptRecord(runId, candidateId, { attempt: attempt + 1, phase: 'end', outcome: candidateStatus(runId, candidateId) });
          return;
        }
        failure = candidateFailureOf(settled);
        outcome = 'failed';
      } catch (caught) {
        const serviceError = toServiceError(caught);
        /**
         * 这一笔失败发生在哪一段：`runJudgeStage` 的**第一件事**就是把状态落成
         * `judging`（评分配置缺失 / 解析失败 / 评分智能体起不来都发生在它之后），故「此刻的状态
         * 是不是 `judging`」就是这一段最便宜的判据——抛异常这条路上，阶段信息本来已经丢了。
         * 读不到快照时 `candidateStatus` 给 `skipped` ⇒ 判成 `agent`：把「不确认」归到**不给重新评分**
         * 那一侧（宁可少给一个按钮，也不给一个会跑错段的按钮，与 `canRescoreCandidate` 同一条口径）。
         */
        const stage: CandidateFailureStage = candidateStatus(runId, candidateId) === 'judging' ? 'judge' : 'agent';
        failure = { code: serviceError.code, message: serviceError.message, stage };
        outcome = 'failed';
        log.error('候选执行的失败', { runId, candidateId, code: serviceError.code, message: serviceError.message, stage });
        try {
          settleFailed(runId, candidateId, serviceError, null, stage);
        } catch (secondary) {
          appendAttemptRecord(runId, candidateId, {
            attempt: attempt + 1,
            phase: 'end',
            outcome: 'failed',
            code: serviceError.code,
            message: '落 failed 也失败（该候选可能停在非终态）',
          });
          log.error('落 failed 也失败（该候选可能停在非终态）', {
            runId,
            candidateId,
            reason: toServiceError(secondary).message,
          });
          return; // 连落盘都失败：重试只会再撞一次同一堵墙
        }
      }

      const willRetry = attempt < CANDIDATE_RETRY.maxRetries && shouldRetryFailedCandidate(runId, candidateId, failure);
      appendAttemptRecord(runId, candidateId, {
        attempt: attempt + 1,
        phase: 'end',
        outcome,
        code: failure.code,
        message: failure.message,
        ...(willRetry ? { retrying: true } : {}),
      });
      if (!willRetry) return;

      /**
       * **重试的单位**：失败在评分段 ⇒ 只重跑评分；在候选段 ⇒ 整个候选重跑。
       *
       * 为什么必须分开：候选产出在评分阶段开始时**已经是定终态的事实**（工作区、分支、diff 摘要
       * 都落好了）。为了一个评分侧的瞬时打嗝（解析失败 / 限流 / 评分智能体起不来）把候选 agent
       * 从同一基线重新生成一遍，既白花几分钟，又**换掉了被打分的对象**——两次的分不再是同一份
       * 产出打的，而界面上看不出区别。整个候选重跑留给真正的候选段失败（那一段的产出本来就不可信）。
       */
      scope = failure.stage === 'judge' ? 'judge' : 'candidate';
      const next = attempt + 1;
      // 重试要留痕：既写事件日志（用户看得到），也写服务端 WARN（运维看得到）——
      // 自动重试若静默，使用者只会看到「这个候选莫名其妙慢了三倍」
      log.warn('候选瞬时失败，准备自动重试', {
        runId,
        candidateId,
        attempt: next,
        maxRetries: CANDIDATE_RETRY.maxRetries,
        code: failure.code,
        scope,
      });
      try {
        publishCandidateEvent(runId, candidateId, {
          type: 'log',
          stream: 'stderr',
          text:
            `[编排] ${scope === 'judge' ? '评分阶段' : '该候选'}判定为瞬时失败（${failure.code}：${failure.message}），`
            + `将在 ${CANDIDATE_RETRY.delayMs} ms 后自动重试第 ${next}/${CANDIDATE_RETRY.maxRetries} 次`
            + (scope === 'judge' ? '——**只重跑评分，不重跑候选**' : '（整个候选重跑：候选与评分都会再跑一遍）'),
        });
      } catch (publishError) {
        // 事件写不进去不该挡住重试本身（与耗时心跳同一处置：日志是锦上添花，终态那一次才权威）
        log.warn('自动重试的事件写入失败（重试本身照常进行）', {
          runId,
          candidateId,
          reason: toServiceError(publishError).message,
        });
      }
      await new Promise((resolve) => setTimeout(resolve, CANDIDATE_RETRY.delayMs));
      // 重试前复检用户意图：等待期间用户按了「终止」⇒ 该候选已是终态，重试必须让位
      if (!shouldRetryFailedCandidate(runId, candidateId, failure)) return;
    }
  } finally {
    clearCandidateRuntime(runId, candidateId);
  }
}

/**
 * 自动重试里的**只重跑评分段**：候选产出、工作区、分支与 diff 摘要一个字都不动，只把那一分重算一遍。
 *
 * 与手动「重新评分」（`rescoreCandidate`）的关系：复用**同一个执行体** `rescoreAttempt`（于是两条路的评分
 * 口径、记账与中止语义逐字相同），差别只在入口——这里没有 HTTP 拒绝面，且「能不能重评」的判据
 * 用同一份 `canRescoreCandidate`（产物被清理、用例被删、工作区没就绪都判为不可重评）。
 *
 * 返回值与 `runCandidateAttempt` 同形：`null` = 这个候选已经落终态（重评成功 → `judged`，或用户中途终止 →
 * `canceled`），不必再重试；非 null = 又失败了一次，由 `runCandidate` 的循环按预算决定还要不要再来。
 * 不可重评时同样返回 `null`（**放弃重试**），但一定留痕：一条 WARN + 一条事件日志——
 * 静默放弃会让人以为「这个候选压根没重试过」。
 */
async function judgeRetryAttempt(runId: string, candidateId: string): Promise<CandidateOutcome | null> {
  const { run, candidate } = requireCandidate(runId, candidateId);
  // 用户在这中间按了「终止」：行已是终态，重试让位（与 `shouldRetryFailedCandidate` 的复检同一件事，
  // 这里再判一次是因为读快照与上一次判定之间隔着退避等待）
  if (candidate.status !== 'failed') return null;
  if (!canRescoreCandidate(candidate)) {
    const reason = '候选产出不可用（工作区未就绪 / 没有可复评的改动）';
    log.warn('评分段自动重试被放弃', { runId, candidateId, reason });
    try {
      publishCandidateEvent(runId, candidateId, {
        type: 'log',
        stream: 'stderr',
        text: `[编排] 本来要只重跑评分，但${reason}——该候选保持失败，请点「开始」重跑这个候选`,
      });
    } catch (publishError) {
      log.warn('放弃重试的事件写入失败（不影响结论）', {
        runId,
        candidateId,
        reason: toServiceError(publishError).message,
      });
    }
    return null;
  }
  const testCase = readCase(run.caseId);
  if (testCase === null) {
    log.warn('评分段自动重试被放弃：用例已删除', { runId, candidateId, caseId: run.caseId });
    return null;
  }

  const key = candidateKey(runId, candidateId);
  const controller = new AbortController();
  // 与 `runCandidateAttempt` / `rescoreCandidate` 同一把钥匙：「终止」按钮在这一段里照旧有效
  candidateAborts.set(key, controller);
  try {
    publishCandidateEvent(runId, candidateId, {
      type: 'log',
      stream: 'stdout',
      text: '[编排] 自动重试：只重跑评分段（候选产出与工作区不动）',
    });
    // 清掉上一次的失败归因与分数再算：界面停在「评分中」却还挂着旧分数会让人以为已经出分了
    // （与 `rescoreCandidate` 的入口同口径；`rescoreAttempt` 内部还会把状态落成 `judging`）
    // `attempts` 累加（与 `runCandidateAttempt` 那条逐字同源）：只重跑评分**也是一次尝试**，
    // 「试了两次才成功」必须留在快照里
    setCandidateStatus(runId, candidateId, 'judging', { error: null, score: null, attempts: candidate.attempts + 1 });
  } catch (error) {
    clearCandidateRuntime(runId, candidateId);
    throw error;
  }

  // `run` 是刚刚读到的那一份快照：`runJudgeStage` 按它的 `useAgentJudge` 选通路
  await rescoreAttempt({ runId, candidateId, run, testCase, candidate, controller });

  const after = candidateStatus(runId, candidateId);
  if (after !== 'failed') return null; // judged / canceled / interrupted：收场
  const { candidate: failed } = requireCandidate(runId, candidateId);
  return { status: 'failed', error: failed.error, exitReason: 'error', stage: 'judge' };
}

/**
 * 一次**失败**的候选级归因（`runCandidate` 的自动重试只看它的 `code`）。
 * 为什么不复用 `ServiceError`：候选 / 评分阶段的失败是 `CandidateOutcome` 带回来的（`settleStopped`
 * 那条路，不是抛异常），把它硬塞进 `ServiceError` 就得给一个假的契约错误码
 * （`AGENT_FAILED` 不在 `ERROR_CODES` 里）——那会让日志与重试判据都建立在一个编造的值上。
 * `code` 因此是**自由字符串**：它同时承载 agents 的 `AgentErrorCode` 与契约的 `ErrorCode`
 * （与 `EvalCandidate.error.code` 同一口径）。
 */
interface CandidateFailure {
  code: string;
  message: string;
  /**
   * 这次失败发生在哪一段（`EvalCandidate.error.stage` 的同义值）。
   * **它是重试单位的判据**：`'judge'` ⇒ 只重跑评分段，`'agent'` ⇒ 整个候选重跑。
   * 为什么按段而不是按错误码：码表只回答「值不值得重试」，而「重试要重跑什么」是另一个问题——
   * 用码表回答它就得维护一份「哪些码属于评分段」的名单，那份名单会随错误码增加而腐烂。
   */
  stage: CandidateFailureStage;
}

/** `CandidateOutcome` → `CandidateFailure`：`error` 为空时给一句可读的兜底原因（界面与日志都不该出现空白） */
function candidateFailureOf(outcome: CandidateOutcome): CandidateFailure {
  return {
    code: outcome.error?.code ?? 'AGENT_FAILED',
    message: outcome.error?.message ?? '该候选执行的失败（编排层未给出原因）',
    stage: outcome.stage,
  };
}

/**
 * 尝试账本的一条记录（落 `{candidateDir}/attempts.jsonl`，**追加、永不清空**）。
 *
 * 为什么要有它：`events.jsonl` 是「**当前这一次**尝试」的日志（每次尝试开始都被 `resetEvents` 清空），
 * 于是自动重试的记录会被后一次尝试连文件一起删掉——症状是那一行 `attempts = 6`、
 * 而日志抽屉里**零条**重试记录：界面说「已重试 5 次」，日志里查不到任何一次。
 * 这份账本是**累计**的，与 `EvalCandidate.attempts` 同口径（回答「走过几次」，不是「当前是哪一次」）。
 *
 * 不放进 `AgentEvent` 契约：它是**编排层**的记账，不是候选执行过程里的事件；塞进事件流还会让
 * 「事件日志 = 当前尝试」这条语义失效（那正是本文件要保住的东西）。读侧（界面）暂不消费它。
 */
interface AttemptRecord {
  /** 这个候选的第几次尝试（从 1 开始，与 `EvalCandidate.attempts` 同源） */
  attempt: number;
  phase: 'start' | 'end';
  /**
   * 这一次尝试**跑了哪些段**（只有 `phase: 'start'` 有）：`'candidate'` = 整个候选（候选 + 评分），
   * `'judge'` = 只重跑评分段（候选产出不动）。老账本没有这一格 ⇒ 读侧按 `'candidate'` 认。
   */
  scope?: 'candidate' | 'judge';
  /** 结局（只有 `phase: 'end'` 有）：与 `EvalCandidate.status` 同口径 */
  outcome?: EvalCandidateStatus;
  /** 失败归因（只有失败时有）：与 `EvalCandidate.error.code` 同口径 */
  code?: string;
  message?: string;
  /** 这一条之后还会自动重试（`phase: 'end'` 且判定为瞬时失败时） */
  retrying?: boolean;
}

/**
 * 追加一条尝试记录。**写失败只记 WARN，绝不上抛**：
 * 账本是「让排查看得见」的辅助产物，而它挂在候选执行的关键路径上——为它中断一次真实执行
 * 是本末倒置（与耗时心跳同一处置：日志是锦上添花，终态那一次写入才权威）。
 */
function appendAttemptRecord(
  runId: string,
  candidateId: string,
  record: Omit<AttemptRecord, 'at'> & { at?: string },
): void {
  try {
    const { run } = requireCandidate(runId, candidateId);
    const file = candidateAttemptsFile(run.workspaceBase, runId, candidateId);
    mkdirSync(join(file, '..'), { recursive: true });
    appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`, 'utf8');
  } catch (error) {
    log.warn('尝试账本写入失败（不影响本次执行）', {
      runId,
      candidateId,
      reason: toServiceError(error).message,
    });
  }
}

/** 读该候选**当前**的快照状态（账本记「结局」用；读不到就给 skipped，绝不猜一个好看的） */
function candidateStatus(runId: string, candidateId: string): EvalCandidateStatus {
  try {
    return requireCandidate(runId, candidateId).candidate.status;
  } catch {
    return 'skipped';
  }
}

/**
 * 「这一次失败值不值得自动重试」——判据有两半，**缺一不可**：
 *   ① 错误码在 `TRANSIENT_CANDIDATE_RETRY_CODES` 里（瞬时面）；
 *   ② 该候选此刻**仍然是那个失败终态**（`failed`），且没有被用户终止 / 没有正在跑别的执行。
 * 它**不管重试要跑哪一段**：那是 `failure.stage` 的事（见 `runCandidate` 的循环）。
 * ② 不是多余的：等待退避的那几秒里用户可能按了「终止」（行 → `canceled`）或点了「重新执行」
 * （行 → `preparing`）——此时再跑一遍会与那一件事抢同一行（两条执行同时改状态）。
 * 读的是**磁盘上的当前快照**（`getRunForWrite`），不是循环开始时的缓存。
 */
function shouldRetryFailedCandidate(runId: string, candidateId: string, failure: CandidateFailure): boolean {
  if (!TRANSIENT_CANDIDATE_RETRY_CODES.includes(failure.code)) return false;
  try {
    const { candidate } = requireCandidate(runId, candidateId);
    return candidate.status === 'failed';
  } catch (readError) {
    // 快照读不到（目录被删 / 工作区根被改走）⇒ 不重试：连状态都读不到的时候只能收手
    log.warn('判定是否自动重试时读快照失败，放弃重试', {
      runId,
      candidateId,
      reason: toServiceError(readError).message,
    });
    return false;
  }
}

/**
 * 跑一候选的完整过程。
 * 前三步（建工作区 / 取基线 / 注入隔离配置）由 `core.prepareCandidateWorkspace` 一次完成；
 * 「注入隔离配置」在本层只体现为把 `configHome` 交给适配器——真正写环境变量的是适配器
 * （本仓任何地方都不写 `process.env`）。
 *
 * 为什么先落 `preparing` 再让出事件循环、最后才复制工作区：复制是同步重活，放在调用方
 * （`startRun`）的调用栈里会让「开始」这个请求卡住整段复制时长（并行 6 候选就是 6 倍），
 * 而界面在此期间连一个状态变化都看不到。
 *
 * **返回值**：`null` = 这个候选已经**正常落定**（出了分 / 被终止 / 被跳过），
 * 不该再有任何后续动作；`CandidateOutcome` = 它落了 `failed`，由调用方（`runCandidate`）决定要不要自动重试。
 *
 * 为什么失败**必须**以返回值交出去、而不是在这里直接落终态：候选 agent 的失败走的是
 * `classifyStop` → `settleStopped`（那条路上有「终态优先」的记账），它与「抛异常」是两条路，
 * 但对外都是「这个候选 failed」。**只让抛异常那条路**把错误交给 `runCandidate` 是不够的：候选 agent 的失败
 * （`AGENT_FAILED` 等）走的是 `classifyStop` → `settleStopped`，那样它们**永远不会被自动重试**
 * ——而这恰恰是最常见的一类（上游瞬时不可用就是这个形状）。返回 `CandidateOutcome` 把两条路收成同一条。
 *
 * 「被终止」返回 `null` 是刻意的：重试一个用户刚杀掉的候选是对用户意图的违抗。
 */
/**
 * 从供应商清单里取该模型的窗口两格。
 * 条目缺失或没声明 ⇒ **空对象**（不是 `{ contextWindow: undefined }`）：适配器一律用 `undefined` 判「未知」，
 * 而多一个「值为 undefined 的键」会让 `'contextWindow' in route` 这类判据给出相反结论。
 */
function contextOf(provider: Provider, modelId: string): { contextWindow?: number; maxOutputTokens?: number } {
  const model = provider.models.find((item) => item.id === modelId);
  if (model === undefined) return {};
  return {
    ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
    ...(model.maxOutputTokens === undefined ? {} : { maxOutputTokens: model.maxOutputTokens }),
  };
}

/**
 * 候选执行阶段要下发的**环境四格**（`mcpServers` / `skills` / `requestHeaders` / `modelRetries`）
 * 与证据两半。
 *
 * 为什么收成一个函数：这四格只有**候选执行**这一个场景（`runCandidateAttempt` 与 `followUpCandidate`
 * 都是它），而两处各读一遍配置的代价是「两次读盘各拿一份快照」——并发改配置时才会现形，
 * 且现形在别人的机器上。评分与用例同步两处只有 `requestHeaders` / `modelRetries` 两格
 * （它们没有 MCP / 技能面），读的是各自那一次配置快照（见 `candidateJudge` 与 `case-sync.ts`）。
 *
 * 三条口径（与上面那两段注释逐字同源）：
 *   · **空集不给键**：给了空对象等于向适配器声明「候选显式要零台 / 零条」，而「没配」与「配了零」
 *     在那几家厂商侧未必是同一件事；`requestHeaders` 的「空集」指**启用条目为空**——禁用的那些
 *     不参与这个判据（它们本来就一条都不发）；
 *   · **跳过的与形状不对的分开报**（`skipped` / `invalid`）：两者在观测格上同档，但日志里的
 *     处置动作相反（去设环境变量 vs 去设置页改配置），合成一个数组这一层就再也分不出来了；
 *   · **行照跑**：一条手改坏的配置或一个没设的变量不该让整候选失败——它们是 WARN，不是错误。
 *
 * 环境变量取 `process.env`（= **宿主**环境）：候选的子进程环境是适配器现拼的，而 `${ENV}` 的语义是
 * 「宿主设过这个变量」——宿主的密钥不该从别处冒出来。
 */
/** `planCandidateEnvironment` 的返回值：要下发的两格 + 证据的静态两半 */
interface CandidateEnvironment {
  /** 要交给适配器的哪四格（空集不给键，见上） */
  input: Pick<AgentRunInput, 'mcpServers' | 'skills' | 'requestHeaders' | 'modelRetries'>;
  /** MCP 证据的静态两半（`vendor` 那一半在跑动期由事件补齐） */
  mcp: Omit<CandidateMcpEvidence, 'vendor'>;
  /** 技能证据的静态一半（`vendor` 同上） */
  skills: Omit<CandidateSkillEvidence, 'vendor'>;
}

function planCandidateEnvironment(settings: Settings, runId: string, candidateId: string): CandidateEnvironment {
  const mcpPlan = resolveMcpServers(settings.mcpServers, process.env);
  const skillsPlan = installableSkills(settings.skills?.entries);
  // 设置页那张表里禁用的条目在这里被滤掉（空集给 `{}`，下面按空集不给键）
  const requestHeaders = enabledCustomHeaders(settings.customHeaders ?? {});
  // 被跳过的条目**必须说出来**（行照跑）：不说的话，用户只会看到「我配的那台怎么没生效」，
  // 而这条线索（哪个键的哪个变量没设）只存在于这一刻
  for (const item of mcpPlan.skipped) {
    log.warn('MCP 条目未注入：环境变量没有解析出来，本次跳过这一台（行照跑）', {
      runId,
      candidateId,
      name: item.name,
      reason: item.reason,
    });
  }
  // 形状不对的条目同样要 WARN：`loadConfig` 不做 schema 校验，手改 `config.json` 写进去的畸形条目
  // （缺 `transport` / 缺 `url` / 跨传输）在契约层就被摘出来了——不说的话，这台的去向只剩观测格里的
  // 一个 `unverified`，而那句话在界面上与「厂商没报它」长得一样
  for (const item of mcpPlan.invalid) {
    log.warn('MCP 条目形状不对：本次不注入这一台（去设置页改这一条，行照跑）', {
      runId,
      candidateId,
      name: item.name,
      reason: item.reason,
    });
  }
  return {
    input: {
      ...(Object.keys(mcpPlan.injectable).length === 0 ? {} : { mcpServers: mcpPlan.injectable }),
      ...(skillsPlan.length === 0 ? {} : { skills: skillsPlan }),
      // 自定义请求头（设置页那一张卡）与上面两格走**同一份快照**：候选执行与追问都从这里取，
      // 两处各读一遍就会出现「追问那一段里网关收到的头变了」，而那也是并发改配置才现形的事。
      // 空集不给键（与 MCP / 技能同口径）；禁用条目已在上面滤掉，发不出去的那几条由适配器侧统一摘掉并 WARN。
      ...(Object.keys(requestHeaders).length === 0 ? {} : { requestHeaders }),
      // 模型请求失败后的重试次数：与上面两格**同一份快照**（候选执行与追问都从这里取）。
      // 读侧已由 `normalizeSettings` 夹进合法域，这里不再判值；`undefined` 仍按「没配」处置——
      // 那是第三方调用 / 夹具的语义，适配器各自兜底。
      ...(settings.modelRetries === undefined ? {} : { modelRetries: settings.modelRetries }),
    },
    mcp: {
      injected: Object.keys(mcpPlan.injectable),
      skipped: mcpPlan.skipped.map((item) => item.name),
      invalid: mcpPlan.invalid.map((item) => item.name),
    },
    skills: { installed: skillsPlan.map((skill) => skill.name) },
  };
}

async function runCandidateAttempt(runId: string, candidateId: string): Promise<CandidateOutcome | null> {
  const { run, candidate } = requireCandidate(runId, candidateId);
  // **`preparing` 也算「可执行」**：
  // `retryCandidate` 为了让 HTTP 立刻拿到「已经在准备中」的快照，会先把状态落成 `preparing`，
  // 再异步起 `runCandidate`——而 `isRunnableCandidate('preparing')` 是 **false**（它属于「在途」，
  // 见 contracts 的 `isRunningCandidate`）。只看 `isRunnableCandidate` 的写法会让重新执行**永远什么都不做**：
  // 状态停在 `preparing`、终态永不落、界面上的「终止」按钮一直亮着。
  // 为什么放行它是安全的：走到这里的状态只可能来自两条路——`startRun`（它只挑
  // `isRunnableCandidate` 的候选）与 `retryCandidate`（它已经把「正在运行中」的候选拒掉了）。
  // 真正的「已被终止 / 已结束」由下面那两处 `TERMINAL_CANDIDATE_STATUSES` 复检拦下，那一层一个字都没动。
  if (!isRunnableCandidate(candidate.status) && candidate.status !== 'preparing') return null; // 已被终止或已结束：什么都不做

  const config = loadConfig();
  const settings = config.settings;
  /**
   * 候选要下发的**环境两格**（MCP 与技能）与它们的证据：读的是**同一份** `loadConfig()` 快照
   * （与上面那条 supplier 记录同源），解析 `${ENV}` / 剔除停用条目 / 两条 WARN 都在那个函数里。
   */
  const environment = planCandidateEnvironment(settings, runId, candidateId);
  const testCase = readCase(run.caseId);
  if (testCase === null) {
    // 删用例后评测仍可读，但「跑」必须有题面——题面**没有**快照进 run.json
    // （评分表已经快照了：`EvalRunSchema.rubric`，见 run.ts）
    throw new ServiceError('CONFLICT', `用例已删除（${run.caseId}），无法执行该候选；历史记录仍可查看`);
  }
  const providerRecord = config.providers.find((item) => item.id === candidate.providerId);
  if (providerRecord === undefined) {
    throw new ServiceError('CONFLICT', `供应商已删除（${candidate.providerId}），该候选无法执行；请重建供应商后新建评测`);
  }
  const agentProvider = getProvider(candidate.agentKind);
  if (!acceptsProtocol(agentProvider.metadata, providerRecord.protocolType)) {
    // 协议过滤在创建评测时已拦一次；这里再拦一次，因为供应商的协议可能在创建之后被改过
    throw new ServiceError(
      'CONFLICT',
      protocolMismatchMessage({
        agentLabel: AGENT_LABELS[candidate.agentKind],
        accepted: agentProvider.metadata.protocolTypes,
        subject: `供应商「${providerRecord.name}」的模型`,
        actual: providerRecord.protocolType,
      }),
    );
  }
  if (providerRecord.baseUrl !== candidate.baseUrl) {
    // 快照用于追溯、当前配置用于执行：改了地址后重跑应当用新地址，但差异必须留痕
    log.warn('候选的 baseUrl 快照与供应商当前配置不一致，本次执行使用当前配置', {
      runId,
      candidateId,
      snapshot: candidate.baseUrl,
      current: providerRecord.baseUrl,
    });
  }

  // 重跑同一行前清空事件日志：新旧事件混在一个文件里，seq 与时间线都会对不上
  resetEvents(candidateEventsFile(run.workspaceBase, runId, candidateId));
  // 记录日志（消息与子任务行）同一条口径：它记的也是「当前这一次尝试」的对话
  resetRecords(candidateMessagesFile(run.workspaceBase, runId, candidateId));
  /**
   * **评分那两份产物同一条口径**：它们记的也是「当前这一次尝试」的评审过程。
   * 不清的话，重评之后 `judge-events.jsonl` 里会留着上一次评审的流水，而它的 `seq` 从 1 起的假设
   * （`appendEvent` 按文件续号）当场失效——新一轮的事件会接着旧号往下发，
   * 任何「按 seq 续订」的消费方都会把两轮评审读成一整条时间线。
   */
  resetEvents(candidateJudgeEventsFile(run.workspaceBase, runId, candidateId));
  resetRecords(candidateJudgeMessagesFile(run.workspaceBase, runId, candidateId));

  /**
   * 这个候选的**流式增量观测**：增量帧只广播不落盘 ⇒ 「这次到底有没有真的收到逐字流」
   * 事后在文件里找不到任何痕迹，而它恰恰是「界面为什么不打字」的唯一判据（厂商声明说是 `yes`，
   * 但开关没生效 / 插件没挂上时也是 `yes`）。故在这里数两份事实，收尾时写进 `EvalCandidate.streamingDelta`：
   *   · `frameCount`：转给实时通道的增量帧数——**`0` 与「没数过」必须分得开**（后者是格缺席）；
   *   · `lastFrameChars`：最后一帧的累积正文字符数，给**中断行**回答「它当时写到哪」。
   * 注意这里数的是**归一后的帧**，不是厂商原始 chunk：三家的切片粒度不同，跨家比这个数没有意义。
   */
  const streamingDelta = { frameCount: 0, lastFrameChars: 0 };

  /**
   * 候选**当前的模型往返序号**：提问的答复要落回它自己那一轮（`AgentMessage.roundTrip`）。
   *
   * 取「主会话消息里见过的**最大**轮号」而不是「最新一条」：子会话的 `roundTrip` 是**它自己**的
   * 轮号（各会话各自从 1 数），拿它当候选级轮号会把答复挂到别的会话那一轮上；而模型在等这一个
   * 工具结果时不会开始下一次往返 ⇒ 最大主会话轮号就是**这一次往返**。
   * 一条消息都没有时是 `null`（那一家不投送消息）：答复记在第 1 轮，如实标一轮而不是编一个号。
   */
  let latestMainRoundTrip: number | null = null;

  /**
   * 候选的**厂商侧 MCP 证据**：`vendor-system` 事件里那两台事实——服务清单与工具表。
   * 取**最后一条**（后到的覆盖先到的），口径与理由的全文在下面 `onEvent` 里那一段：claude 的
   * `system/init` 一次运行只投一条，而 codex（`mcpServer/startupStatus`）与 dsh（工具表）的 MCP 事实是
   * **逐拍长出来**的——只有最后那一条才是「跑完时世界长什么样」。
   *
   * ⚠️ 读侧的 `@aieval/client` 的 `parseVendorInit` 走的是**另一条口径**（取第一条，`seq` 最小）：
   * 那边读的是 `tools` / `slashCommands` / `agents` 这类**只在开头报一次**的格（claude 的 init 是一次性事件）。
   * 两者对 claude 逐字相同，对 codex / dsh 的 MCP 清单会不同——环境抽屉那条原始清单是「最早知道的那一份」，
   * 候选的观测格是「跑完时的那一份」（**判据以观测格为准**，它才是落盘的候选快照）。
   *
   * 为什么在这里顺手抄一份而不是收尾再去读事件文件：本层已经有这条事件流（`onEvent`），
   * 再读一次盘等于把同一件事做两遍，还要处理「文件被重跑清掉」的竞态。
   */
  let mcpVendor: CandidateMcpEvidence['vendor'] = null;
  /**
   * 候选的**厂商侧技能证据**：`vendor-system.skills` 那一格（**取最后一条带这一格的事件**）。
   *
   * 为什么与 `mcpVendor` 分开记账而不是合成一份：两者的**产出通道与节奏都不同**
   * （MCP 那一格在 claude 的 init 上、codex 的启动状态上、dsh 的工具表上逐拍长；技能面只在
   * 采集到的那一条上），合并成一个「最后一条 vendor-system」会让**任一条不带对方格的事件**
   * 把另一格清成 `null`——而 `null` 在这两格里的读数是「厂商没投送」，是一句我们并不知道的话。
   *
   * `null` = 没有一条事件带过这一格（采不到）⇒ 判据降级成 `unverified`，行照跑。
   */
  let skillVendor: CandidateSkillEvidence['vendor'] = null;

  // `attempts` **累加**而不是重置成 1：这一格回答的是「这个候选走过几次尝试」
  // （含自动重试与用户点的「重新执行」），而每次进入本函数恰好就是一次尝试。
  // 与其它几格（分数 / 计量 / diff）刻意不同：那些是「本次尝试的产出」，必须清零；
  // 尝试次数是**累计事实**，清零会让「试了三次才成功」重新看起来像「一次就成功」。
  //
  // **两格人工干预的计数同样清零**（与上面那批同一条理由）：它们记的是「**本次尝试**里人说了几句话
  // / 追问过几次」——本函数稍后会 `resetRecords` 把消息账本清空（那是新的对话），而这两格的口径
  // 正是「与账本对齐」。留着旧数的症状有两处：候选卡片上的「人工消息 ×N」与空账本对不上；
  // 下一次追问的段号 = `followUpRounds + 1`，于是新账本里第一个段标题写着「追问 ×4」而前三段不存在。
  setCandidateStatus(runId, candidateId, 'preparing', {
    error: null,
    tokens: null,
    turns: null,
    durationMs: null,
    diff: null,
    score: null,
    attempts: candidate.attempts + 1,
    followUps: 0,
    followUpRounds: 0,
  });
  await yieldToEventLoop();

  // **第一次复检**：`preparing` 在 `isRunningCandidate` 眼里就是「在途」，所以用户
  // 在这个窗口里按终止是**合法且同步**的——`abortRun` / `abortCandidate` 会把这个候选立刻落成 `canceled` 并写一条
  // `end`。而让出事件循环**之前**没得复检（那时终止还没发生），让出之后必须复检：不复检就会继续走完
  // prepare → 注册 controller（此刻 abort 早已错过，新建的 signal 不是 aborted）→ 无条件
  // `setCandidateStatus('running')` 把快照从 `canceled` **复活**成 `running`、agent 真的被启动，收尾再写
  // **第二条 `end`**——「终态优先」在这个窗口内失效，且「点了开始马上点终止」必落进来
  // （`startRun` 的同步前缀把并行候选全部推到 `preparing` 之后才返回）。命中终态就直接返回：不建工作区、
  // 不改状态、不发事件。
  const { candidate: afterYield } = requireCandidate(runId, candidateId);
  if (TERMINAL_CANDIDATE_STATUSES.includes(afterYield.status)) {
    log.debug('行已在准备阶段被终止，不再执行', { runId, candidateId, status: afterYield.status });
    return null;
  }

  // 第 1 步：用例级缓存仓库 —— 由 prepareCandidateWorkspace 内部调用（见本节第 12 条），
  // 编排层**不要**再单独调一次：两参数形式落在 commitHash=null 分支上，会逐行刷新缓存，
  // 且源仓库不可达时会直接抛 NOT_A_GIT_REPO（哪怕该候选的 commit 已在缓存里）。
  // 第 2、3 步：复制缓存 → checkout 基线 → 建 test/{candidateId} 分支 → 建该候选独立的 .agenthome
  //
  // 远端来源先在这里被物化成「本地镜像路径 + 具体 40 位 hash」：
  // core 的 ensureCaseCache / copyWorkspace / checkoutCandidate / collectDiff 一个候选都不改，它们只认本地路径。
  const branch = `test/${candidateId}`;
  const source = parseRepoSource(run.repoPath);
  let prepared: { workspacePath: string; agentHome: string; baselineCommit: string };
  if (source.kind === 'none') {
    // 无来源：跳过镜像 / 用例缓存整条克隆链，现场初始化空仓库（mkdir + git init -b main +
    // 空提交 + 建 test/{candidateId} 候选分支），基线就是那次空提交——见 core 的 prepareEmptyCandidateWorkspace。
    prepared = prepareEmptyCandidateWorkspace({ workspaceRoot: run.workspaceBase, runId, candidateId, branch });
  } else {
    let preparedRepoPath: string;
    let preparedCommit: string | null = run.commitHash;
    if (source.kind === 'local') {
      preparedRepoPath = source.path;
    } else {
      // 就绪即复用（不联网）：本轮**唯一**一次联网在下面的 resolveRemoteRef 里
      const mirror = ensureMirror({ workspaceRoot: run.workspaceBase, url: source.url });
      // 分支 tip 在这一步被重新解析：这是「跟随分支」与「钉死 commit」的分岔点，
      // 也是「来源不可达就失败、绝不静默沿用旧镜像」的落点（fetch 在这一步内部发生，失败即抛）。
      // `repoBranch` 为 null 时跟的是**远端此刻的默认分支**：这次 fetch 之后镜像 HEAD 会被对齐到
      // 远端当前的默认分支（core 的 alignDefaultBranch），所以远端改了默认分支名这个候选也跟得上。
      // 给 prepareCandidateWorkspace 传**具体 hash** 而不是 null：镜像刚 fetch 过，用例缓存只需从镜像取对象，
      // 不走 ensureCaseCache 的「刷新到来源 HEAD」分支（那条读的是**本地** HEAD 语义）。
      // `run.repoBranch ?? null`：编排层读的是磁盘上的快照，而 `EvalRunSchema` 给这一列的是
      // `.default(null)`（旧 run.json 里根本没有这一列，读出来已经是 null）——所以 `?? null` 是**防御性的**，
      // 拦的是「有人绕过 schema 直接塞了一份 run 对象」这条路，不是在补 schema 的缺口
      preparedRepoPath = mirror.mirrorDir;
      preparedCommit = resolveRemoteRef(mirror.mirrorDir, source.url, {
        branch: run.repoBranch ?? null,
        commitHash: run.commitHash,
      });
    }
    prepared = prepareCandidateWorkspace({
      workspaceRoot: run.workspaceBase,
      caseId: run.caseId,
      repoPath: preparedRepoPath,
      runId,
      candidateId,
      commitHash: preparedCommit,
      branch,
    });
  }
  patchCandidate(runId, candidateId, {
    workspacePath: prepared.workspacePath,
    branch,
    baselineCommit: prepared.baselineCommit,
  });

  const key = candidateKey(runId, candidateId);
  const controller = new AbortController();
  candidateAborts.set(key, controller);
  /**
   * 「这个候选落终态」的唤醒器（见 `terminalWaiters`）。它**不是时间上限**：只有用户终止（或别的
   * 路径真的把这个候选写成终态）才会 resolve。所以两个 `Promise.race` 都不会凭空截断一次正常运行，
   * 它解决的是「用户已经看到『已终止』，而轮级状态还挂在 running」这件事。
   * **两个消费者**（同一次行任务里前后两段都可能无限等待）：候选阶段的 `runPromise` 与评分阶段的
   * `input.attempt`（后者经 `JudgeStageContext.terminalReached` 传进去）——少了后者，适配器在评分
   * 阶段不理 abort 时这个候选照样收不了场。
   * 注册点紧跟控制器：从这一刻起，任何一次 `setCandidateStatus(终态)` 都能唤醒这一次任务。
   */
  let wakeOnTerminal: (() => void) | undefined;
  const terminalReached = new Promise<'terminal'>((resolve) => {
    wakeOnTerminal = () => resolve('terminal');
  });
  terminalWaiters.set(key, () => wakeOnTerminal?.());
  const startedAt = Date.now();

  // 第 4 步：跑智能体（**没有任何上限**：用户口径「执行不限时间」——
  // 内层交给适配器自己收场，外层不再起兜底定时器，停止只可能来自用户点「终止」）
  // **第二次复检**（两处都要在）：准备阶段是同步重活，Node 单线程下这里插不进
  // 第三方改动，但这条不变式不该只靠「当前这一段恰好没有 `await`」这个巧合——将来有人在中间补一个
  // `await`（例如把复制改成异步），这里就是唯一的拦截点：命中终态就不再启动智能体、不改状态、不发事件。
  const { candidate: beforeRun } = requireCandidate(runId, candidateId);
  if (TERMINAL_CANDIDATE_STATUSES.includes(beforeRun.status)) {
    log.debug('行在准备期间被终止，不再启动智能体', { runId, candidateId, status: beforeRun.status });
    return null;
  }
  setCandidateStatus(runId, candidateId, 'running');
  /**
   * **题面落账本**：这一条是「这一刻交给智能体的题面」，与那次 `run()` 在同一拍。
   *
   * 为什么记在账本而不是让界面去读用例：题面**没有**快照进 `run.json`，而用例可以被编辑、被删除
   * ——现读用例会把「后来改过的题面」说成「当时交出去的那句」，而执行日志要回答的是后者。
   *
   * 落盘失败只留 ERROR：交出去的那一份（下面 `run()` 的 `prompt`）不受影响，与追问那句同一条处置。
   */
  try {
    publishCandidateMessage(runId, candidateId, casePromptMessage({ candidateId, prompt: testCase.taskPrompt }));
  } catch (error) {
    log.error('题面没能落进消息账本（它照常会交给厂商，结论不受影响）', { runId, candidateId, error });
  }
  // 跑动期的耗时心跳（见 CANDIDATE_HEARTBEAT_MS 的注释）：只写 durationMs 一项，终态那一次写入会覆盖它。
  // 它是**进度**、不是上限：执行不限时间，心跳照走，界面上的秒表才不会看起来卡住。
  const heartbeat = setInterval(() => {
    try {
      patchCandidate(runId, candidateId, { durationMs: Date.now() - startedAt });
    } catch (error) {
      // 心跳是「锦上添花」的写入——终态那一次才是权威值。而它跑在定时器回调里，
      // 抛出的异常**没有任何调用方能接住**：全量测试里因此冒出 573 条未捕获
      // `ServiceError: 评测不存在`（vitest 警告「可能造成假阳/假阴」），生产上则可能打崩进程。
      // 触发条件都真实存在：快照被清理、工作区根目录被改走、磁盘满。
      // 处置：**自停**（不再反复尝试），终态写入与失败归因照常走。
      // 为什么记 DEBUG 而不是 WARN：① 真正的故障会在收尾那一次写入上以 ERROR 现身
      //（`runCandidate` 的二级 catch 打的就是 ERROR），这里不丢信息；② 本仓有用例故意让
      // `console.warn` 抛错来验证释放顺序（见 cc/index.ts 的注释），
      // 一个后台定时器在那些用例里响 WARN 会把它们整条顶掉。
      stopCandidateHeartbeat(key);
      log.debug('耗时心跳写入失败，已停止这个候选的心跳（终态写入与失败归因不受影响）', {
        runId,
        candidateId,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }, CANDIDATE_HEARTBEAT_MS);

  // 登记到候选级心跳表：`setCandidateStatus` 落终态（用户终止）时会**当场**把它拆掉，不再等这里收尾
  // （见 `candidateHeartbeats` 的注释）。先拆一次旧的：一次尝试只有一个心跳，真出现重入时留着旧的，
  // 它会在本次尝试期间继续写这个候选的耗时——数字往后跳，而没有任何报错。
  stopCandidateHeartbeat(key);
  candidateHeartbeats.set(key, { timer: heartbeat, startedAt, baseMs: 0 });

  // 行判定终态之后，适配器收尾期间吐出来的迟到事件不再落盘（它们会把「已结束」的日志拖长）
  let settled = false;
  /**
   * 跑动期用量的回写口径（A2 起**按每一条事件自己的性质**，不再按整家的静态声明——那是
   * `capability.liveUsage` 的最后一处消费点，删掉它之后包外不再读 agents 的任何能力格）：
   *   · `tokens`：**只有显式声明「厂商上报」的那一条**（`tokensBasis === 'reported'`）才写快照。
   *     `'estimated'`（cc 的跑动期估算）与**整格缺席**（老适配器 / 第三方 provider 直接
   *     发事件）一律不写——缺省的判据落在安全侧，见 contracts 的 `tokensBasis` 注释。估算进快照会
   *     让崩溃 / 被杀的候选看起来像「采到了计量」，而快照是唯一落盘真相；
   *   · `turns` 与子智能体两格：**恒回写**（它们只有权威形态，契约里没有对应的估算标记）。
   *     旧口径把这三格一起挡掉，于是「估算的家」连轮次都看不到——这是一次**有意的候选为变更**。
   *
   * **不写 ≠ 清空**：这一段的每一格都是「不满足条件就整格不进 `patchCandidate`」⇒ 保持原值。
   * 一条只带轮次的 usage 事件不该把快照里已经采到的 tokens 抹成 null
   * （那会让界面上的 tok 从有数掉回「采集中」）。
   */
  const onEvent = (event: AgentEvent): void => {
    // 两道闸门：候选任务已落定、或**行已被判定终态**（用户终止 / 另一条路径已经收尾，见 `settledCandidates`）
    if (settled || isCandidateSettled(runId, candidateId)) return;
    publishCandidateEvent(runId, candidateId, event);
    /**
     * MCP 的厂商侧证据：**取最后一条** `vendor-system`（后到的覆盖先到的）。
     *
     * 为什么不是「第一条」：另两家的事实是**逐拍长出来**的
     * ——codex 每台走 `starting → ready`（每条通知交**累积之后的全量**）、dsh 每个 step 投一次工具表
     * （只在变了的时候发、每次都是**完整的一份**）⇒ 只有最后那一条才是「跑完时世界长什么样」。
     * claude 的 `system/init` 一次运行只投一条，对这一家「最后一条」与「第一条」逐字相同。
     *
     * `servers` / `tools` 两格已经在契约里归一过（`normalizeMcpServers`），这里只做搬运，
     * 不再二次解释厂商原文；`channel` 由**事件自报**（缺格 = claude 那条 `status` 通道，见契约那一格），
     * 推导据它决定「表里没有这一台」算不算失败。
     */
    if (event.type === 'vendor-system') {
      mcpVendor = { servers: event.mcpServers, tools: event.tools, channel: event.mcpChannel ?? 'vendor-status' };
      /**
       * 技能那一格**单独取**（`!== undefined` 才算「这一条带了它」）：一条不带这一格的事件
       * （探针失败、目录还没到、老事件）不该把已经采到的清单清成「厂商没投送」。
       * 适配器只在**采到了**的时候才带这一格（`[]` = 厂商投送了、确实一条都没有），
       * 故这里读到什么都照收；显式 `null` 只可能来自历史事件，读作「采不到」。
       */
      if (event.skills !== undefined) skillVendor = event.skills;
    }
    // 「计量在跑的过程中逐步落库」（patchCandidate 的注释里承诺的就是这里）：权威值一到就写快照，
    // 于是列表、刷新后的页面、以及任何不接 SSE 的消费方都能在中途看到当前用量
    if (event.type !== 'usage') return;
    patchCandidate(runId, candidateId, {
      turns: event.turns,
      /**
       * 子智能体那一份：**显式 `null` 要清**（`undefined` = 老事件缺这一格 ⇒ 保持原值）。
       * 为什么与 `tokens` 的处置不同：读失败时同一条事件的 `tokens` 已退回主会话口径，
       * 留着旧的偏大分量会让快照满足不了 `subagentTokens ≤ tokens`（不变量）。
       */
      ...(event.subagentTokens === undefined ? {} : { subagentTokens: event.subagentTokens }),
      /**
       * 轮次那一格的分量：与上面那一格**同一条规则**（显式 `null` 清、缺格保持）。
       * 两格分开写而不是合成一处：契约里它们是**两个**可选键，「这一条带了哪一个」由各家决定
       * （dsh 两格同刻，codex 只在收尾那一条上给），合成一处会让「只带了其中一格」变成
       * 「另一格被顺手清掉」。
       */
      ...(event.subagentTurns === undefined ? {} : { subagentTurns: event.subagentTurns }),
      // `tokens` 按这一条自己的来源：只有厂商上报值才落盘（估算与缺格都不写，见上面那段口径）
      ...(event.tokens !== null && event.tokensBasis === 'reported' ? { tokens: event.tokens } : {}),
    });
  };

  let result: AgentRunResult | null = null;
  let agentError: ServiceError | null = null;
  /**
   * 跑这一次适配器。**先挂一个 catch**：下面可能在「已经不再等它」之后才 reject（终止宽限用尽、
   * 或 `terminalWaiters` 先唤醒），而裸的孤儿 promise 会在 Node 上变成 unhandledRejection
   * （默认 `--unhandled-rejections=throw`，能打崩进程）——与 cc 里吞掉 `interrupt()`
   * 拒绝的那处是同一条理由。
   */
  const runPromise = agentProvider.run({
    cwd: prepared.workspacePath,
    configHome: prepared.agentHome,
    // 执行阶段给**全权限**（见 agents 的 `AgentPermission`）：候选要装依赖、跑测试，
    // 而「工作区可写」那类档位默认关掉网络，会让「改完自己验一遍」根本发生不了。
    permission: 'full',
    prompt: testCase.taskPrompt,
    // 强度按需带：候选上没选就**不加这个键**——各适配器随后会把厂商的强度字段整个省掉，
    // 由厂商 / 模型默认决定；传一个 undefined 会让某些 SDK 自己拼参数时出错，
    // 所以「没选」在这里就是**没有这个键**。
    ...(candidate.effort === undefined ? {} : { effort: candidate.effort }),
    // 候选级 Web Search：**候选执行永远显式表态**（老候选缺席读作 false）——
    // 「关闭就必须隐藏」不能依赖厂商默认值；评分 / 用例同步两处不传，保持各自既有行为。
    webSearch: candidate.webSearch ?? false,
    route: {
      protocolType: providerRecord.protocolType,
      baseUrl: providerRecord.baseUrl,
      apiKey: providerRecord.apiKey,
      modelId: candidate.modelId,
      // 窗口从**供应商清单里当次读到的那一条**取（与 baseUrl 同口径：模型属性在运行时现读，不进快照）。
      // 条目缺失或没声明 ⇒ 空对象 ⇒ 三家都不注入，绝不兜底一个数字。
      ...contextOf(providerRecord, candidate.modelId),
    },
    signal: controller.signal,
    /**
     * MCP 条目：**只有这一个调用点填它**（评分与用例同步两处留空，见 `AgentRunInput` 那一格）。
     * 空集**不给键**（与 effort 同一条口径）：给了空对象等于向适配器声明「候选显式要零台」，
     * 而「没配」与「配了零台」在那几家厂商侧未必是同一件事。
     */
    // 环境两格（MCP 与技能）：**只有候选执行**这两条路（完整跑一行 / 追问）填它，见那个函数的注释
    ...environment.input,
    onEvent,
    /**
     * **应答面闸门**（本票最重的一条边界）：**只有这一轮显式开启**（`EvalRun.askUser`）时
     * 才把提问回调交给适配器。
     *
     * 不传 ⇒ 适配器一个钩子都不挂、一个开关都不开、权限档也不改（`AskUserPort.available` 是假），
     * 四家行为与今天**逐字相同**——这条「不问就不动」的边界靠的就是**这个键在不在**，
     * 而不是靠适配器去读某个开关。
     *
     * `channel` 是这一家**声明**的提问通道，只用来给候选级观测事件贴标签（见
     * `ask-user-settlement.ts` 的 `channel` 一格）：它不是「要不要传回调」的判据——
     * 那个判据是上面这一格轮级开关，与能力表无关（包外不预读能力表那条口径照旧成立）。
     */
    /**
     * **人工消息闸门**（`EvalRun.injectMessages`）：只有这一轮显式开启时才把端口交给适配器。
     * 不传 ⇒ 适配器一格都不挂（`available` 读作假）、既有行为逐字不变——这就是零回归的判据。
     *
     * 端口由**编排层**实现（它才拿得到行身份），落盘口径与「等太久」的收场都在它那一侧：
     *   · `landingOpen` 与提问面同一道闸门（行已落终态 ⇒ 收尾期吐的一律不落）；
     *   · `roundTripHere` 让这条人话落回它自己那一轮（与账本里那些消息同一个时间轴）；
     *   · `noteDelivered` 把候选快照的**已送达人话条数**（`followUps`，卡片那个读数）加上去
     *     ——**与账本落盘同段代码**，两处因此不会漂。追问轮次是另一格（`followUpRounds`）。
     */
    ...(run.injectMessages === true
      ? {
        inject: createInjectionPort({
          runId,
          candidateId,
          landingOpen: () => !settled && !isCandidateSettled(runId, candidateId),
          roundTripHere: () => latestMainRoundTrip,
          noteDelivered: (count) => {
            const { candidate: current } = requireCandidate(runId, candidateId);
            patchCandidate(runId, candidateId, { followUps: current.followUps + count });
          },
        }),
      }
      : {}),
    ...(run.askUser === true
      ? {
        onAskUser: createAskUserSettlement({
          runId,
          candidateId,
          signal: controller.signal,
          channel: agentProvider.metadata.interaction.askUserChannel,
          roundTripHere: () => latestMainRoundTrip,
          landingOpen: () => !settled && !isCandidateSettled(runId, candidateId),
        }),
      }
      : {}),
    /**
     * 消息与子任务行：**与事件同一条闸门与同一条落盘路径**——「行已终态」之后
     * 适配器收尾期间吐出来的迟到消息同样不落盘（理由与事件逐字相同：它们会把已结束的对话拖长）。
     * 落盘按块形态分叉（用户口径「三家统一」）：
     *   · **快照**（`chunk === 'snapshot'`）→ `publishCandidateMessage`（`messages.jsonl` 唯一真相源 + 实时扇出）；
     *   · **增量**（`chunk === 'delta'`）→ `broadcastCandidateMessage`（**只扇出**，不进文件——块结束必有快照，
     *     delta 只是实时预告；落下来的中间态在折叠读侧全被盖掉，纯死重，见 `candidate-messages.ts` 的分叉注释）。
     * 增量这一支**顺手记账**（`streamingDelta`）：帧数与末帧字符数是这条通道事后唯一的痕迹。
     */
    onMessage: (message) => {
      if (settled || isCandidateSettled(runId, candidateId)) return;
      // 轮号在闸门之后、分叉之前记：增量帧也带轮号，而它是「现在跑到第几轮」的实时证据
      if (message.subagentId === null) {
        latestMainRoundTrip = Math.max(latestMainRoundTrip ?? message.roundTrip, message.roundTrip);
      }
      if (message.chunk === 'delta') {
        streamingDelta.frameCount += 1;
        // 末帧累积正文长度：文本与思考块都算（签名/工具入参不进这条通道，故这里只有这两种块）
        streamingDelta.lastFrameChars = message.blocks.reduce(
          (total, block) => total + (block.type === 'text' || block.type === 'thinking' ? (block.text ?? '').length : 0),
          0,
        );
        broadcastCandidateMessage(runId, candidateId, message);
        return;
      }
      publishCandidateMessage(runId, candidateId, message);
    },
    /**
     * 子任务行与消息**共用一条记录流**（`messages.jsonl`，按 `type` 分流）：两者本来就来自同一条
     * 适配器回调，各开一份的代价是「一次运行要落两处、读两处，还得保证两处一致」。
     */
    onSubagent: (record) => {
      if (settled || isCandidateSettled(runId, candidateId)) return;
      publishSubagentRecord(runId, candidateId, record);
    },
  });
  runPromise.catch(() => {});
  try {
    const outcome = await Promise.race([runPromise, terminalReached]);
    /**
     * 已落终态（用户终止）之后：**再给适配器一个有限的交卷窗口**（`TERMINATION_GRACE_MS`）。
     *
     * 为什么要这一段（两难）：直接放弃的话，一个候选被终止时就拿不到适配器
     * 已经算出来的 `tokens`/`turns`（同一个夹具下从 `turns=17 / 501k tok` 变成两个 null，
     * 界面上那一行由「轮次 17」退回「未采集」）；而无限等下去就是「轮级状态永远挂在 running」
     * （适配器不响应 abort 时，一整轮卡在「执行中」，「开始」也被挡着）。
     * 这个窗口**不是执行上限**：它只在用户已经点过终止之后计时，且适配器**不响应停止信号**时
     * 也只是让这次收尾晚 5 秒——与 `turn.ts` 的释放宽限（`RELEASE_GRACE_MS`，同为 5 秒）同一条思路。
     * 等不到就按「未采集」收尾（`result === null`），绝不猜一个数出来。
     */
    result =
      outcome === 'terminal'
        ? await Promise.race([
          runPromise,
          new Promise<null>((resolve) => setTimeout(() => resolve(null), TERMINATION_GRACE_MS)),
        ])
        : outcome;
  } catch (error) {
    // 契约说 run() 返回 ok:false（不抛），但实现可能违例；违例也必须落成可读的 failed
    agentError = toServiceError(error);
  } finally {
    // 心跳的拆除点有**两个**：`setCandidateStatus` 落终态时当场拆（用户终止那条路，
    // 它不能等适配器交卷），这里只是兜底——正常走到这里时表里已经没有这个候选了（`stopCandidateHeartbeat` 幂等）。
    stopCandidateHeartbeat(key);
    // 唤醒器**刻意不在这里摘**：这个 finally 收的是候选阶段，而紧接着第 7 步还要
    // 评分，那一段用的是**同一个** `terminalReached`（经 `JudgeStageContext` 传下去）——在这里摘掉，
    // 评分阶段就拿到一条没人唤醒的 promise，用户终止后这个候选照样挂住。清理归 `runCandidate` 的 finally
    // （见 `clearCandidateRuntime`）：那才是「这一次行任务结束」的边界。
  }
  settled = true;
  const elapsedMs = Date.now() - startedAt;

  // 第 5 步：收集计量。采集不到就是 null，**绝不填 0**（0 token 与「没采到」含义相反）
  /**
   * **会话 id 先断言、再落库**：同一轮里同一个 id 不能出现在两个候选上。
   * 它挡的是**静默**的候选为污染——两个候选接着同一条会话跑，看起来只是「这一轮模型变笨了」，
   * 而分数的可信度已经没了；命中即 `SESSION_ID_SHARED`（我们自己的隔离漏了，不是用户输入的问题，
   * 也不是瞬时故障 ⇒ 不进重试表）。
   * 断言在写入**之前**：先写再查等于把污染留在了盘上。
   */
  const sessionId = result?.sessionId ?? null;
  if (sessionId !== null) assertSessionIdNotShared(runId, candidateId, sessionId);

  const measured = {
    tokens: result?.tokens ?? null,
    turns: result?.turns ?? null,
    // 终态**必须**写这一格：codex 的子线程用量与 claude 的子智能体用量都只在收尾才知道，
    // 而收尾那条 usage 事件会在几毫秒后被这里的 patchCandidate 覆盖（见 TurnFinalize 的注释）
    subagentTokens: result?.subagentTokens ?? null,
    // 轮次那一格的分量同理：codex 的子线程轮次只在收尾并进合计，
    // 只在事件里给数的话这一格会被这一次写入盖掉（真值在 `result.subagentTurns` 上）
    subagentTurns: result?.subagentTurns ?? null,
    /**
     * **候选侧「没答」**（三态）：`true` 没答 / `false` 答了 / **`null` 未记录**。
     *
     *   · 没有结果（这个候选没跑到那一步，或本身失败）⇒ `null`；
     *   · 跑成功且适配器**没交出任何正文** ⇒ `true`；
     *   · 跑成功且有正文 ⇒ `false`；
     *   · **跑失败 ⇒ `null`** —— 契约明说 `ok:false` 时 `finalText` **不保证是模型答复**
     *     （它可能装的是厂商的错误文案），拿它判「没答」会把一次失败读成一次空答复。
     *
     * 为什么不是两态：对**旧的**行我们并不知道当时有没有答，读成 `false` 等于断言「它答了」，
     * 而那恰好是要防的误读方向（空答复却照旧拿分的候选，回看时反而显示正常）。
     * 判据细节见 `contracts/src/run.ts` 上这一格的注释。
    /**
     * **键缺席 = 未记录**（照 `subagentTokens` / `subagentTurns` 那两条的既有写法：条件展开，
     * 不把「没采到」写成一个值）。两种「不写」：**没有结果**（`:2025` 那条 5 秒终止宽限 race 可达，
     * 注释明写「等不到就按『未采集』收尾」）、以及**运行失败**（契约明说此时 `finalText` 不保证是模型答复，
     * 拿它判「没答」会把一次失败读成一次空答复）。
     *
     * 判据「有没有正文」用 `=== null || trim() === ''`：**不依赖上游那条「空正文不进 `finalText`」的守卫**
     * （它由一致性套件拦）——夹具能造出空串与纯空白，判据就不该假定它们不会出现。
     */
    ...(result?.ok !== true
      ? {}
      : { emptyAnswer: !hasReplyBody(result.finalText) }),
    /**
     * **这个候选跑在哪条会话上**：消费方是第二期的追问（`resume` 要按它接回去），
     * 而「旧产物没有这一格」读出来是 `null`（契约的 `.default(null)`）⇒ 界面如实拒绝追问。
     * 与同段那三格同一条口径：适配器没采到就写 `null`，**绝不猜一个 id 出来**
     * （猜错的症状是「用户以为在追问、模型什么都不记得」）。
     */
    sessionId,
  };
  // 为什么失败 / 被终止的候选也测耗时：它是客观事实，且正是排查要看的东西（「它跑了多久」）；
  // token 与轮次只有适配器能给，故那两项在没结果时保持 null
  //
  // **`durationMs` 的口径 = 候选 agent 那一段的耗时，不含评分阶段**。两处理由：
  //   ① 有适配器结果时它是**适配器自报**的时长（不是我们掐表），而评分那一段没有对应物——
  //      把「适配器自报的秒数」加上「我们掐表的评分墙钟」会得到一个两种来源拼起来的数，
  //      这个数没有任何一处能解释得清；
  //   ② 它是界面上「耗时」那一列的口径，磁盘上已有按它记下的历史读数，改语义等于让新旧读数不可比。
  // 后果照实说明：开智能体评分的轮次里，评分本身也要跑一次 CLI（分钟级），那一截不在这个数里
  // ⇒ 横向比「耗时」时它是候选阶段的成本，不是这个候选的总墙钟。重新评分同样不动它
  // （`rescoreAttempt` 只跑评分，改它会把候选那段的时间换成一个只含评分的数）。
  /**
   * **已经落过终态的候选，耗时以那一刻的冻结值为准**（用户口径）。
   *
   * 用户按了终止之后，这一次收尾算出的数是「终止 + 收尾延迟」的墙钟；适配器迟到的自报值同理
   * （它是适配器自己跑到停下来的时长）。拿任何一个顶掉冻结值，等于把使用者已经看到停住的那个数
   * 再往上跳一次——终止与收尾之间可能隔着两分钟，那一段会被算进去。
   * 冻结值由 `setCandidateStatus` 落终态时写入；它缺席时（`preparing` 阶段就被终止、当时还没有心跳）
   * 退回心跳的当前读数。`judging` 期间被终止的候选不在此列：那时 `durationMs` 里已经是候选那一段的读数，
   * 冻结值本来就是它。
   */
  const { candidate: settledCandidate } = requireCandidate(runId, candidateId);
  const durationMs =
    (TERMINAL_CANDIDATE_STATUSES.includes(settledCandidate.status) ? settledCandidate.durationMs : null) ??
    result?.durationMs ??
    elapsedMs;
  /**
   * MCP 的两半证据**只构造一次**：观测格与「行该不该失败」读的必须是同一份
   * ——两处各拼一份，漂移的表现是「快照里记着 probe 没起来、行却照常出了分」。
   * `injected` 取的是**真的投送出去**的那一份（占位已解析、停用已剔除），`skipped` 是主动没投送的，
   * `invalid` 是**形状不对、连解析都没进**的（手改 `config.json` 那条路，见上面那两条 WARN）。
   */
  const mcpEvidence = { ...environment.mcp, vendor: mcpVendor } satisfies CandidateMcpEvidence;
  /**
   * 技能的两半证据**同样只构造一次**（观测格与「行该不该失败」读同一份，理由与 MCP 逐字相同）。
   * `installed` 取的是**真的装进去**的那一份：`skillsPlan` 已经过准入门与停用名单，
   * 而适配器侧落盘失败会让这个候选走另一条失败路径（`AGENT_SKILLS_UNAVAILABLE`，见适配器）。
   */
  const skillEvidence = { ...environment.skills, vendor: skillVendor } satisfies CandidateSkillEvidence;

  // 第 6 步：算 diff（三样合并），并按 diffBudgetBytes 裁剪
  const collected = collectDiff(prepared.workspacePath, prepared.baselineCommit);
  const clipped = truncateDiff(collected.text, settings.diffBudgetBytes);
  patchCandidate(runId, candidateId, {
    ...measured,
    durationMs,
    /**
     * 流式增量观测：**这里写的不是「有没有」而是「数到了几条」**——`frameCount === 0`
     * 明确表示「这一次观测到零增量帧」，与老数据的「没观测」（格缺席）是两件事（见契约那一格的 JSDoc）。
     * 中断行也走到这里（`Promise.race` 的宽限窗口结束后照常收尾）⇒ 半截正文虽然不落盘，
     * 「它当时写到哪」仍有据可查。
     */
    streamingDelta,
    /**
     * 「候选 MCP」观测格：逐台记 名称 / 来源 / 判据来源 / 结论。
     * 输入是两半——我们的注入集（含跳过名单）与厂商事件侧的证据——推导在 `candidate-mcp.ts` 里，
     * 本层只落盘（**判据不许是模型答复**：这一格一个字都不读消息流）。
     * 一个候选跑到这里（无论成败）就一定有值：`[]` 是「观测了、确实一台都没有」，不是「没观测」。
     */
    mcpServers: deriveCandidateMcpServers(mcpEvidence),
    /**
     * 「候选技能」观测格：逐条记 名称 / 来源 / 判据来源 / 结论。
     * `[]` 是「观测了、候选一条技能都没装」（用户把清单全停用是**有意义**的状态），
     * 与「没观测」（格缺席，评分行与老 `run.json`）是两件事。
     */
    skillInstall: deriveCandidateSkillInstall(skillEvidence),
    diff: {
      filesChanged: collected.filesChanged,
      insertions: collected.insertions,
      deletions: collected.deletions,
      truncated: clipped.truncated,
    },
  });
  publishCandidateEvent(runId, candidateId, {
    type: 'diff-summary',
    filesChanged: collected.filesChanged,
    insertions: collected.insertions,
    deletions: collected.deletions,
    truncated: clipped.truncated,
  });
  if (clipped.truncated) {
    // 被裁掉的文件必须留痕：否则「看不到的改动」会被评分模型当成「没改」
    const shown = clipped.droppedFiles.slice(0, 20).join('、');
    const more = clipped.droppedFiles.length > 20 ? ` 等 ${clipped.droppedFiles.length} 个文件` : '';
    publishCandidateEvent(runId, candidateId, {
      type: 'log',
      stream: 'stderr',
      text: `[编排] diff 超过上限 ${settings.diffBudgetBytes} 字节，已按文件裁剪；未送入评分模型的文件：${shown}${more}`,
    });
  }

  // 终止类结果优先判定（用户终止 > 适配器违约 > 适配器自报）
  const stop = classifyStop({
    userAborted: userAborted.has(key),
    result,
    agentError,
  });
  if (stop !== null) {
    settleStopped(runId, candidateId, stop);
    // **候选 agent 阶段的失败也要交回调用方**：`classifyStop` 的 `failed` 那一支
    // 走的是 `settleStopped`（不是抛异常），只返回 null 会让 `AGENT_FAILED` 这类瞬时失败
    // 永远进不了自动重试。`canceled` / `timed-out` 返回 null——用户意图与分钟级成本都不该自动再赌。
    return stop.status === 'failed' ? stop : null;
  }

  /**
   * **「必须装入」的 MCP 没起来 ⇒ 这个候选失败**。
   *
   * 为什么放在这里（终止类判定**之后**、评分**之前**）：
   *   · 用户终止 / 适配器违约比自己环境的毛病优先——那是更靠前的因果，而且它们的归因更具体；
   *   · 评分**不跑**：MCP 没起来说明这个候选的评测环境残缺（用户配的工具不在，模型只能另找路子），
   *     这种产出出分只会误导，且白花一次评分调用。
   *
   * 为什么是候选失败而不是警告：用户口径（map 边界 6）就是「配了却没装上 ⇒ 这个候选不算数」。
   * `unverified`（证据不足）**不在此列**——判据不成立绝不等于装上了，也绝不等于没有。
   *
   * ⚠️ **归因码刻意不进 `TRANSIENT_CANDIDATE_RETRY_CODES`**：配置 / 环境类失败重试没有意义，
   * 而重试一次 = 再下一遍 61 MB、再起一遍 MCP 进程。守卫见
   * `orchestrator-mcp.test.ts` 那条「不自动重试」（打开重试预算后 attempts 仍停在 1）。
   */
  const mcpFailure = mcpUnavailableMessage(mcpEvidence);
  if (mcpFailure !== null) {
    log.warn('候选有 MCP 未能启动，按候选失败收口（不自动重试）', {
      runId,
      candidateId,
      message: mcpFailure,
    });
    const outcome: CandidateOutcome = {
      status: 'failed',
      error: { code: AGENT_MCP_UNAVAILABLE, message: mcpFailure },
      exitReason: 'error',
      stage: 'agent',
    };
    settleStopped(runId, candidateId, outcome);
    return outcome;
  }
  /**
   * **厂商没认我们装的 skill ⇒ 这个候选失败**（判据三态里的 `missing`）。
   *
   * 与 MCP 那一条同处（终止类判定**之后**、评分**之前**），理由逐字相同：评分不跑是因为
   * 评测环境残缺（模型手里没有那条技能面），出分只会误导。
   *
   * ⚠️ 与 `AGENT_MCP_UNAVAILABLE` 同一个字符串、同一条处置：**刻意不进
   * `TRANSIENT_CANDIDATE_RETRY_CODES`**（装不进去不是瞬时故障，重试只是把同一个失败延后 3s × N）。
   * `unverified`（采不到厂商清单）**不在此列**——判据不成立绝不等于厂商没认。
   */
  const skillFailure = skillMissingMessage(skillEvidence, AGENT_LABELS[candidate.agentKind]);
  if (skillFailure !== null) {
    log.warn('候选有技能未被厂商认下，按候选失败收口（不自动重试）', {
      runId,
      candidateId,
      message: skillFailure,
    });
    const outcome: CandidateOutcome = {
      status: 'failed',
      error: { code: AGENT_SKILLS_UNAVAILABLE, message: skillFailure },
      exitReason: 'error',
      stage: 'agent',
    };
    settleStopped(runId, candidateId, outcome);
    return outcome;
  }

  // 这里不需要 `if (agentError !== null) throw agentError;`：classifyStop 在 agentError 非 null 时
  // 必定返回非 null（违约分支排在 `result === null` 之前），那一候选是**不可达**的——留着会让人以为
  // 违约不存在第二条兜底路径：违约的归因与 error 事件都在 classifyStop → settleStopped 这一条路上。

  /**
   * **队列非空 ⇒ 这个候选先不收场**（在评分之前，因为候选那一段还没结束）。
   *
   * 判据是「还没投递的人工消息」而不是「表里有条目」：已经交出去的那些不归我们管了
   * （厂商会不会在下一轮交给模型是它的事），而一条**投不出去**的消息必须给一个收场时刻。
   *
   * **分派按能力档**（`resolveIdleWithPending`）：声明了「已收工的一轮还能被唤起来接着投」
   * **且**我们接了那条唤醒路径 ⇒ 起新一轮；否则等这一批的预算。今天没有一家接了唤醒路径
   * ⇒ 四家一律走预算。**绝不假装投递成功**：没接通的路径不会让条目悄悄变成「已送达」。
   *
   * 起算点就是**这一刻**（适配器刚刚收工、只剩队列），不是条目自己的 `createdAt`——
   * 那会把一轮跑 30 分钟时的一条正常排队项误杀。
   *
   * **与提问应答面不互斥**：两格可以同时开着——这一刻这个候选在等两样东西（模型弹层里等人答一句、
   * 队列里还有人话没投出去）。两条通道各行其是，收场时**一起收**：挂起表由它自己的候选终止订阅收
   * （`ask-user.ts`），队列由 `setCandidateStatus` 落终态那一支收（见那里的注释）。
   */
  if (run.injectMessages === true && hasPendingInjectMessages(runId, candidateId)) {
    const dispatch = resolveIdleWithPending({
      declaration: agentProvider.metadata.turnInjection,
      // 第二期的 `followUpCandidate` 从这里接进来；没有它时任何一家都不许走唤醒那一支
      wake: null,
    });
    if (dispatch === 'wake') {
      log.info('这个候选还有人话没投出去，且这一家能唤醒已收工的一轮：交回调用方起新一轮', { runId, candidateId });
      return null;
    }
    const waiting = await waitForInjectQueue({ runId, candidateId, signal: controller.signal });
    log.info('人工消息等待窗口落定', { runId, candidateId, outcome: waiting });
    if (waiting === 'canceled') return null;
  }

  // 第 7 步：评分。通路的选择、尺子的解析、配置快照的取法全部收在 runJudgeStage 里——
  // 完整跑一行与「重新评分」共用它，两处各写一遍必然漂移。
  // `setCandidateStatus(…, 'judging')` 只在 runJudgeStage 里：留在这里会变成第二处状态写入点
  // （static-assertions.test.ts 盯的就是这个）。
  const { candidate: beforeJudging } = requireCandidate(runId, candidateId);
  if (TERMINAL_CANDIDATE_STATUSES.includes(beforeJudging.status)) {
    log.debug('行已被同步终止，跳过评分', { runId, candidateId, status: beforeJudging.status });
    return null;
  }

  let score: ScoreResult;
  try {
    score = await runJudgeStage({
      runId,
      candidateId,
      run,
      testCase,
      workspacePath: prepared.workspacePath,
      baselineCommit: prepared.baselineCommit,
      agentKind: candidate.agentKind,
      diffText: clipped.text,
      diffSummary: {
        filesChanged: collected.filesChanged,
        insertions: collected.insertions,
        deletions: collected.deletions,
        truncated: clipped.truncated,
      },
      controller,
      // 候选阶段那个唤醒器的**同一个** promise：评分阶段也要能被「用户终止」唤醒
      terminalReached,
    });
  } catch (error) {
    if (error instanceof JudgeAgentError) {
      // 智能体自身的终止 / 失败：AGENT_* 不是契约的 ErrorCode，走这条专用映射
      settleAgentJudgeStop(runId, candidateId, error);
      // 与候选阶段同一条口径：**评分阶段的 failed 也要交回调用方**（`JUDGE_PARSE_FAILED` /
      // 上游 5xx 都从这里出去），否则「评分失败自动重试整个候选」这条出口就是死的；
      // canceled / timed-out 仍然返回 null（用户意图 / 分钟级成本，不自动重试）
      const { candidate: settledCandidate } = requireCandidate(runId, candidateId);
      return settledCandidate.status === 'failed'
        ? { status: 'failed', error: settledCandidate.error, exitReason: 'error', stage: 'judge' }
        : null;
    }
    // 配置缺失（未配评分模型 / 未配评分智能体 / 协议不兼容）与解析失败：交给 runCandidate 的兜底落 failed
    throw error;
  }

  const { candidate: afterJudging } = requireCandidate(runId, candidateId);
  if (TERMINAL_CANDIDATE_STATUSES.includes(afterJudging.status)) {
    // 评分是在用户终止之后才返回的：状态保持 canceled（用户意图优先），分数只记进日志
    publishCandidateEvent(runId, candidateId, { type: 'score', score });
    log.warn('行已被终止，评分结果只记入事件日志', { runId, candidateId, status: afterJudging.status });
    return null;
  }

  // 第 8 步：落盘（分数 → 状态 → end，顺序即事件日志里的顺序）
  patchCandidate(runId, candidateId, { score });
  publishCandidateEvent(runId, candidateId, { type: 'score', score });
  setCandidateStatus(runId, candidateId, 'judged');
  publishCandidateEvent(runId, candidateId, { type: 'end', exitReason: 'completed' });
  return null;
}

/** 在途的重新评分任务（键是 `runId:candidateId`）：`drainRunningTasks` 也要等它们 */
const rescoreTasks = new Map<string, Promise<void>>();

/** 在途的单个候选重新执行任务（键是 `runId:candidateId`）：与重评同一形状，`drainRunningTasks` 也要等它们 */
const retryTasks = new Map<string, Promise<void>>();

/** 这一轮还有没有「上一次的运行还没收尾」的任务：轮级任务 + 候选级三条在途表 */
function hasUnsettledWork(runId: string): boolean {
  if (runTasks.has(runId)) return true;
  const prefix = `${runId}:`;
  for (const key of [...retryTasks.keys(), ...rescoreTasks.keys(), ...followUpTasks.keys(), ...candidateAborts.keys()]) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * 「这一轮此刻可以被改 / 被删吗」的纵深守卫：还有在途任务就抛 `CONFLICT`。
 *
 * 为什么 `hasLiveCandidates` 之外还要它：那条判据读的是**快照**，而行刚落终态、任务还在收尾
 * （`finally` 还没跑）的那一拍，快照上确实「没有活」。这条守卫与 `retryCandidate` 里既有的那条
 * （`candidateAborts.has(key) || retryTasks.has(key)`）同源，只是把范围从「这个候选」放大到「这一轮」。
 *
 * ⚠️ 四个子句里 `runTasks.has(runId)` 这一条**今天构造上不可达**：`startRun` 的收尾把 `finalizeRun`
 * 与 `runTasks.delete` 放在**同一个同步片段**里（`.finally` 的内层 `finally`，两步之间没有 await），
 * 单线程下没有别的代码能在那一拍插进来观察它。留着它是给将来的异步改造兜底（收尾里一旦出现 await，
 * 那一格立刻变成真实窗口）——**不要**为了「让它可达」在生产代码里开缝、加延迟或加测试钩子。
 * 另外三条（`retryTasks` / `rescoreTasks` / `candidateAborts`）不受此说影响：它们对应的是候选级任务真实的在途期。
 */
export function assertRunMutable(runId: string): void {
  if (hasUnsettledWork(runId)) {
    throw new ServiceError('CONFLICT', `这一轮上一次的运行还没收尾（${runId}）：请稍候再试，或先终止它`);
  }
}

/**
 * 删除一轮评测：**分两步且顺序是承重的**。
 *   ① 删 `run.json` —— 这是用户按下去要的那件事（列表立刻干净）。快照是列表的唯一真相源，
 *      先删它，就永远不可能出现「回收失败了但这一轮还在列表里」这种半吊子状态。
 *   ② `rmSync` 整个 `{workspaceBase}/{runId}/` —— 回收候选工作区与事件日志。
 *      为什么不整目录一把删：`rmSync` 的内部遍历顺序不保证，中途 EPERM 会让
 *      「快照到底删没删」变成不确定。拆开之后，①的结果是确定的。
 *
 * ②失败**只 WARN 并如实回报**（`workspaceRemoved: false`），不报成删除失败：与 `removeCaseCache`
 * 同一处置精神——快照已删＝用户要的结果已达成，剩下的失败是磁盘回收问题（Windows 上文件被占用）；
 * 报成「删除失败」会让用户再点一次，而那一轮已经不存在了，他只会拿到 404。
 *
 * 路径取 `run.workspaceBase`（这一轮**自己**记录的根）而不是当前 `settings.workspaceRoot`：
 * 用户在评测期间改过工作区根目录时，这一轮连读都读不到（`getRun` 只扫当前根 ⇒ 上面先抛 NOT_FOUND），
 * 更不该按当前根去猜一个可能同名、却属于别人的目录。
 */
export function deleteRun(runId: string): { workspaceRemoved: boolean } {
  const run = getRunForWrite(runId);
  if (hasLiveCandidates(run)) {
    throw new ServiceError('CONFLICT', `这一轮还有候选在运行（${runId}）：请先终止它，再删除`);
  }
  assertRunMutable(runId);

  const dir = runDir(run.workspaceBase, runId);
  const snapshot = runSnapshotFile(run.workspaceBase, runId);
  try {
    rmSync(snapshot, { force: true });
  } catch (error) {
    // 快照删不掉＝用户要的那件事没发生：必须如实抛（中文原因，与 saveRun 的失败面同口径）
    throw new ServiceError(
      'INTERNAL',
      `评测快照删除失败（${snapshot}）：${error instanceof Error ? error.message : String(error)}`,
      { cause: error, context: { runId, snapshot } },
    );
  }
  // 快照没了就把记忆一起清掉：留着它，`getRunForWrite` 还会把这一轮解析回旧根
  forgetRunRoot(runId);

  let workspaceRemoved = true;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    workspaceRemoved = false;
    log.warn('候选工作区回收失败（评测已删除，产物残留）', {
      dir,
      reason: error instanceof Error ? error.message : String(error),
    });
  }

  log.info('评测已删除', { runId, workspaceRemoved, workspaceBase: run.workspaceBase });
  return { workspaceRemoved };
}

/**
 * 单个候选**执行**（内部名保留 `retry`，界面文案按候选状态分叉：没跑过 = 「开始执行」、
 * 跑过 = 「重新执行」；没跑过的候选也能单跑）：
 * 只把**这个候选**的 agent 与评分整段跑一遍。
 *
 * 与 `rescoreCandidate` 的分工（两者在界面上是两个按钮）：
 *   · `rescoreCandidate` = 保留候选产出，只重跑**评分**那一步（几十秒）；
 *   · `retryCandidate`   = 连候选 agent 一起跑（分钟级）。
 * 两者今天**可用面仍然不同**：后者还要求「跑过一次且有产出」（没有工作区就没有可复评的东西）。
 *
 * 四条口径：
 *   1. **只动这个候选**：不重跑别的候选、不改轮级 `executionMode`、**不推进串行队列**——
 *      接口原话是「单个评测项执行的失败或评分失败支持重试」，用户口径又补了半句
 *      「只执行当前候选项，不要完成后重新执行下方已经执行过的候选项」。「开始」按钮回答不了这个
 *      问题：它的语义是**所有可执行候选**（`isRunnableCandidate`），想单独跑三个候选里的第二个候选时它会顺带把
 *      失败过的候选一起重跑。本出口就是那个「只跑它」的入口，**交付时也得是**（守卫见
 *      `orchestrator-single-candidate.test.ts` 里那条「其他两个候选逐字未变」）。
 *   2. **同步落状态、异步跑任务**（与 `rescoreCandidate` / `startRun` 同一形状）：HTTP 立刻拿到
 *      「已经在准备中」的快照，界面靠 SSE 与轮询追进度；
 *   3. **与在途执行互斥**：`candidateAborts`（或 `retryTasks`）里已经有这个候选 ⇒ 抛 `CONFLICT`。
 *      这一条不是礼节，而是防「两条执行同时改同一候选的状态」——那会让 `settleStopped` 的
 *      「终态优先」守卫失效（它只看**当前**状态，而另一条执行刚把状态改回非终态）。
 *      它**只**约束这个候选：本轮**别的**行在跑不拦（用户口径「单候选执行就是要现在只跑它」），
 *      与「手动点重新执行」原本的风险同级，不是新增的。
 *   4. **可用判据是 `canRunCandidate`**（不在跑就放行，包含**没跑过**的候选）。
 *      `canRetryCandidate` 只剩「这次是重跑还是首跑」这一个用途——它决定界面文案与确认框措辞，
 *      不再决定能不能跑：
 *        · 跑过（有可比基线 + 有产出）：整段重跑，分钟级成本由 `Popconfirm` 拦一次；
 *        · 没跑过（`pending` / `skipped`）：就是这一次的首跑，工作区从零准备。
 *
 * `attempts` **不在这里重置**：它由 `runCandidateAttempt` 累加（「这个候选走过几次尝试」是累计事实——
 * 没跑过的候选从 0 起算，于是「首跑」与「重跑」在这本账上自然分得开）。
 */
export function retryCandidate(runId: string, candidateId: string): EvalRun {
  const { run, candidate } = requireCandidate(runId, candidateId);
  const key = candidateKey(runId, candidateId);

  // 判据顺序与 `rescoreCandidate` 一致：正在跑的先判——它的处置是「先去终止」，与「等它收尾」完全不同
  if (isRunningCandidate(candidate.status)) {
    throw new ServiceError('CONFLICT', `该候选正在运行中（${CANDIDATE_STATUS_LABELS[candidate.status]}）：请先终止它，再执行`);
  }
  if (candidateAborts.has(key) || retryTasks.has(key)) {
    throw new ServiceError('CONFLICT', '该候选上一次的运行还没收尾，请稍候再试');
  }
  if (!canRunCandidate(candidate)) {
    throw new ServiceError('CONFLICT', retryRefusal(candidate));
  }
  // 这一次是「首跑」还是「重跑」——只影响文案与事件标记，不影响能不能跑（见函数头第 4 条）
  const rerun = canRetryCandidate(candidate);

  const config = loadConfig();
  // 题面没有快照进 run.json（只冗余了 caseTitle / repoPath / commitHash；**评分表已经在快照里**，
  // 见 run.ts 的 `EvalRunSchema.rubric`），
  // 与 `startRun` / `rescoreCandidate` 同一条口径：用例被删了就只能看、不能跑。
  if (readCase(run.caseId) === null) {
    throw new ServiceError('CONFLICT', `用例已删除（${run.caseId}），无法执行该候选；历史记录仍可查看`);
  }

  /**
   * 入口区（落状态 → 起任务）必须能整体回退：`candidateAborts` 里的条目现在是「不可并发」的判据，
   * 而 `runCandidate` 的 `finally` 只在任务真的起来之后才会清它。中间任何一步抛（磁盘满 / 快照被删）
   * 都会把这个候选留成「终态 + 一个活着的条目」⇒ 此后它再也执行不了。
   * 与 `rescoreCandidate` 的入口区是**同一个处置**（失败就该是「什么都没发生」）。
   */
  try {
    setCandidateStatus(runId, candidateId, 'preparing', { error: null });
    publishCandidateEvent(runId, candidateId, {
      type: 'log',
      stream: 'stdout',
      text: rerun
        ? '[重新执行] 用户请求重跑这个候选（候选智能体与评分都会重跑；本轮其他行不动）'
        : '[开始执行] 用户请求单跑这个候选（只跑这一个候选，本轮其他行不动）',
    });
  } catch (error) {
    clearCandidateRuntime(runId, candidateId);
    throw error;
  }
  log.info(rerun ? '单个候选重新执行' : '单个候选首次执行', {
    runId,
    candidateId,
    agentKind: candidate.agentKind,
    modelId: candidate.modelId,
  });

  const task = runCandidate(runId, candidateId)
    .catch((error: unknown) => {
      // `runCandidate` 自己保证不抛，走到这里说明是编排自身的 bug：记下来，但不能把行留在非终态
      log.error('单候选执行任务异常退出（候选级已兜底，不应发生）', {
        runId,
        candidateId,
        reason: toServiceError(error).message,
      });
    })
    .finally(() => {
      retryTasks.delete(key);
      // 补一次轮收尾：单候选执行成功之后 `partial` 该翻回 `done`（`finalizeRun` 自带「还有行在跑就
      // 什么都不做」的守卫，正在跑别的候选时调它是安全的）
      try {
        finalizeRun(runId);
      } catch (error) {
        log.error('单候选执行后的轮收尾失败（该轮可能停在 partial）', {
          runId,
          reason: toServiceError(error).message,
        });
      }
    });
  retryTasks.set(key, task);

  // 重新读一次快照再返回：POST /retry 拿到的必须是「已经在准备中」的状态
  return getRunForWrite(runId);
}

/**
 * 不可单跑的**具体**原因。判据只有 `canRunCandidate` 一份（「不在跑」），而**在跑那一条由调用方先拦**
 * （它有自己的处置：先去按「终止」）——所以走到这里只可能是**竞态**：读快照时不在跑、
 * 落状态前那一拍它跑起来了。留一句话是为了那一刻不放行（放行的代价是两条执行同时改一候选的状态），
 * 而不是为了穷举情形。
 *
 * 「没跑过」（`baselineCommit === ''` / `diff === null`）**不是**拒绝理由：
 * 没跑过的候选就是这次的首跑，界面上的按钮文案此时是「开始执行」。
 * `candidate` 这个参数今天只用于**叙述**（调用方已经判过一轮），留着它是因为下一版判据若再加条件，
 * 这里要能原地点出是哪一格拦下的。
 */
function retryRefusal(candidate: EvalCandidate): string {
  log.debug('单候选执行被拒（判据与快照之间发生了竞态）', { status: candidate.status });
  return '该候选此刻不能单跑（状态刚变化过）：请稍候再试，或先终止正在运行的这个候选';
}

/**
 * 不可重评的**具体**原因（逐条点名，不要笼统地说「不能重评」——使用者要知道下一步做什么）。
 * 判据本身与界面共用 `canRescoreCandidate`（contracts），这里只负责把「为什么不行」翻译成人话。
 *
 * **判据只有一个出处**：本函数先问 `canRescoreCandidate(candidate)`，它说可以就直接放行，
 * 说不行才去逐条找原因。这样「界面可点、点下去 409」这条漂移在结构上不可能发生——
 * 而下面那串 if 只是**文案**，即使将来判据加了条件而这里没跟上，也会落到最后那条笼统拒绝上
 * （宁可给一句笼统的原因，也不能放行）。
 *
 * `settling` 是**编排层独有的一个面**（其它几条都是「行字段」上的），界面的 `canRescoreCandidate`
 * 看不见它（它只看行字段）：
 * `candidateAborts` 里还有这个候选的条目、而**行已经是终态** ⇒ 上一次运行虽然落了终态、却还没收尾
 * （`runCandidate` 的 finally 还没跑）。这个窗口真实存在且可达，两条路都能进去：
 *   · 适配器响应 abort 需要时间（它可能正卡在等待上游响应上）；
 *   · 评分调用响应 abort 也需要时间（文本通路的 signal 已接上，但中止不是瞬时的）。
 * 判据不看 `error` / `error.stage` 之后，进得来这个窗口的候选是「**跑过一次且有产出**
 * 的任意终态」——典型形状：评分落了 `failed` 之后 `runCandidate` 还在自动重试的循环里
 * （`candidateAborts` 的条目还在，行已经是 `failed`）。放它进去就是下面这条竞态：
 * 重评把状态推回 `judging` ⇒ 迟到的旧任务调 `settleStopped` / `settleFailed`，而它们的
 * 「终态优先」守卫只看**当前**状态（刚被重评改成非终态）⇒ **再落一次终态**、把重评踩掉；
 * 重评自己的终态复检随后只把分数记进日志，而用户还会看到终止按钮失灵
 * （`runCandidate` 的 finally 已经把重评那把控制器删了）。故这个窗口必须**拒之门外**，而不是并发。
 * 判据排在「正在运行中」**之后**（顺序的理由见下面那句注释）。
 */
function rescoreRefusal(candidate: EvalCandidate, options: { settling: boolean }): string | null {
  // **顺序要紧**：正在跑的候选先判。它在 `candidateAborts` 里**必然**有条目（控制器是开跑前登记的），
  // 把 `settling` 放在前面会让「正在跑」的候选拿到「上一次的运行还没收尾」——而那一候选的处置
  // 完全相反（该去按「终止」，不是干等）。顺序颠倒时「把『正在运行中』的候选挡下来，并指向终止」
  // 那条用例会立刻以 `got '该候选上一次的运行还没收尾'` 变红。
  if (isRunningCandidate(candidate.status)) {
    return `该候选正在运行中（${CANDIDATE_STATUS_LABELS[candidate.status]}）：请先终止它，再重新评分`;
  }
  // 到这里行已经是终态：`candidateAborts` 里还有条目只可能是**上一次运行还没收尾**（见函数头的注释）
  if (options.settling) {
    return '该候选上一次的运行还没收尾，请稍候再试';
  }
  // 判据（与界面同一份）。它说可以就放行，说不行才往下找原因；
  // 下面每条 if 都**必须**只覆盖判据的三个条件之一（顺序也一致），界面上有同样两条、**同义但不逐字**
  if (canRescoreCandidate(candidate)) return null;
  if (candidate.baselineCommit === '') {
    return '该候选的工作区未就绪（准备阶段没有成功过）：请先点「开始」重跑该候选';
  }
  if (candidate.diff === null) {
    return '该候选没有可用于复评的改动（候选 agent 阶段没有跑完）：请先点「开始」重跑该候选';
  }
  // 判据说不行、但上面两条都对不上：只有判据**将来新增条件**时才会走到这里（今天不可达）——
  // 照样拒绝，放行的代价是那一次 409 竞态
  return '该候选当前不可重新评分：请先点「开始」让它完整跑过一次';
}

/**
 * 重新评分：在**该候选现有工作区**上重跑评分步骤，不重跑候选 agent、不重建工作区、不改分支、不动 diff 摘要。
 *
 * 三条口径：
 *   1. **模式沿用 `run.useAgentJudge`**：一轮里只有一把尺子，行间分数才可比。
 *      评分模型走 `resolveJudgeRoute` 的**当前配置**（只有全局默认这一个来源），于是「到设置页换个评分模型
 *      再点重新评分」天然生效，不需要新的选择器；
 *   2. **先清空该候选的分数与失败归因再重算**（与 `runCandidateAttempt` 的 `preparing` 重置同口径）：
 *      界面停在「评分中」却还挂着上一次的分数，会让人以为已经出分了。
 *      （重评失败会丢掉上一次的分数，历史仍在事件日志的 `score` 事件里）；
 *   3. **同步落状态、异步跑任务**（与 `startRun` 同一形状）：HTTP 立刻拿到「已经在评分中」的快照，
 *      界面靠 SSE 与轮询追进度。
 *
 * 与 `startRun` 的**一处有意不对称**：`startRun` 靠 `runTasks.has(runId)` 天然挡住「上一轮还在收尾」，
 * 而重评不在 `runTasks` 里（它不是一轮的执行）——它的对应物是 `candidateAborts` 里那个条目，
 * 判据落在 `rescoreRefusal` 的 `settling`（见那里的长注释：放进去会与迟到的旧任务抢状态）。
 *
 * 为什么在这里补一次 `finalizeRun`（见任务收尾的 `.finally`）：补完最后一个失败行之后，轮状态该从
 * `partial` 翻回 `done`，而这一次重评**不在** `runTasks` 里（那是轮级任务的集合），
 * `startRun` 的收尾够不着它。`finalizeRun` 自带「还有行在跑就什么都不做」的守卫，故它在这里是安全的。
 */
export function rescoreCandidate(runId: string, candidateId: string): EvalRun {
  const { run, candidate } = requireCandidate(runId, candidateId);
  const key = candidateKey(runId, candidateId);
  // `candidateAborts` 里有条目 = 上一次运行还在收尾（见 rescoreRefusal 的 `settling`）：那一刻放行会与
  // 迟到的旧任务抢状态。这是**编排层独有的判据**，`canRescoreCandidate`（界面那份）看不见它——
  // 于是可能的形态是「界面可点、点下去 409」，与其它拒绝原因同一处置（界面按 reasons 给 Tooltip）。
  const refusal = rescoreRefusal(candidate, { settling: candidateAborts.has(key) });
  if (refusal !== null) throw new ServiceError('CONFLICT', refusal);

  const config = loadConfig();
  const testCase = readCase(run.caseId);
  if (testCase === null) {
    // 题面没有快照进 run.json（只冗余了 caseTitle / repoPath / commitHash；**评分表已经在快照里**，
    // 见 run.ts 的 `EvalRunSchema.rubric`）
    throw new ServiceError('CONFLICT', `用例已删除（${run.caseId}），无法重新评分；历史记录仍可查看`);
  }

  const controller = new AbortController();
  const mode = run.useAgentJudge ? '评分智能体' : '评分模型';
  /**
   * 入口区（登记控制器 → 写标记事件 → 写状态）**必须能整体回退**。
   *
   * 为什么：`candidateAborts` 里的条目现在是**不可重评**的判据（上面那条 `settling`），
   * 而这三步里任何一步抛（磁盘满 / 快照被删 / 目录形状非法）都会让这个候选**带着一个活着的条目
   * 停在终态**——此后它再也重评不了，且没有任何东西会去清那个条目（只有 `clearCandidateRuntime` 会，
   * 而它挂在重评任务的 finally 上，任务压根没起来）。修复前这不是问题（条目只影响 abort），
   * 修复后它会把一次落盘失败放大成「这个候选永久不可重评」。
   * 处置：整段 try/catch，失败即 `clearCandidateRuntime` 抹掉入口区的全部痕迹再抛——失败就该是
   * 「什么都没发生」，而不是「留下一把永远打不开的锁」。
   * 注意**顺序没变**（登记 → 标记 → 状态）：取消窗口里「先有控制器、后有状态」与候选阶段同形，
   * 且标记事件排在状态之前，日志里仍是「先说要重评、再说进入评分中」。
   */
  try {
    // 与 runCandidateAttempt 同一把钥匙：于是「终止」按钮（abortCandidate）在重评**真正可被中止的那一段**有效，
    // 不需要新入口。**两条通路的中止语义一致**：文本通路也拿到了 signal，
    // 于是按终止会真的切断那次调用——差别只剩「中止不是瞬时的」这一点。
    candidateAborts.set(key, controller);

    publishCandidateEvent(runId, candidateId, {
      type: 'log',
      stream: 'stdout',
      text: `[重新评分] 用户请求重新评分（模式：${mode}），本次不重跑候选智能体`,
    });
    setCandidateStatus(runId, candidateId, 'judging', { error: null, score: null });
  } catch (error) {
    clearCandidateRuntime(runId, candidateId);
    throw error;
  }
  log.info('重新评分', { runId, candidateId, mode });

  // `run` 是**刚刚读到的**那一份快照：`runJudgeStage` 按它的 `useAgentJudge` 选通路。
  // 不复用 `runCandidateAttempt` 闭包里的任何东西——那会拿一份陈旧的轮级开关去评分。
  const task = rescoreAttempt({ runId, candidateId, run, testCase, candidate, controller })
    .catch((error: unknown) => {
      // 候选级已兜底，走到这里说明是编排自身的 bug：记下来，但不能把行留在非终态
      log.error('重新评分任务异常退出（候选级已兜底，不应发生）', {
        runId,
        candidateId,
        reason: toServiceError(error).message,
      });
    })
    .finally(() => {
      clearCandidateRuntime(runId, candidateId);
      // 补一次轮收尾：补完最后一个失败行之后 partial 该翻回 done（`finalizeRun` 自己有「还有行在跑就
      // 什么都不做」的守卫，正在跑别的候选时调它是安全的）
      try {
        finalizeRun(runId);
      } catch (error) {
        log.error('重新评分后的轮收尾失败（该轮可能停在 partial）', {
          runId,
          reason: toServiceError(error).message,
        });
      } finally {
        rescoreTasks.delete(key);
      }
    });
  rescoreTasks.set(key, task);

  // 重新读一次快照再返回：POST /rescore 拿到的必须是「已经在评分中」的状态
  return getRunForWrite(runId);
}

/** 重评的执行体：跑评分 → 终态复检 → 落盘（失败面与完整跑一行**逐条同形**） */
async function rescoreAttempt(input: {
  runId: string;
  candidateId: string;
  run: EvalRun;
  testCase: TestCase;
  candidate: EvalCandidate;
  controller: AbortController;
}): Promise<void> {
  const key = candidateKey(input.runId, input.candidateId);
  /**
   * 重评这条旁路**没有**现成的唤醒器可用（它不在 `runCandidateAttempt` 里，那个是完整跑一候选的闭包），
   * 故在这里自己造一个并注册——与 `runCandidateAttempt` 的那两个候选逐字同形，评分阶段才能同样被终止唤醒
   * （两条路同形）。注册必须在**本函数第一个 `await` 之前**（async 函数体同步执行到第一个
   * await 为止）：`rescoreCandidate` 刚把行落成 `judging`，那一拍与这里是同一个同步片段，中间插不进
   * 「用户终止」——注册晚一步就会漏掉那次唤醒。
   */
  let wakeOnTerminal: (() => void) | undefined;
  const terminalReached = new Promise<'terminal'>((resolve) => {
    wakeOnTerminal = () => resolve('terminal');
  });
  terminalWaiters.set(key, () => wakeOnTerminal?.());
  try {
    const score = await runJudgeStage({
      runId: input.runId,
      candidateId: input.candidateId,
      run: input.run,
      testCase: input.testCase,
      workspacePath: input.candidate.workspacePath,
      baselineCommit: input.candidate.baselineCommit,
      agentKind: input.candidate.agentKind,
      // 第 6 步那一份没有落在快照里（快照只存计数摘要）：这里传 null，由评分阶段自己现算
      diffText: null,
      // 改动摘要同样传 null：评分阶段现算的那一份 `truncated` 恒为 false（它只用于计数对照），
      // 把它写回 `candidate.diff` 会让「diff 已截断」这个徽标凭空消失。`candidate.diff` 属于候选阶段，
      // 重评一个字都不动它。
      diffSummary: null,
      controller: input.controller,
      terminalReached,
    });

    const { candidate: afterJudging } = requireCandidate(input.runId, input.candidateId);
    if (TERMINAL_CANDIDATE_STATUSES.includes(afterJudging.status)) {
      // 用户终止之后评分才返回：状态保持 canceled（用户意图优先），分数只记进日志
      publishCandidateEvent(input.runId, input.candidateId, { type: 'score', score });
      log.warn('行已被终止，重新评分的结果只记入事件日志', { runId: input.runId, candidateId: input.candidateId });
      return;
    }

    patchCandidate(input.runId, input.candidateId, { score });
    publishCandidateEvent(input.runId, input.candidateId, { type: 'score', score });
    setCandidateStatus(input.runId, input.candidateId, 'judged');
    // `exitReason` 用 'rescored' 而不是 'completed'：日志里两次 `end` 必须能区分是哪一次
    publishCandidateEvent(input.runId, input.candidateId, { type: 'end', exitReason: 'rescored' });
  } catch (error) {
    if (error instanceof JudgeAgentError) {
      settleAgentJudgeStop(input.runId, input.candidateId, error);
      return;
    }
    // 重评只跑评分那一段：这里出去的每一笔失败都发生在评分阶段（`error.stage` 的叙述口径要靠它）
    settleFailed(input.runId, input.candidateId, toServiceError(error), null, 'judge');
  }
  // 唤醒器不在这里摘（同 `runCandidateAttempt` 候选阶段那一段的理由）：清理点统一在 `clearCandidateRuntime`
  // ——`rescoreCandidate` 的任务 finally 会调它，两条路因此共用同一个边界
}

/* ===================================================================================================
 * 人工追问（对**已经跑过**的候选：接着同一段上下文再跑一段）
 *
 * 与 `runCandidate` 的关系是**同一面镜子的反向**，四条不许互换：
 *
 *   ① **不 prepare**：`runCandidateAttempt` 的第一件重活是 `prepareCandidateWorkspace`
 *      （`resetCandidateDir → clearCandidateArtifacts` 整删 `workspace/` + `.agenthome/` + `.judgehome/`），
 *      而 `.agenthome` 正是 cc 的 `CLAUDE_CONFIG_DIR`、codex 的 `CODEX_HOME`、pi 的会话落点
 *      ⇒ 走那条路等于**把要续接的会话删掉**（症状是「追问之后智能体什么都不记得了」，静默且像模型变笨）。
 *      追问复用 `candidate.workspacePath` 与既有的 `.agenthome`（两者跑完都还在盘上），会话从
 *      `candidate.sessionId` 填进 `AgentRunInput.resume`。
 *   ② **计量是「这个候选的累计产出」**（与 `runCandidate` 的「本次尝试的产出」相反、**不可互换**）：
 *      `tokens` / `turns` / `durationMs` **累加**；`diff` 天然相对 `baselineCommit` 累计（工作区没重置，
 *      不需要额外动作）；`score` 由收尾那次自动重评**覆盖**；**`attempts` 不变**——它答的是
 *      「这个候选走过几次尝试」，而追问没有「从头」。
 *   ③ **状态照样走 `preparing`**：不是为了好看，而是要复用那一段已经验证过的竞态处置
 *      （落状态 → 让出事件循环 → **复检终止**）：不复检的话，让出期间到达的 `abort` 会漏掉，
 *      之后无条件落 `running` 会把行从 `canceled` **复活**并写出第二条 `end`。
 *   ④ **收尾无条件重评**：不改成「只在 diff 有变化时重评」——那会让「这一次为什么没重评」变成
 *      一个需要解释的分支，而评分通路本来就有「没拿到分则只留痕、真因优先」的兜底。
 *
 * 两处**如实登记的边界**：
 *   · **提问应答面（`run.askUser`）在追问这一段不开**：模型这一轮问不出「等人答一句」那个工具。
 *     它是另一条独立的面（挂起表 + 三个端点），与「追问」不是同一件事，要开得单独定口径；
 *   · **注入面（`run.injectMessages`）照开**：追问这一段行在跑，人就能往这一轮送话（契约里
 *     续接与注入正交）。开闸时适配器照常拿到端口，队列照常在候选段收尾时等这一批的预算。
 *
 * 拒绝面（`followUpRefusal`）各给一句可直接展示的中文原因，**都不许静默从头跑**：
 * 没有可续接的会话 / 工作区已被删除 / 用例已删除 / 追问带的附件不存在 / 这一家不支持续接；
 * 另有两档互斥：正在运行中的候选走「输入区排队」那条路，上一次运行还没收尾的候选走「稍候再试」。
 *
 * ⚠️ **静态护栏**（`static-assertions.test.ts`）：这一节里不许出现对 `runCandidate` / `retryCandidate` 的调用
 * （`retryCandidate` 是同一条歧路的一跳之隔：它内部就是 `runCandidate`，同样会重建工作区）。
 * =================================================================================================== */

/** 追问入参：人写的那句话 + 随它一起发的附件清单（提示词与账本都由本层拼） */
export interface FollowUpInput {
  text: string;
  attachments?: readonly InjectAttachment[] | undefined;
  /**
   * 这条草稿的 id（客户端生成）：与附件的落点目录、消息账本、候选级事件共用同一把钥匙。
   * 缺席就现铸一个——**它不承担幂等**：重复提交会撞上「该候选正在运行中」而拒绝，
   * 那正是这里想要的结局（两次追问 = 两段上下文，不是同一条消息的重发）。
   */
  messageId?: string | undefined;
}

/** 一次追问的规划：入口区同步算好，异步任务只读它（两处各算一份必然漂） */
interface FollowUpPlan {
  text: string;
  attachments: readonly InjectAttachment[];
  /** 拼给厂商的正文（人话 + 附件清单） */
  prompt: string;
  /** 账本与候选级事件共用的钥匙（这次追问的身份） */
  messageId: string;
  /** 这一次追问的序号（`followUpRounds` 累加后的值，日志里用它标「第几次」） */
  ordinal: number;
}

/** 在途的追问任务（键 `runId:candidateId`）：`drainRunningTasks` 与 `hasUnsettledWork` 都要看它 */
const followUpTasks = new Map<string, Promise<void>>();

/**
 * 追问带的附件查下来是什么结果（`null` = 这次没带附件，无需查）。
 *
 * **先看附件根**再看每一份文件：根不存在说明整棵 `attachments/` 被清理过
 * （`prepareCandidateWorkspace` 或 `deleteRun`），那时逐份文件都读不到、却只能报出「第一份不见了」——
 * 而用户要做的事是「重新上传」，理由是「整棵根都没了」还是「某一个文件被手工删了」并不改变这一步。
 * 判据与文案在契约的 `canFollowUpCandidate`，这里只**量事实**（两种「没了」在三态里分得开）。
 */
function followUpAttachmentFact(
  attachments: readonly InjectAttachment[],
  run: EvalRun,
  candidate: EvalCandidate,
): FollowUpAttachmentFact | null {
  if (attachments.length === 0) return null;
  const root = candidateAttachmentsDir(run.workspaceBase, run.id, candidate.id);
  if (!existsSync(root)) return { state: 'root-missing', root };
  const gone = attachments
    .map((attachment) => attachment.path)
    .filter((path): path is string => path !== null && !existsSync(path));
  if (gone.length > 0) return { state: 'missing', paths: gone };
  return { state: 'present' };
}

/**
 * 追问判据要的那几格**外部事实**（契约层读不了盘、也认不出厂商）。
 *
 * `settling` 是**编排层独有的一个面**（`candidateAborts` / 在途追问任务里还有这个候选）：
 * 那一刻放行会与迟到的旧任务抢状态。它也在事实里——服务端的可用性读侧因此与真追问拿到的
 * 是同一份判据、同一句原因（界面不必自己猜这一格）。
 */
function followUpFactsOf(run: EvalRun, candidate: EvalCandidate, attachments: readonly InjectAttachment[]): FollowUpFacts {
  const key = candidateKey(run.id, candidate.id);
  return {
    settling: candidateAborts.has(key) || followUpTasks.has(key),
    workspaceExists: candidate.workspacePath !== '' && existsSync(candidate.workspacePath),
    case: readCase(run.caseId) === null ? { state: 'deleted', caseId: run.caseId } : { state: 'present' },
    attachments: followUpAttachmentFact(attachments, run, candidate),
    resume: getProvider(candidate.agentKind).metadata.turnInjection?.resume,
  };
}

/**
 * 不可追问的**具体**原因（`null` = 可以追问）。
 *
 * **判据与七档文案只有一份**：契约的 `canFollowUpCandidate`（界面拿的是同一句）。本函数只负责把
 * 「这个候选 + 此刻盘上的事实」拼起来递进去——顺序、分档、措辞全在那一侧，这里一句都不重写。
 * 这样「界面写着能追问、点下去 409」在结构上不可能发生。
 */
function followUpRefusal(run: EvalRun, candidate: EvalCandidate, input: FollowUpInput): string | null {
  const verdict = canFollowUpCandidate(candidate, followUpFactsOf(run, candidate, input.attachments ?? []));
  return verdict.ok ? null : verdict.reason;
}

/**
 * 一轮里每个候选的**追问可用性**（界面入口的读侧）。
 *
 * 为什么要有这一条读侧：七档拒绝里有一半的事实（工作区还在不在 / 用例还在不在 / 这一家的声明）
 * 在盘上与厂商声明上，浏览器一格都看不到。界面自己编一句「这一家不支持续接」就是第二份说法。
 * 读到的判据与 `followUpCandidate` 那份**逐字相同**（同一个函数、同一批事实），附件那一格因为在
 * 渲染入口时还没有草稿而恒为「这次没带附件」——带附件那一档由真追问那一次（或 409）回答。
 *
 * `settling` 会随候选的收尾变化，故界面需要在候选状态变化时重读；读侧本身很便宜
 * （每个候选一次 `existsSync` + 一次用例读盘）。
 */
export function followUpAvailability(runId: string): FollowUpAvailability {
  // 与 `followUpCandidate` 走同一个入口（`getRunForWrite`）：读侧与写侧必须看到**同一份**快照，
  // 否则「读侧说能追问、写侧找不到这一轮」会变成一条只有换了工作区根才出现的假话
  const run = getRunForWrite(runId);
  return {
    candidates: run.candidates.map((candidate) => ({
      candidateId: candidate.id,
      verdict: canFollowUpCandidate(candidate, followUpFactsOf(run, candidate, [])),
    })),
  };
}

/**
 * 追问那一句在**消息账本**（`messages.jsonl`）里的那一半。
 *
 * 形状与 `inject-port.deliveredMessage` 逐格同源（只有 `mergeKey` 那一段不同：追问不在队列里，
 * 它的身份是自己那一个 id），三条口径照旧：
 *   · `role: 'user'` + `origin: 'human'`：复盘时「哪句是出题人写的、哪句是人在半路补的」只能靠它分开；
 *   · `source: 'hook'`：数据来自我们自己的宿主通道（人从界面上发的话），不是厂商 wire 投送的；
 *   · **`segment` = 这一次追问的序号**（`plan.ordinal`，与 `followUpRounds` 同源）：追问是又开一次
 *     `run()`，厂商轮次从 1 重新数 ⇒ 两段的 `mergeKey` 会逐字相同（`main|1|assistant|-`），
 *     读侧折叠按 `(segment, mergeKey)` 走才不会让后一段把前一段吃掉。它同时是界面上这一段的界碑
 *     （段标题读它、段内消息按它归组）。
 * 正文只放**人写的那句话**，附件另成块：提示词里那份带路径与大小的清单是给模型的，账本要的是「人发了什么」。
 */
function followUpMessage(plan: FollowUpPlan): Extract<CandidateRecord, { type: 'message' }>['message'] {
  return {
    messageId: plan.messageId,
    vendorId: null,
    role: 'user',
    source: 'hook',
    origin: 'human',
    segment: plan.ordinal,
    roundTrip: 1,
    turn: null,
    step: null,
    parentCallId: null,
    subagentId: null,
    chunk: 'snapshot',
    assembly: 'snapshot',
    mergeKey: `${carrierKeyOf({ subagentId: null, roundTrip: 1, role: 'user', parentCallId: null })}|followup:${plan.messageId}`,
    blocks: [
      { type: 'text', text: plan.text },
      ...plan.attachments.map((attachment) => ({
        type: 'attachment' as const,
        kind: attachment.kind,
        path: attachment.path,
        mimeType: attachment.mimeType,
      })),
    ],
    usage: null,
    raw: { author: 'follow-up', attachments: plan.attachments },
  };
}

/**
 * **题面那一句**在消息账本里的那一半。
 *
 * 与 `followUpMessage` 逐格同源（`role: 'user'` + 一格 `origin` 说清是谁带进来的），三处不同：
 *   · `origin: 'case-prompt'`——这一轮的输入本来就是它（与人在半路插的那句同形，只有这一格分得开）；
 *   · `messageId` 用**固定值**而不是 UUID：一行只有一条题面消息，固定 id 让「这一条是不是题面」
 *     在原文里一眼可辨；
 *   · `mergeKey` 补 `|case-prompt` 后缀：第 1 轮里可能还有一条人工消息（`|inject:<id>`），
 *     载体键相同的话两条会互相覆盖。
 *
 * **它只进账本、不投给厂商**：交给厂商的题面走 `run({ prompt })`，与这一条是两个出口。
 * 落账本的理由是执行日志与复盘要看得见「这一刻交出去的是什么」——用例后来被改被删，
 * 账本里那一句仍是当时那句（题面**没有**快照进 `run.json`，这是它唯一的落点）。
 */
function casePromptMessage(input: { candidateId: string; prompt: string }): Extract<CandidateRecord, { type: 'message' }>['message'] {
  return {
    messageId: `case-prompt:${input.candidateId}`,
    vendorId: null,
    role: 'user',
    source: 'hook',
    origin: 'case-prompt',
    roundTrip: 1,
    turn: null,
    step: null,
    parentCallId: null,
    subagentId: null,
    chunk: 'snapshot',
    assembly: 'snapshot',
    mergeKey: `${carrierKeyOf({ subagentId: null, roundTrip: 1, role: 'user', parentCallId: null })}|case-prompt`,
    blocks: [{ type: 'text', text: input.prompt }],
    usage: null,
    raw: { author: 'case-prompt' },
  };
}

/** 追问那一条候选级事件的正文（起手 / 收尾两处共用一份措辞） */
function followUpLogText(plan: FollowUpPlan, sessionId: string): string {
  const attachmentLines =
    plan.attachments.length === 0
      ? ''
      : `\n[附件]\n${plan.attachments.map((attachment) => `- ${attachment.path ?? '（没有路径的附件）'}`).join('\n')}`;
  return `[人工追问 ×${plan.ordinal}] 接着同一段上下文再跑一段（复用候选工作区与会话 ${sessionId}；`
    + `本次不重跑候选、不重建工作区）\n${plan.text}${attachmentLines}`;
}

/** 计量的**累加**（`null` = 没采到：两侧都没有就是没采到；只有一侧有就取有值的那一侧，绝不填 0） */
function addTokens(base: EvalCandidate['tokens'], add: EvalCandidate['tokens']): EvalCandidate['tokens'] {
  if (add === null) return base;
  if (base === null) return add;
  return { input: base.input + add.input, cached: base.cached + add.cached, output: base.output + add.output };
}

/** 计数那一格（`turns` / `subagentTurns`）的累加：与 `addTokens` 同一条 `null` 口径 */
function addCount(base: number | null | undefined, add: number | null | undefined): number | null {
  if (add === null || add === undefined) return base ?? null;
  if (base === null || base === undefined) return add;
  return base + add;
}

/**
 * 对一行**已经跑过**的候选追问：接着同一段上下文再跑一段，跑完自动重评。
 *
 * 「同步落状态、异步跑任务」（与 `retryCandidate` / `rescoreCandidate` / `startRun` 同一形状）：HTTP 立刻拿到
 * 「已经在准备中」的快照，界面靠 SSE 与轮询追进度。入口区（登记控制器 → 落状态与计数 → 记那条追问事件）
 * **必须能整体回退**：`candidateAborts` 里的条目是「不可并发」的判据，中间任何一步抛都会把这个候选留成
 * 「终态 + 一个活着的条目」⇒ 此后它再也追问不了（同 `rescoreCandidate` 的入口区）。
 *
 * 返回值是**重新读过的快照**（不是上面那一份）：调用方拿到的是「已经在准备中」的状态。
 */
export function followUpCandidate(runId: string, candidateId: string, input: FollowUpInput): EvalRun {
  const { run, candidate } = requireCandidate(runId, candidateId);
  const refusal = followUpRefusal(run, candidate, input);
  if (refusal !== null) throw new ServiceError('CONFLICT', refusal);

  const attachments = input.attachments ?? [];
  const plan: FollowUpPlan = {
    text: input.text,
    attachments,
    // 提示词由**编排层**拼（适配器只认入参、不自己决定语义）：人话 + 空行 + `[附件]` 清单，
    // 清单给绝对路径与大小（模型据此判断值不值得去读）
    prompt: composeInjectedText(input.text, attachments, readAttachmentSize),
    messageId: input.messageId ?? randomUUID(),
    ordinal: candidate.followUpRounds + 1,
  };
  const key = candidateKey(runId, candidateId);
  const controller = new AbortController();
  try {
    // 控制器**先登记**（那一刻起「终止」就能送到这个候选），再落状态：取消窗口的形状与 `rescoreCandidate` 一致
    candidateAborts.set(key, controller);
    /**
     * 状态与**轮次计数**同一笔写下去，紧跟那条追问事件——口径是「计数递增与候选级事件必须在同一段代码里发生」
     * （日志里那句 `[人工追问 ×N]` 读的就是 `followUpRounds`，它与这一条事件对不上就是它在漂）。
     * 这一笔**不碰 `followUps`**：那一格数的是已送达的人话，由这一句追问自己落账本时推进
     * （`noteDelivered`）——两格各记各的，合成一格就会把「送进去几条」读成「追问了几次」。
     * `attempts` 刻意**不在**这里：追问不是一次新尝试（见本节第 ② 条）。
     */
    setCandidateStatus(runId, candidateId, 'preparing', { error: null, followUpRounds: plan.ordinal });
    publishCandidateEvent(runId, candidateId, {
      type: 'log',
      stream: 'stdout',
      text: followUpLogText(plan, candidate.sessionId ?? ''),
    });
  } catch (error) {
    clearCandidateRuntime(runId, candidateId);
    throw error;
  }
  log.info('人工追问：接着同一段上下文再跑一段', {
    runId,
    candidateId,
    agentKind: candidate.agentKind,
    sessionId: candidate.sessionId,
    attachmentCount: attachments.length,
    ordinal: plan.ordinal,
  });

  const task = followUpAttempt({ runId, candidateId, controller, plan })
    .catch((error: unknown) => {
      /**
       * **失败隔离在行这一级落地**（与 `runCandidate` 同一条口径）：`followUpAttempt` 抛出来的每一笔
       * （用例 / 供应商被删、协议不匹配、评分配置缺失与解析失败）都在这里折成该候选的终态，
       * 绝不让一候选的问题冒到轮级。阶段判据与 `runCandidate` 逐字同源：「此刻的状态是不是 `judging`」——
       * 抛异常那条路上阶段信息已经丢了，读不到快照时归到**不给重新评分**那一侧。
       * ⚠️ 追问**不自动重试**：`CANDIDATE_RETRY` 那本账记的是「这个候选走过几次尝试」，而追问不是一次尝试；
       * 一次追问失败之后该由人决定「再追问一次」还是「点重新执行」。
       */
      const serviceError = toServiceError(error);
      const stage: CandidateFailureStage = candidateStatus(runId, candidateId) === 'judging' ? 'judge' : 'agent';
      log.error('追问执行的失败', { runId, candidateId, code: serviceError.code, message: serviceError.message, stage });
      try {
        settleFailed(runId, candidateId, serviceError, null, stage);
      } catch (secondary) {
        log.error('追问落 failed 也失败（该候选可能停在非终态）', {
          runId,
          candidateId,
          reason: toServiceError(secondary).message,
        });
      }
    })
    .finally(() => {
      clearCandidateRuntime(runId, candidateId);
      followUpTasks.delete(key);
      // 补一次轮收尾：追问成功之后 `partial` 该翻回 `done`（`finalizeRun` 自带「还有行在跑就什么都不做」的守卫）
      try {
        finalizeRun(runId);
      } catch (error) {
        log.error('追问后的轮收尾失败（该轮可能停在 partial）', {
          runId,
          reason: toServiceError(error).message,
        });
      }
    });
  followUpTasks.set(key, task);

  return getRunForWrite(runId);
}

/**
 * 一次追问的执行体要的那几格（**独立成接口**而不是内联对象类型）：
 * 源码守卫按花括号配平取函数体（`functionRange`），而参数位置的内联对象类型会让它把**参数表**
 * 当成函数体——那会让「追问那一节里不许出现 `runCandidate`」这条判据静默扫错地方。
 */
interface FollowUpAttemptInput {
  runId: string;
  candidateId: string;
  controller: AbortController;
  plan: FollowUpPlan;
}

/** 一次追问的执行体：候选阶段（复用工作区与会话）+ 收尾自动重评 */
async function followUpAttempt(input: FollowUpAttemptInput): Promise<void> {
  const { runId, candidateId, controller, plan } = input;
  const key = candidateKey(runId, candidateId);
  /**
   * 「这个候选落终态」的**唤醒器**（同 `terminalWaiters` 的语义：不是时间上限，是用户动作的送达）。
   * 注册必须在**本函数第一个 `await` 之前**：`followUpCandidate` 刚把行落成 `preparing`，那一拍与这里是
   * 同一个同步片段，中间插不进「用户终止」——注册晚一步就会漏掉那次唤醒（与 `rescoreAttempt` 同一条理由）。
   * 两个消费者：候选阶段的 `runPromise` 与评分阶段的 `input.attempt`（经 `JudgeStageContext` 传下去）。
   */
  let wakeOnTerminal: (() => void) | undefined;
  const terminalReached = new Promise<'terminal'>((resolve) => {
    wakeOnTerminal = () => resolve('terminal');
  });
  terminalWaiters.set(key, () => wakeOnTerminal?.());
  /**
   * **让出一次事件循环再复检终止**（本节第 ③ 条）：`preparing` 在 `isRunningCandidate` 眼里就是在途，
   * 用户在这个窗口里按终止是合法且同步的（`abortRun` / `abortCandidate` 会当场把行落成 `canceled`）。
   * 不复检就会继续走完这一趟、无条件落 `running`，把行从 `canceled` **复活**并写出第二条 `end`。
   * 命中终态就直接返回：不改状态、不发事件。
   */
  await yieldToEventLoop();
  const { candidate: afterYield } = requireCandidate(runId, candidateId);
  if (TERMINAL_CANDIDATE_STATUSES.includes(afterYield.status)) {
    log.debug('行已在追问的准备阶段被终止，不再执行', { runId, candidateId, status: afterYield.status });
    return;
  }

  const { run, candidate } = requireCandidate(runId, candidateId);
  const config = loadConfig();
  const settings = config.settings;
  const testCase = readCase(run.caseId);
  if (testCase === null) {
    // 入口区判过一次，但读快照与这里之间隔着让出事件循环：用例可能刚被删（与 runCandidateAttempt 同一处置）
    throw new ServiceError('CONFLICT', `用例已删除（${run.caseId}），无法追问；历史记录仍可查看`);
  }
  const providerRecord = config.providers.find((item) => item.id === candidate.providerId);
  if (providerRecord === undefined) {
    throw new ServiceError('CONFLICT', `供应商已删除（${candidate.providerId}），该候选无法追问；请重建供应商后新建评测`);
  }
  const agentProvider = getProvider(candidate.agentKind);
  if (!acceptsProtocol(agentProvider.metadata, providerRecord.protocolType)) {
    throw new ServiceError(
      'CONFLICT',
      protocolMismatchMessage({
        agentLabel: AGENT_LABELS[candidate.agentKind],
        accepted: agentProvider.metadata.protocolTypes,
        subject: `供应商「${providerRecord.name}」的模型`,
        actual: providerRecord.protocolType,
      }),
    );
  }
  /**
   * **MCP 与技能要重新下发一遍**：续接只带回*上下文*，不带厂商那一侧的工具面
   * （cc 的 MCP 走 SDK 参数、codex 的只写在线程级 config 里、dsh 写自己的 settings.yaml、
   * pi 在每个会话装配时注册扩展）⇒ 少传一次工具就在追问这一段里**静默消失**
   * （模型只能另找路子），而界面上一切正常。读的还是同一份 `loadConfig()` 快照。
   */
  const environment = planCandidateEnvironment(settings, runId, candidateId);

  /**
   * **会话 id 不许兜底**：入口区的拒绝面保证它非 null，这里再判一次是因为下面那一格直接决定
   * 「接回原来的上下文」还是「悄悄开一条新会话」——兜一个空串就是**静默从头开始**，
   * 而那正是这一整节要防的事（用户以为在追问、智能体什么都不记得，而界面上一切正常）。
   */
  const sessionId = candidate.sessionId;
  if (sessionId === null) {
    throw new ServiceError('INTERNAL', '追问读到的这个候选没有会话 id（入口区判过一次）：不许静默开新会话');
  }
  /** 追问前那一份累计读数：下面每一处写回都在这上面**加**（见本节第 ② 条） */
  const base = {
    tokens: candidate.tokens,
    turns: candidate.turns,
    subagentTokens: candidate.subagentTokens ?? null,
    subagentTurns: candidate.subagentTurns ?? null,
    durationMs: candidate.durationMs,
  };
  const startedAt = Date.now();
  const streamingDelta = { frameCount: 0, lastFrameChars: 0 };
  let latestMainRoundTrip: number | null = null;
  let mcpVendor: CandidateMcpEvidence['vendor'] = null;
  let skillVendor: CandidateSkillEvidence['vendor'] = null;

  /**
   * 账本落在**这一拍**：下面那次 `run()` 就是「把这句话交给厂商」，与
   * 「账本记的是模型真收到了什么」同口径。落盘失败只留 ERROR，不改写交给厂商的那一份。
   */
  try {
    publishCandidateMessage(runId, candidateId, followUpMessage(plan));
  } catch (error) {
    log.error('人工追问没能落进消息账本（它照常会交给厂商，结论不受影响）', {
      runId,
      candidateId,
      messageId: plan.messageId,
      error,
    });
  }
  /**
   * 这一句追问自己**也是一条已送达的人话**（账本里 `origin: 'human'`），故它与那条账本
   * **同一段代码**里把 `followUps` 加一——那一格的口径是「与账本对齐」，两处分开写迟早
   * 一处改了另一处没改，而症状是卡片上的数与账本对不上。
   * 轮次那一格（`followUpRounds`）**不在这里**：它数的是「第几次追问」，随入口区那条日志一起落。
   * 单独兜一层：计数没跟上与「这一句没落账本」是两件事——账本才是主事实。
   */
  try {
    const { candidate: current } = requireCandidate(runId, candidateId);
    patchCandidate(runId, candidateId, { followUps: current.followUps + 1 });
  } catch (error) {
    log.error('人工追问已落账本，但候选快照的计数没能加上去（账本是主事实）', {
      runId,
      candidateId,
      messageId: plan.messageId,
      error,
    });
  }

  // 状态 → running；心跳把「上一段累计的耗时」当基数，于是界面上的秒表接着涨、而不是从 0 重来
  setCandidateStatus(runId, candidateId, 'running');
  const heartbeat = setInterval(() => {
    try {
      patchCandidate(runId, candidateId, { durationMs: (base.durationMs ?? 0) + (Date.now() - startedAt) });
    } catch (error) {
      // 与 runCandidateAttempt 同一处置：心跳是锦上添花，抛在定时器回调里没有任何调用方能接住
      stopCandidateHeartbeat(key);
      log.debug('追问的耗时心跳写入失败，已停止这个候选的心跳（终态写入与失败归因不受影响）', {
        runId,
        candidateId,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }, CANDIDATE_HEARTBEAT_MS);
  stopCandidateHeartbeat(key);
  candidateHeartbeats.set(key, { timer: heartbeat, startedAt, baseMs: base.durationMs ?? 0 });

  let settled = false;
  const onEvent = (event: AgentEvent): void => {
    if (settled || isCandidateSettled(runId, candidateId)) return;
    publishCandidateEvent(runId, candidateId, event);
    if (event.type === 'vendor-system') {
      mcpVendor = { servers: event.mcpServers, tools: event.tools, channel: event.mcpChannel ?? 'vendor-status' };
      if (event.skills !== undefined) skillVendor = event.skills;
    }
    if (event.type !== 'usage') return;
    // 跑动期的读数同样**累加**：拿厂商这一次的读数直接覆盖会把这个候选之前的用量抹掉
    patchCandidate(runId, candidateId, {
      turns: addCount(base.turns, event.turns),
      ...(event.subagentTokens === undefined ? {} : { subagentTokens: addTokens(base.subagentTokens, event.subagentTokens) }),
      ...(event.subagentTurns === undefined ? {} : { subagentTurns: addCount(base.subagentTurns, event.subagentTurns) }),
      ...(event.tokens !== null && event.tokensBasis === 'reported' ? { tokens: addTokens(base.tokens, event.tokens) } : {}),
    });
  };

  let result: AgentRunResult | null = null;
  let agentError: ServiceError | null = null;
  // 与 runCandidateAttempt 同形：先挂一个 catch，免得「已经不再等它」之后才 reject 的孤儿 promise 打崩进程
  const runPromise = agentProvider.run({
    // 复用行自己的工作区与配置目录（**不 prepare**，见本节第 ① 条）
    cwd: candidate.workspacePath,
    configHome: candidateAgentHomeDir(run.workspaceBase, runId, candidateId),
    permission: 'full',
    // 追问的正文由编排层拼好（人话 + 附件清单）——适配器只认文本
    prompt: plan.prompt,
    ...(candidate.effort === undefined ? {} : { effort: candidate.effort }),
    // 候选级 Web Search：**候选执行永远显式表态**（老候选缺席读作 false）——
    // 「关闭就必须隐藏」不能依赖厂商默认值；评分 / 用例同步两处不传，保持各自既有行为。
    webSearch: candidate.webSearch ?? false,
    route: {
      protocolType: providerRecord.protocolType,
      baseUrl: providerRecord.baseUrl,
      apiKey: providerRecord.apiKey,
      modelId: candidate.modelId,
      ...contextOf(providerRecord, candidate.modelId),
    },
    signal: controller.signal,
    /** **续接**：候选快照里那条会话（拒绝面已保证它非 null）。不传 = 又开一条新会话 = 智能体什么都不记得 */
    resume: { sessionId },
    // 环境两格（MCP 与技能）：与完整跑一行同一份规划（理由见 `planCandidateEnvironment`）
    ...environment.input,
    /**
     * **人工消息闸门同样照开**：追问这一段也是一次「候选执行」，行在跑，人就能往这一轮送话
     * （续接与注入是契约的两格、正交：`resume` 说从哪来，这一格说运行中收不收人话）。
     * 不传 ⇒ 适配器一格都不挂（`available` 读作假），与完整跑一行同一条零回归判据。
     *
     * 三格接线逐字同源（`landingOpen` 同一道终态闸门、`roundTripHere` 让这条人话落回它自己那一轮、
     * `noteDelivered` 把**已送达的人话条数**加上去且与账本同一段代码，追问轮次另由 `followUpRounds`
     * 记）——差别只有候选的身份来自这一次追问。
     */
    ...(run.injectMessages === true
      ? {
        inject: createInjectionPort({
          runId,
          candidateId,
          // 这一段自己的序号：人在追问段里插的话要落回**这一段**的轮次（不然会掉进首段同号那一轮）
          segment: plan.ordinal,
          landingOpen: () => !settled && !isCandidateSettled(runId, candidateId),
          roundTripHere: () => latestMainRoundTrip,
          noteDelivered: (count) => {
            const { candidate: current } = requireCandidate(runId, candidateId);
            patchCandidate(runId, candidateId, { followUps: current.followUps + count });
          },
        }),
      }
      : {}),
    onEvent,
    onMessage: (message) => {
      if (settled || isCandidateSettled(runId, candidateId)) return;
      // 轮号在闸门之后、分叉之前记（与 runCandidateAttempt 同一口径：增量帧也带轮号）
      if (message.subagentId === null) {
        latestMainRoundTrip = Math.max(latestMainRoundTrip ?? message.roundTrip, message.roundTrip);
      }
      /**
       * **这一段自己的序号盖在每一条消息上**（快照与增量两条出口都要）：
       * 追问那一段的厂商轮次从 1 重新数 ⇒ 两段的 `mergeKey` 逐字相同，读侧折叠按
       * `(segment, mergeKey)` 走。漏掉任一条出口的症状都是「首段同号那一轮被这一段盖掉」
       * 或「实时视图与刷新后的视图对不上」。
       */
      const segmentTagged = { ...message, segment: plan.ordinal };
      if (message.chunk === 'delta') {
        streamingDelta.frameCount += 1;
        streamingDelta.lastFrameChars = message.blocks.reduce(
          (total, block) => total + (block.type === 'text' || block.type === 'thinking' ? (block.text ?? '').length : 0),
          0,
        );
        broadcastCandidateMessage(runId, candidateId, segmentTagged);
        return;
      }
      publishCandidateMessage(runId, candidateId, segmentTagged);
    },
    onSubagent: (record) => {
      if (settled || isCandidateSettled(runId, candidateId)) return;
      publishSubagentRecord(runId, candidateId, record);
    },
  });
  runPromise.catch(() => {});
  try {
    /**
     * 与 `runCandidateAttempt` 同一形状：等适配器，同时也等「这个候选落终态」。用户终止之后只给适配器一个
     * **有限的交卷窗口**（`TERMINATION_GRACE_MS`）——直接放弃就拿不到它已经算出来的计量，
     * 无限等下去则会让这一个行任务永远收不了尾（轮级状态跟着挂在 `running`）。
     */
    const outcome = await Promise.race([runPromise, terminalReached]);
    result =
      outcome === 'terminal'
        ? await Promise.race([
          runPromise,
          new Promise<null>((resolve) => setTimeout(() => resolve(null), TERMINATION_GRACE_MS)),
        ])
        : outcome;
  } catch (error) {
    // 契约说 run() 返回 ok:false（不抛），但实现可能违例；违例也必须落成可读的 failed
    agentError = toServiceError(error);
  } finally {
    stopCandidateHeartbeat(key);
  }
  settled = true;
  const elapsedMs = Date.now() - startedAt;

  if (result !== null && result.sessionId !== null) {
    /**
     * **续接之后不许换会话**：追问必须还跑在原来那条会话上。
     * 换了 id 说明厂商那一侧开了新的（或适配器把 `resume` 丢了），此后这个候选的上下文是断的，
     * 而界面上一切正常——故命中即候选失败（`SESSION_ID_SHARED` 那条断言管的是「与他人串味」，
     * 这一条管的是「自己接了半截」，两件事）。
     */
    if (result.sessionId !== sessionId) {
      assertSessionIdNotShared(runId, candidateId, result.sessionId);
      log.warn('追问之后厂商交回的是另一条会话 id（这个候选的上下文可能已经断了）', {
        runId,
        candidateId,
        expected: sessionId,
        actual: result.sessionId,
      });
      settleFailed(
        runId,
        candidateId,
        new ServiceError('CONFLICT', `追问之后交回的会话 id 与这个候选原有的对不上（${sessionId} → ${result.sessionId}）：`
          + '这一段上下文可能没接上，故不把它当作这个候选的继续'),
        null,
        'agent',
      );
      return;
    }
  }

  /**
   * 两半证据**只构造一次**（与 `runCandidateAttempt` 同一条口径）：观测格与「这个候选该不该失败」
   * 读的必须是同一份——两处各拼一份，漂移的表现是「快照里记着 probe 没起来、行却照常出了分」。
   */
  const mcpEvidence = { ...environment.mcp, vendor: mcpVendor } satisfies CandidateMcpEvidence;
  const skillEvidence = { ...environment.skills, vendor: skillVendor } satisfies CandidateSkillEvidence;
  // diff 与计量一起写回：diff 天然相对 `baselineCommit` 累计（工作区没重置，见本节第 ② 条）
  const collected = collectDiff(candidate.workspacePath, candidate.baselineCommit);
  const clipped = truncateDiff(collected.text, settings.diffBudgetBytes);
  const { candidate: settledCandidate } = requireCandidate(runId, candidateId);
  const durationMs =
    (TERMINAL_CANDIDATE_STATUSES.includes(settledCandidate.status) ? settledCandidate.durationMs : null) ??
    ((base.durationMs ?? 0) + (result?.durationMs ?? elapsedMs));
  patchCandidate(runId, candidateId, {
    tokens: addTokens(base.tokens, result?.tokens ?? null),
    turns: addCount(base.turns, result?.turns ?? null),
    subagentTokens: addTokens(base.subagentTokens, result?.subagentTokens ?? null),
    subagentTurns: addCount(base.subagentTurns, result?.subagentTurns ?? null),
    durationMs,
    streamingDelta,
    mcpServers: deriveCandidateMcpServers(mcpEvidence),
    skillInstall: deriveCandidateSkillInstall(skillEvidence),
    diff: {
      filesChanged: collected.filesChanged,
      insertions: collected.insertions,
      deletions: collected.deletions,
      truncated: clipped.truncated,
    },
  });
  publishCandidateEvent(runId, candidateId, {
    type: 'diff-summary',
    filesChanged: collected.filesChanged,
    insertions: collected.insertions,
    deletions: collected.deletions,
    truncated: clipped.truncated,
  });

  // 终止类结果优先判定（用户终止 > 适配器违约 > 适配器自报），与 runCandidateAttempt 同一份分档
  const stop = classifyStop({ userAborted: userAborted.has(key), result, agentError });
  if (stop !== null) {
    settleStopped(runId, candidateId, stop);
    return;
  }
  const mcpFailure = mcpUnavailableMessage(mcpEvidence);
  if (mcpFailure !== null) {
    log.warn('追问这一段有 MCP 未能启动，按候选失败收口', { runId, candidateId, message: mcpFailure });
    settleStopped(runId, candidateId, {
      status: 'failed',
      error: { code: AGENT_MCP_UNAVAILABLE, message: mcpFailure },
      exitReason: 'error',
      stage: 'agent',
    });
    return;
  }
  const skillFailure = skillMissingMessage(skillEvidence, AGENT_LABELS[candidate.agentKind]);
  if (skillFailure !== null) {
    log.warn('追问这一段有技能未被厂商认下，按候选失败收口', { runId, candidateId, message: skillFailure });
    settleStopped(runId, candidateId, {
      status: 'failed',
      error: { code: AGENT_SKILLS_UNAVAILABLE, message: skillFailure },
      exitReason: 'error',
      stage: 'agent',
    });
    return;
  }

  /**
   * **队列非空 ⇒ 追问这一段先不收场**（与完整跑一行同一处置，放在重评之前：候选那一段还没结束）。
   * 判据是「还没投递的人工消息」，不是「表里有条目」——已经交出去的不归我们管了，
   * 而一条**投不出去**的消息必须给一个收场时刻。
   * `wake: null` 与完整跑一行同源：没有一家接了「已收工的一轮还能被唤起来接着投」那条路
   * ⇒ 四家一律等这一批的预算（`waitForInjectQueue`）。**绝不假装投递成功**。
   */
  if (run.injectMessages === true && hasPendingInjectMessages(runId, candidateId)) {
    const dispatch = resolveIdleWithPending({
      declaration: agentProvider.metadata.turnInjection,
      wake: null,
    });
    if (dispatch === 'wake') {
      log.info('追问这一段还有人话没投出去，且这一家能唤醒已收工的一轮：交回调用方起新一轮', { runId, candidateId });
      return;
    }
    const waiting = await waitForInjectQueue({ runId, candidateId, signal: controller.signal });
    log.info('追问这一段的人工消息等待窗口落定', { runId, candidateId, outcome: waiting });
    if (waiting === 'canceled') return;
  }

  const { candidate: beforeJudging } = requireCandidate(runId, candidateId);
  if (TERMINAL_CANDIDATE_STATUSES.includes(beforeJudging.status)) {
    log.debug('行已被同步终止，追问这一段跳过重评', { runId, candidateId, status: beforeJudging.status });
    return;
  }

  /**
   * **收尾无条件重评**（本节第 ④ 条）：分、diff 与计量读的都是同一份工作区，评委看的必须是
   * 追问之后的那一份。评分通路自己带「没拿到分则只留痕、真因优先」的兜底，故这里不再加分支。
   * 评分阶段的记账与候选阶段共用同一把控制器与同一个唤醒器（`terminalWaiters` 在入口区已登记）。
   */
  let score: ScoreResult;
  try {
    score = await runJudgeStage({
      runId,
      candidateId,
      run,
      testCase,
      workspacePath: candidate.workspacePath,
      baselineCommit: candidate.baselineCommit,
      agentKind: candidate.agentKind,
      diffText: clipped.text,
      diffSummary: {
        filesChanged: collected.filesChanged,
        insertions: collected.insertions,
        deletions: collected.deletions,
        truncated: clipped.truncated,
      },
      controller,
      terminalReached,
    });
  } catch (error) {
    if (error instanceof JudgeAgentError) {
      // 评审者自身的终止 / 失败：AGENT_* 不是契约的 ErrorCode，走那条专用映射（与完整跑一行同一个出口）
      settleAgentJudgeStop(runId, candidateId, error);
      return;
    }
    // 配置缺失（未配评分模型 / 未配评分智能体 / 协议不兼容）与解析失败：交给本函数的兜底落 failed
    throw error;
  }
  const { candidate: afterJudging } = requireCandidate(runId, candidateId);
  if (TERMINAL_CANDIDATE_STATUSES.includes(afterJudging.status)) {
    // 评分是在用户终止之后才返回的：状态保持 canceled（用户意图优先），分数只记进日志
    publishCandidateEvent(runId, candidateId, { type: 'score', score });
    log.warn('行已被终止，追问这一段的评分结果只记入事件日志', { runId, candidateId, status: afterJudging.status });
    return;
  }
  patchCandidate(runId, candidateId, { score });
  publishCandidateEvent(runId, candidateId, { type: 'score', score });
  publishCandidateEvent(runId, candidateId, {
    type: 'log',
    stream: 'stdout',
    text: `[人工追问 ×${plan.ordinal}] 已收场：本段耗时 ${Math.round(elapsedMs / 1000)} s，`
      + `候选累计耗时 ${Math.round(durationMs / 1000)} s；分数已按追问后的工作区重评`,
  });
  setCandidateStatus(runId, candidateId, 'judged');
  publishCandidateEvent(runId, candidateId, { type: 'end', exitReason: 'completed' });
}

/* ===================================================================================================
 * 轮级状态机
 *
 * 一轮的产出有三样：run.json 的 status、每个候选的终态、每个候选的事件日志。三样必须互相对得上——
 * 「开始」在轮级只被读一次（执行模式随评测落库，运行中不可改），终止在轮级有两条入口
 * （整轮 / 单个候选），收尾只在「一个候选都不在跑」之后发生。
 * =================================================================================================== */

/** 在途的**轮级**任务：`drainRunningTasks` 等它们，`startRun` 用它判「是不是已经在跑」 */
const runTasks = new Map<string, Promise<void>>();

/**
 * 被**用户整轮终止**的轮次。
 *
 * 为什么需要它、而不是只看候选的状态：`skipped` 在 `isRunnableCandidate` 里属于「可执行」（
 * 「开始」按钮要能重跑被跳过的候选），所以串行队列**不能**拿「状态还可执行」当「继续启动」的判据；
 * 而 `abortRun` 只把 `pending` 的候选落成 `skipped`，队列里那些 `failed` / `interrupted`
 *（上一轮留下、本轮已列入目标）的候选状态不变——只看状态的话，用户按了终止，串行队列仍会把它们跑起来。
 * 故轮级终止另记一笔，队列每起一行前先看它。
 */
const abortedRuns = new Set<string>();

/** 轮级快照允许变的字段：状态与两个时间戳（候选级字段一律走 `setCandidateStatus` / `patchCandidate`） */
type RunStatusPatch = Pick<EvalRun, 'status'> & Partial<Pick<EvalRun, 'startedAt' | 'finishedAt'>>;

/**
 * 轮级快照的唯一写入点：`EvalRun.status` / `startedAt` / `finishedAt` 只在这里改。
 *
 * 为什么轮级另有一个出口、而不复用 `mutateCandidate`：`mutateCandidate` 的定位参数是 `(runId, candidateId)`，
 * 而轮级收尾发生在「所有候选都已结束」之后，没有「当事行」——借一行来写轮状态是假语义。
 * 为什么轮级不需要「同时追加事件」：`AgentEvent` 八个成员**全是候选级的**，
 * 事件日志也按行落盘（`{candidateDir}/events.jsonl`），轮级状态在协议里没有对应的事件可写；
 * 「事件与快照同源」这条不变式因此只对候选级成立（由 `setCandidateStatus` 成对落地）。
 */
function setRunStatus(runId: string, patch: RunStatusPatch): EvalRun {
  const next: EvalRun = { ...getRunForWrite(runId), ...patch };
  saveRun(next);
  return next;
}

/**
 * 开始执行一轮评测：只跑可执行的候选（`isRunnableCandidate`：pending / failed / timed-out / canceled /
 * interrupted / skipped），已有候选在跑则拒绝。
 * 为什么立即返回快照、不等跑完：一轮评测是分钟级的，HTTP 请求不能挂在那儿；进度由事件日志 +
 * 快照驱动，界面靠 SSE 追。
 * 执行模式在这里被读取一次就固定下来：本模块**不提供**改模式的入口，运行中也就无从修改。
 *
 * 快照读写走 `getRunForWrite`（不是 `getRun`）：本层是**在途轮次**的执行者，用户在评测期间把工作区
 * 根目录从 A 改到 B 之后，只扫当前根的 `getRun` 会抛 NOT_FOUND ⇒ 刚点就开始不了。
 */
export function startRun(runId: string): EvalRun {
  const run = getRunForWrite(runId);
  if (runTasks.has(runId) || run.candidates.some((candidate) => isRunningCandidate(candidate.status))) {
    throw new ServiceError('CONFLICT', `该评测已有候选在运行（${runId}），请先等它结束或终止`);
  }
  const config = loadConfig();
  if (readCase(run.caseId) === null) {
    // 题面没有快照进 run.json（只冗余了 caseTitle / repoPath / commitHash；**评分表已经在快照里**，
    // 见 run.ts 的 `EvalRunSchema.rubric`），
    // 所以用例被删掉之后这轮可以看、不能跑——必须在启动前拦下，而不是等每个候选各自失败
    throw new ServiceError('CONFLICT', `用例已删除（${run.caseId}），无法执行该评测；历史记录仍可查看`);
  }
  if (!run.candidates.some((candidate) => isRunnableCandidate(candidate.status))) {
    throw new ServiceError('CONFLICT', '没有可执行的候选');
  }

  // 新一轮从「没被终止过」开始：上一轮终止留下的标记不能把这一轮的串行队列判成「已终止」
  abortedRuns.delete(runId);
  setRunStatus(runId, { status: 'running', startedAt: new Date().toISOString(), finishedAt: null });
  log.info('评测开始', { runId, mode: run.executionMode, candidates: run.candidates.length });

  const task = executeRun(runId)
    .catch((error: unknown) => {
      // 候选级已兜底（runCandidate 永不抛），走到这里说明是编排自身的 bug：记下来，但轮不能卡在 running
      log.error('轮级任务异常退出（候选级已兜底，不应发生）', { runId, reason: toServiceError(error).message });
    })
    .finally(() => {
      // 收尾**可能抛**（`finalizeRun → setRunStatus → saveRun`：磁盘满 / 快照被删 / 根目录形状非法），
      // 而 `.finally` 里裸调它的两个后果都很重：
      //   ① `runTasks.delete` 被跳过 ⇒ 这一轮在**进程存活期内再也 `startRun` 不了**（恒抛 CONFLICT
      //      「该评测已有候选在运行」，而实际一个候选都没在跑）；`drainRunningTasks` 也会因为这条永不消失的
      //      条目**空转**（while 条件恒真）；
      //   ② `.finally()` 返回的 promise 在生产**无人 await**（只有测试/关停会 drain）⇒ 未处理 rejection，
      //      Node 默认 `--unhandled-rejections=throw` 会终结进程。
      // 所以收尾自己吞掉并记 ERROR（这一轮可能停在 running，那是要人来看的故障，不是静默丢数据），
      // 而「清理在途记账」放进内层 `finally`：无论收尾成功与否都必须执行。
      try {
        finalizeRun(runId);
      } catch (error) {
        log.error('轮收尾失败（该轮可能停在 running）', { runId, reason: toServiceError(error).message });
      } finally {
        runTasks.delete(runId);
        abortedRuns.delete(runId);
      }
    });
  runTasks.set(runId, task);

  // 重新读一次快照再返回：api 层的 POST /start 拿到的必须是「已经在跑」的状态
  return getRunForWrite(runId);
}

/**
 * 轮级执行：并行 = 所有目标行同时启动（不设并发上限）；串行 = 一个候选跑完**含评分**才起下一行。
 * 两种模式**都**为每个候选建独立工作区——串行省的是 CPU 与供应商配额，不是工作区；
 * 串行共用一个目录会让第二个 agent 在第一个的改动上继续写，分数无意义、整轮作废。
 *
 * 串行队列「该不该起这个候选」的判据**不是** `isRunnableCandidate`：`skipped` 在它眼里是可执行的
 *（「开始」按钮靠它重跑被跳过的候选），拿它当判据会让 `abortRun` / `abortCandidate` 落下的
 * `skipped` 行在队列里立刻又被启动——终止也就等于没终止。判据是两样：
 *   · `abortedRuns` 里有这一轮 ⇒ 整轮已被终止，队列剩下的候选一个都不再起；
 *   · 该候选此刻的状态与本轮开始时的**计划状态**不一致 ⇒ 它在排队期间被单候选终止（pending → skipped），跳过。
 * 计划状态在轮开始时取一次、而不是写死「必须是 pending」：重跑 `failed` / `timed-out` 行时，
 * 它们的状态本来就是「非 pending」，写死会把整条队列跳空。
 */
async function executeRun(runId: string): Promise<void> {
  const run = getRunForWrite(runId);
  const planned = run.candidates.filter((candidate) => isRunnableCandidate(candidate.status)).map((candidate) => ({ id: candidate.id, status: candidate.status }));

  if (run.executionMode === 'parallel') {
    // runCandidate 保证永不抛，故 Promise.all 不会因为某一候选失败而提前结束其它行
    await Promise.all(planned.map((target) => runCandidate(runId, target.id)));
    return;
  }

  for (const target of planned) {
    if (abortedRuns.has(runId)) {
      log.info('轮已被终止，串行队列不再启动后续行', { runId });
      return;
    }
    // 每个候选开跑前重读快照：单候选终止会把排队中的候选同步落成 skipped，这里必须尊重它
    const current = getRunForWrite(runId).candidates.find((candidate) => candidate.id === target.id);
    if (current === undefined || current.status !== target.status) continue;
    await runCandidate(runId, target.id);
  }
}

/**
 * 轮收尾：所有候选都到终态后，全部 `judged` → `done`，否则 `partial`。
 * spec 只给了 `idle | running | partial | done` 四个取值、没定义后两者，这里定死口径（列表页靠它显示状态）：
 * **done = 每个候选都出了分；partial = 跑完了但有候选没出分**（失败 / 超时 / 终止 / 跳过 / 中断）。
 * 还有行在跑就什么都不做——「轮结束」不能抢在「行结束」前面。
 */
function finalizeRun(runId: string): void {
  const run = getRunForWrite(runId);
  if (run.candidates.some((candidate) => isRunningCandidate(candidate.status))) return;
  const status: EvalRun['status'] = run.candidates.length > 0 && run.candidates.every((candidate) => candidate.status === 'judged') ? 'done' : 'partial';
  if (run.status === status && run.finishedAt !== null) return; // 已收尾：不重复写时间戳
  setRunStatus(runId, { status, finishedAt: new Date().toISOString() });
  log.info('评测执行结束', { runId, status, candidates: run.candidates.length });
}

/**
 * 终止整轮：**正在跑的候选 → canceled，还没轮到的候选 → skipped**（两者不可合并：
 * 「用户杀了它」与「它压根没跑」在事后复盘时是两件事）。
 * 为什么状态同步落库、不等待进程真正退出：终止是用户的即时动作，若等到子进程死掉再改状态，
 * 界面会在十几秒里一直显示「运行中」——使用者只会认为按钮坏了，然后再点几次。
 * 在途任务稍后回来时会看到终态并跳过（终态优先），进程收尾由适配器按释放顺序完成。
 */
export function abortRun(runId: string): EvalRun {
  const run = getRunForWrite(runId);
  const running = run.candidates.filter((candidate) => isRunningCandidate(candidate.status));
  if (running.length === 0 && !runTasks.has(runId)) {
    throw new ServiceError('CONFLICT', `该评测没有正在运行的候选（${runId}）`);
  }

  // 先记账再发停止信号：`signal` 不带原因，在途任务回来时只能靠 userAborted 认出「这是用户终止」
  abortedRuns.add(runId);
  for (const candidate of running) {
    const key = candidateKey(runId, candidate.id);
    userAborted.add(key);
    candidateAborts.get(key)?.abort();
    setCandidateStatus(runId, candidate.id, 'canceled');
    publishCandidateEvent(runId, candidate.id, { type: 'end', exitReason: 'canceled' });
  }
  // 还没轮到的候选（串行排队中；并行下理论上不存在，真有也按同一口径处理）：
  // 它们从此不会再有开始的机会，语义是 skipped 而不是 canceled
  let skipped = 0;
  for (const candidate of getRunForWrite(runId).candidates) {
    if (candidate.status !== 'pending') continue;
    setCandidateStatus(runId, candidate.id, 'skipped');
    publishCandidateEvent(runId, candidate.id, { type: 'end', exitReason: 'skipped' });
    skipped += 1;
  }

  // 两个数都要报：复盘时「跑着的被终止」与「压根没跑的」是两件事，只报前者会让人
  // 以为队列里的候选都跑过、只是没出分。
  log.info('评测已终止', { runId, canceled: running.length, skipped });
  return getRunForWrite(runId);
}

/**
 * 终止单个候选：正在跑的候选 → `canceled`；排队中的候选 → `skipped`（它还没开始过，与轮级终止同一口径）；
 * 已经结束的候选 → CONFLICT（界面不该给它按钮，真调到了要明确报出来，而不是静默成功）。
 * 单候选终止**不影响**其它行：串行队列会跳过这个候选继续跑后面的（`executeRun` 的计划状态判据）。
 */
export function abortCandidate(runId: string, candidateId: string): EvalRun {
  const { candidate } = requireCandidate(runId, candidateId);

  if (isRunningCandidate(candidate.status)) {
    const key = candidateKey(runId, candidateId);
    userAborted.add(key);
    candidateAborts.get(key)?.abort();
    setCandidateStatus(runId, candidateId, 'canceled');
    publishCandidateEvent(runId, candidateId, { type: 'end', exitReason: 'canceled' });
    log.info('候选已终止', { runId, candidateId });
    return getRunForWrite(runId);
  }

  if (candidate.status === 'pending') {
    setCandidateStatus(runId, candidateId, 'skipped');
    publishCandidateEvent(runId, candidateId, { type: 'end', exitReason: 'skipped' });
    log.info('排队中的候选已跳过', { runId, candidateId });
    return getRunForWrite(runId);
  }

  throw new ServiceError('CONFLICT', `候选已结束（${CANDIDATE_STATUS_LABELS[candidate.status]}），无法终止`);
}

/**
 * 等在途的任务结束（测试与进程关停用）。**三处都要等**：轮级任务、重新评分任务与单个候选重新执行任务
 * 各有一个集合，只等第一个会让 `drainRunningTasks()` 在「一轮跑完之后、某候选的重评/重新执行还在跑」时
 * 提前返回，而它们会在测试已经拆掉临时目录之后继续写盘。
 * 用 while 而不是一次性 `allSettled`：等待期间可能又有新的轮开始，一次等干净更符合「关停」的语义。
 */
export async function drainRunningTasks(): Promise<void> {
  while (runTasks.size > 0 || rescoreTasks.size > 0 || retryTasks.size > 0 || followUpTasks.size > 0) {
    await Promise.allSettled([
      ...runTasks.values(),
      ...rescoreTasks.values(),
      ...retryTasks.values(),
      ...followUpTasks.values(),
    ]);
  }
}

/* ===================================================================================================
 * 重启恢复
 * =================================================================================================== */

/**
 * 服务重启恢复：把仍处 `preparing` / `running` / `judging` 的候选标 `interrupted`（**不自动续跑**：
 * agent 子进程已随服务消失，续跑需要独立进程托管，成本远超收益）。
 *
 * 只动这三种状态——终态行（judged / failed / timed-out / canceled / skipped / interrupted）一律不碰：
 * 把「上次失败」改写成「被中断」会抹掉失败原因，使用者就再也看不到那一行到底为什么没出分。
 * 判据直接用 `isRunningCandidate`（界面判「这个候选在不在跑」用的是同一个函数）：恢复必须沿用编排层已有的
 * 那套状态划分，**不新发明第二套**——两套判据一旦分叉，最先漂移的就是「哪些状态算在途」。
 *
 * 状态改写**走 `setCandidateStatus`、轮级收尾走 `setRunStatus`**，不是直接改对象字段再 `saveRun`：
 * 恢复同样受「每次状态变更由同一个函数同时写快照与追加事件」这条不变式约束，
 * 而静态守卫会逐条扫源码（`static-assertions.test.ts`）——`candidate.status = …` 会同时命中
 * 「直接给 .status 赋值」「状态事件出圈」「第二处 saveRun」三条判据，把那条 Critical 的守卫染红。
 * 走 `setCandidateStatus` 还顺带保证「快照里那一行」与「事件里那一条」永远同源。而「不覆盖别人改过的候选」这条
 * 承诺**不是**靠 `listRuns()` 的结果成立的——它只用来挑出「看起来在途」的候选——而是靠改写前对**磁盘上的
 * 当前快照**做的二次复检（见循环内的注释）。
 *
 * 顺带把该轮收成 `partial` 并补 `finishedAt`（终态不止候选级）：否则界面会一直显示
 * 「运行中」，而实际上没有任何行在跑，使用者只能干等。轮级状态在协议里没有对应的事件类型
 * （`AgentEvent` 八个成员全是候选级的），故这一笔只有快照、没有事件——与 `finalizeRun` 同一口径。
 *
 * 逐行 / 逐轮都吞掉异常并记 WARN：恢复的输入是**上一个进程留下的磁盘状态**，其中任何一条坏掉
 * （目录被手工删、磁盘满、文件被占）都不该挡住其它行与其它轮次，更不该让启动钩子抛错——
 * 启动钩子抛错会让整个 Next 服务起不来。
 *
 * 调用点**唯一**：`apps/web-next/instrumentation.ts` 的 `register()`（Next 的服务启动钩子）。
 * 返回值的 `recovered` 是**被改写为 interrupted 的候选数**（不是轮数）——启动日志按它报数。
 */
export function recoverInterruptedRuns(): { recovered: number } {
  let recovered = 0;
  let touchedRuns = 0;

  for (const listed of listRuns()) {
    const interrupted = listed.candidates.filter((candidate) => isRunningCandidate(candidate.status));
    if (interrupted.length === 0) continue;

    for (const candidate of interrupted) {
      try {
        // **二次复检**：`listRuns()` 的结果只用来挑出「看起来在途」的候选，而 `setCandidateStatus`
        // 只按 id 定位、**不比对当前状态**——若某一行在 `listRuns()` 与这次改写之间跑完（`judged`），
        // 恢复就会把它的分数与状态一起改写成 `interrupted`，使用者永久丢掉那一分（正是本函数 JSDoc
        // 开头那条「终态行一字不动」要防的事）。复检读的是**磁盘上的当前快照**（`getRunForWrite`），
        // 只在它此刻仍然在途时才改写。今天的唯一调用点（启动钩子）那一瞬没有行在跑，所以这条是
        // **纵深防御**而不是现行缺陷——但它让「不覆盖别人改过的候选」这句承诺真的成立。
        const current = getRunForWrite(listed.id).candidates.find((one) => one.id === candidate.id);
        if (current === undefined || !isRunningCandidate(current.status)) continue;
        // 事件日志里要留一句：日志抽屉停在半路时，看的人必须能区分「模型没说话」与「服务没了」
        publishCandidateEvent(listed.id, candidate.id, {
          type: 'log',
          stream: 'stderr',
          text: '服务重启：该候选执行已中断（agent 子进程随服务退出，不自动续跑）；点「开始」可重跑该候选。',
        });
        setCandidateStatus(listed.id, candidate.id, 'interrupted');
        // 与 abortCandidate / settleStopped 同一口径：终态之后补一条 `end`，日志抽屉里「这个候选结束了、
        // 为什么结束」才有完整的一句（五种终态由编排层记账区分，`exitReason` 就是那本账）
        publishCandidateEvent(listed.id, candidate.id, { type: 'end', exitReason: 'interrupted' });
        recovered += 1;
      } catch (error) {
        // 恢复不了这个候选不影响别的候选：状态可能已在快照里落好（setCandidateStatus 先落盘再发事件），
        // 界面照样能看到「已中断」；这里只保证「一条坏数据不挡住其余恢复」并把原因留在日志里
        log.warn('恢复该候选失败（继续恢复其它行）', {
          runId: listed.id,
          candidateId: candidate.id,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }

    try {
      // `?? 新时间` 而不是无条件刷新：同一轮被恢复两次时 finishedAt 不该跳（幂等）
      setRunStatus(listed.id, { status: 'partial', finishedAt: listed.finishedAt ?? new Date().toISOString() });
      touchedRuns += 1;
    } catch (error) {
      log.warn('恢复时收尾轮状态失败（继续恢复其它轮）', {
        runId: listed.id,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (recovered > 0) log.warn('服务重启：已把中断的候选标记为 interrupted', { candidates: recovered, runs: touchedRuns });
  return { recovered };
}

/**
 * 适配器交出来的正文**里有没有东西**（`EvalCandidate.emptyAnswer` 的判据）。
 *
 * 三档都算「没有正文」：`null` / **`undefined`** / 纯空白。`undefined` 这一档不是理论情形 ——
 * 行还在跑时 `result` 可能只带部分字段，此时 `.trim()` 会抛，而抛在行写入路径上会让
 * **整次 patchCandidate 失败**（症状是「跑动期的读数一直不出现」，看起来像厂商没报，实际是我们自己炸了）。
 *
 * 只在这里做判定、不往上游加守卫：适配器侧的「空正文不进 `finalText`」是另一层的事
 * （由一致性套件拦），判据不该依赖它 —— 夹具能造出空串与纯空白，两样都要算「没答」。
 */
function hasReplyBody(text: unknown): boolean {
  return typeof text === 'string' && text.trim() !== '';
}
