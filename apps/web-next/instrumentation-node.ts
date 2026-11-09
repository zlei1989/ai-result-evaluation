/**
 * Node 运行时专用的启动钩子：把上一个进程留下的在途候选标成 interrupted（F10，不自动续跑），
 * 并在 SIGTERM / SIGINT 上装停机回收（释放本进程在册的在途会话，见 `installShutdown`）。
 *
 * 为什么单独一个文件、且只能被动态 import：`instrumentation.ts` 是 node 与 edge 共用的入口，
 * Next 的边缘编译会**静态扫描**入口的整个模块图——运行期守卫拦不住扫描，所以本文件里的
 * `process.once` / `process.kill` / `process.removeListener` / `process.pid` 只要被静态拉进去，
 * 每次边缘编译都会刷「A Node.js API is used (...) which is not supported in the Edge Runtime」。
 * 入口在 `NEXT_RUNTIME !== 'edge'` 的分支里动态 import 本文件：edge 那次编译把条件折成
 * 常量 false，本文件因此完全不进边缘模块图。
 *
 * 为什么经 `@aieval/api` 转出而不是直连 `@aieval/evaluator` / `@aieval/agents`：依赖方向表里
 * web-next 只到 api / core / ui / client / contracts（AGENTS.md），那两个包既不在其中、也不在
 * apps/web-next/package.json 的依赖里（pnpm 的严格 node_modules 下直连解析失败）。
 */
import type { Logger } from '@aieval/core';

/** 收停机信号的信号集合：两个都能被优雅处理；`SIGKILL` 接不到，那一格不可闭合 */
const SHUTDOWN_SIGNALS: readonly NodeJS.Signals[] = ['SIGTERM', 'SIGINT'];

/**
 * 停机预算：在途会话的释放走完（或超过这段时间）就按原信号退出。
 * 为什么必须有上限：释放本身可能无界（适配器连 `dispose` 都叫不醒的迭代器），而停机不能因此永远不落。
 * 10 秒 ≈ 释放第二段的 5 秒交卷窗口 + dispose 的余量。
 */
const SHUTDOWN_GRACE_MS = 10_000;

/** 只装一次：`startNodeInstrumentation()` 在一个进程里只跑一次，重复装会让同一个信号上挂多条回收路径 */
let shutdownInstalled = false;

/**
 * 装停机回收：收到信号先释放本进程在册的在途会话，再按原信号退出。
 *
 * 三条口径：
 *   · **不接管宿主的退出语义**：释放完摘掉自己的处理器、重发同一信号，退出码与「谁杀的」交回缺省动作。
 *     不用 `process.exit()`——那会连带跳过宿主自己的清理（而且信号是宿主的，不是我们的）；
 *   · **释放失败不挡退出**：记 ERROR 后照常重发。停机路径上「退出」比「回收干净」更硬；
 *   · **先全部发起停止、再一起等**：逐个「停一个等一个」会让第 N 个会话白等前面每一个的交卷窗口
 *     （顺序由 `disposeLiveSessions()` 保证，这一层只负责给预算与退出）。
 *
 * 为什么装在这一层：在途会话由 `runTurn` 登记在 agents 包内，而**宿主进程**是唯一能看到全部会话的地方；
 * 下一次启动的 `recoverInterruptedRuns()` 只管状态（把在途行标 interrupted），回收不了任何子进程
 *（SDK 代 spawn 的工具子进程是 detach 的，宿主一死它们被 reparent 到 init 继续跑）。
 */
function installShutdown(
  signal: NodeJS.Signals,
  dispose: () => Promise<void>,
  log: Logger,
): void {
  const handler = (): void => {
    process.removeListener(signal, handler);
    void shutdown(signal, dispose, log);
  };
  process.once(signal, handler);
}

/** One shutdown: release (with budget) then re-raise the original signal; never throws -- nothing may block exit.
 *
 * 首行刻意写成 ASCII：Next 16 的代码帧渲染器在含中文的候选上会切字符边界并 panic（见 AGENTS.md 的
 * 「边界与工具链的已知坑」），而这个候选正是它在启动时唯一会渲染的那一行。中文口径与上面那句同义：
 * 一次停机，先释放（带预算）再重发原信号；本函数不抛——停机路径上任何异常都不得挡住退出。
 */
async function shutdown(
  signal: NodeJS.Signals,
  dispose: () => Promise<void>,
  log: Logger,
): Promise<void> {
  log.warn('宿主收到停机信号：开始回收在途会话', { signal, graceMs: SHUTDOWN_GRACE_MS });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      dispose(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SHUTDOWN_GRACE_MS);
      }),
    ]);
  } catch (error) {
    log.error('停机回收失败（继续按原信号退出）', {
      signal,
      reason: error instanceof Error ? error.message : String(error),
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  log.info('停机回收结束：按原信号退出', { signal });
  process.kill(process.pid, signal);
}

/**
 * Node 运行时的启动入口：先恢复被中断的候选，再装停机回收。
 *
 * 恢复失败不能把服务拖垮：只记 ERROR，宁可用「状态不对」也不让整个服务起不来；停机回收则在恢复的
 * try/catch **之外**登记——上面那一步失败（磁盘读不了）不该顺带把回收也丢掉，在途子进程与候选状态
 * 是两件事，回收那一件与恢复成不成功无关。
 */
export async function startNodeInstrumentation(): Promise<void> {
  const [{ recoverInterruptedRuns, disposeLiveSessions }, { createLogger }] = await Promise.all([
    import('@aieval/api'),
    import('@aieval/core'),
  ]);
  const log = createLogger('instrumentation');

  try {
    const { recovered } = recoverInterruptedRuns();
    log.info('服务启动：已完成被中断候选的恢复', { recovered });
  } catch (error) {
    log.error('服务启动恢复失败（服务继续启动）', {
      reason: error instanceof Error ? error.message : String(error),
    });
  }

  if (!shutdownInstalled) {
    shutdownInstalled = true;
    for (const signal of SHUTDOWN_SIGNALS) installShutdown(signal, disposeLiveSessions, log);
  }
}
