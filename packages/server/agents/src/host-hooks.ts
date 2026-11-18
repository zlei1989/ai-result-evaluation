/**
 * 厂商**宿主进程**的停机回收登记口。
 *
 * 为什么单列一层：agents 包的「在途会话」由 `turn.ts` 的 `liveSessions` 管，而 OpenClaw 的 Gateway
 * 是一个**跨 run 复用**的宿主进程——它不在任何一次 run 的句柄里。宿主停机时，`disposeLiveSessions()`
 * 先停会话，再调这里登记的回收函数；这样 `turn.ts` 不必知道任何厂商名。
 *
 * 注册是幂等的：同一个函数重复注册只保留一份。
 */
import { createLogger } from '@aieval/core';

const logger = createLogger('agents/host-hooks');

const disposers = new Set<() => Promise<void>>();

/** 登记一个宿主回收函数；返回注销函数（测试用） */
export function registerAgentHostDisposer(disposer: () => Promise<void>): () => void {
  disposers.add(disposer);
  return () => disposers.delete(disposer);
}

/** 宿主停机：逐个调回收函数；一个失败不挡其余（与 `disposeLiveSessions` 的逐会话 try/catch 同源） */
export async function disposeAgentHosts(): Promise<void> {
  for (const disposer of [...disposers]) {
    try {
      await disposer();
    } catch (error) {
      logger.error('宿主回收函数失败（继续回收其余宿主）', { error });
    }
  }
}
