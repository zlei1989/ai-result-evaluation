/**
 * Next 服务启动钩子（node 与 edge 共用入口）：把 Node 专属的启动工作交给 `./instrumentation-node`。
 * 位置由 Next 规定：`instrumentation.ts` 放在应用根（或 src/），**不能**放进 app/。
 *
 * 为什么是「薄入口 + 动态 import 的 Node 模块」而不是把逻辑写在这里：Next 的边缘编译会**静态扫描**
 * 本文件的整个模块图，`process.once` / `process.kill` / `process.removeListener` / `process.pid`
 * 只要出现在这里（哪怕包在运行期守卫后面），每次编译都会刷「A Node.js API is used (...) which is
 * not supported in the Edge Runtime」。它们只能放进一个在 `NEXT_RUNTIME !== 'edge'` 分支里动态
 * import 的模块：边缘那次编译把条件折成常量 false，该模块因此完全不进边缘模块图。
 *
 * 为什么用「排除 edge」而不是「只认 nodejs」：恢复必须**真的发生**。写成 `=== 'nodejs'` 时，
 * 一旦该环境变量在某次运行里没被设置，恢复会静默不执行——那是最难发现的一类故障
 * （界面永远显示上一轮「运行中」）。Next 只有 node 与 edge 两种运行时，排除 edge 即可。
 *
 * 为什么动态 import 放在 `register` 里面：文档建议把副作用集中在 register 里
 *（node_modules/next/dist/docs/01-app/02-guides/instrumentation.md 的「Importing runtime-specific code」），
 * 且 import 必须落在能被常量折叠的那条 `if` 分支内，否则边缘编译仍会解析 Node 模块。
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'edge') {
    const { startNodeInstrumentation } = await import('./instrumentation-node');
    await startNodeInstrumentation();
  }
}
