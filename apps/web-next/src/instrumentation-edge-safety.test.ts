// @vitest-environment node
/**
 * **边缘编译不许在启动钩子的静态模块图里看见 Node 专属的 `process.*`**。
 *
 * 为什么需要这一条：`instrumentation.ts` 是 node 与 edge **两个运行时共用的入口**，Next 会在边缘
 * 那次编译里静态扫描整个模块（运行期 `if (process.env.NEXT_RUNTIME === 'edge') return` 拦不住扫描），
 * 于是 `process.once` / `process.kill` / `process.removeListener` / `process.pid` 这类调用每次编译都
 * 刷一串「A Node.js API is used (...) which is not supported in the Edge Runtime」。反过来说，**行为
 * 用例全绿也发现不了它**：那些调用在 edge 分支里根本不会执行，唯一的信号是 Next 的编译告警。
 * 边缘运行时里的 `process` 只有 `env` 这一格，除此之外一律不可用。
 *
 * 判据（源码级，运行期观测不到这一层）：
 *   1. 入口 `instrumentation.ts` 只许碰 `process.env.*`；
 *   2. Node 专属的启动逻辑只许经**动态** `import()` 进来——静态 `import` 会把它重新拉回边缘模块图，
 *      边缘那次编译照样会把里面的 Node API 判违规。
 *
 * 这是 dev server 编译日志的确定性替身：日志那条链要起真服务，进不了常规门禁；本文件只读源码。
 * 扫描面刻意只有入口文件——`instrumentation-node.ts` 里当然有 Node API，它不该被边缘看见。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/** 应用根：本文件在 `apps/web-next/src/` 下 */
const appRoot = join(import.meta.dirname, '..');

/** 边缘编译会扫描的入口（相对应用根） */
const ENTRY = 'instrumentation.ts';

/** Node 专属启动逻辑的宿主：只许动态 import */
const NODE_ONLY_MODULE = 'instrumentation-node';

/**
 * 去掉注释（保持行号不变，违规信息里的行号才对得上文件）。注释里会写 `process.once` 这类词，
 * 不剥就会把说明判成违规。字符串字面量里的 `//` 不处理——本入口没有含 `://` 的字符串，
 * 且方向是漏报不是误报。
 */
function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

describe('instrumentation 入口的边缘安全', () => {
  const file = join(appRoot, ENTRY);
  const source = ts.createSourceFile(
    file,
    stripComments(readFileSync(file, 'utf8')),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );

  it('入口只碰 process.env（边缘运行时里 process 只有 env）', () => {
    const violations: string[] = [];
    const visit = (node: ts.Node): void => {
      if (
        ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'process' &&
        node.name.text !== 'env'
      ) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        violations.push(`${ENTRY}:${line + 1} 用了 process.${node.name.text}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);

    expect(violations).toEqual([]);
  });

  it('Node 专属启动逻辑只经动态 import 进入（静态 import 会把它拉回边缘模块图）', () => {
    const violations: string[] = [];
    const visit = (node: ts.Node): void => {
      // 只有顶部 import / export-from 是静态边；`await import(...)` 是 ImportCall，不在其中
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier !== undefined &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        node.moduleSpecifier.text.split('/').pop() === NODE_ONLY_MODULE
      ) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        violations.push(`${ENTRY}:${line + 1} 静态引用了 ${NODE_ONLY_MODULE}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);

    expect(violations).toEqual([]);
  });
});
