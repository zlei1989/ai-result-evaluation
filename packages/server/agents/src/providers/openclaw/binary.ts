/**
 * 宿主 `openclaw` CLI 的定位与版本闸。
 *
 * 为什么 OpenClaw 不进仓内依赖：包解包约 300 MB、5300+ 文件、`engines` 是
 * `>=24.16.0 <25 || >=26.1.0`；把它塞进 `packages/server/agents` 会让 lockfile 与
 * `serverExternalPackages` 同时背上一棵与评测无关的树。本适配器只需要那个可执行文件，
 * 于是按「宿主外部 CLI」处理：`AIEVAL_OPENCLAW_BIN` 优先，否则从 `PATH` 找。
 *
 * 三条判据都是**响亮失败**，不静默降级：
 *   1. 找不到可执行文件 ⇒ `AGENT_LOAD_FAILED` 文案点名安装命令；
 *   2. 版本不是本适配器验过的 `2026.11.2` ⇒ 点名「验过的版本」与本机版本；
 *   3. 宿主 Node 不满足 OpenClaw 的运行下限 ⇒ `node-version` 语义，明说「重装包无效」。
 */
import { spawnSync } from 'node:child_process';
import { AgentLoadError } from '../../errors';

/** 本适配器唯一验过的 OpenClaw 版本；协议与配置面的结论都只对这一版成立 */
export const OPENCLAW_SUPPORTED_VERSION = '2026.11.2';

/** OpenClaw 的 Node 下限（与它 package.json 的 engines 逐字同源） */
export const OPENCLAW_NODE_FLOORS = [
  { major: 24, minor: 16, patch: 0 },
  { major: 26, minor: 1, patch: 0 },
] as const;

/** 定位结果：可执行文件 + 它自报的版本 */
export interface OpenClawBinary {
  command: string;
  version: string;
}

/** 安装指引：文案里只出现这一条，别让用户去猜包管理器 */
export const OPENCLAW_INSTALL_HINT = ' curl -fsSL https://openclaw.ai/install.sh | bash';

/** 解析版本号；认 `OpenClaw 2026.11.2 (b556fdf)` 与裸 `2026.11.2` 两种形态 */
export function parseOpenClawVersion(output: string): string | null {
  const match = /OpenClaw\s+([0-9][0-9A-Za-z.\-+]*)/.exec(output) ?? /\b(\d{4}\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

/** 比较 `x.y.z` 与下限；只比较数字段，预发布后缀按同版本处理 */
function atLeastFloor(version: string, floor: { major: number; minor: number; patch: number }): boolean {
  const [major = 0, minor = 0, patch = 0] = version.split(/[.\-+]/).slice(0, 3).map((part) => Number.parseInt(part, 10));
  if (major !== floor.major) return major > floor.major;
  if (minor !== floor.minor) return minor > floor.minor;
  return patch >= floor.patch;
}

/**
 * 宿主 Node 是否在 OpenClaw 支持的线上：24.16+ 的 24.x，或 26.1+ 的 26.x。
 * **不**接受 25.x（OpenClaw 自己也不接受）：这条闸与厂商 `engines` 逐字同源。
 */
export function isSupportedOpenClawNode(version: string): boolean {
  const major = Number.parseInt(version.split('.')[0] ?? '', 10);
  if (major === 24) return atLeastFloor(version, OPENCLAW_NODE_FLOORS[0]);
  if (major === 26) return atLeastFloor(version, OPENCLAW_NODE_FLOORS[1]);
  return false;
}

/** 造一个带 `AGENT_LOAD_FAILED` 的错：复用 `AgentLoadError` 的归因，但文案由本处给 */
function binaryError(message: string, cause?: unknown): AgentLoadError {
  const error = new AgentLoadError('openclaw（宿主 CLI）', cause ?? message, { variant: 'missing' });
  // `AgentLoadError` 的默认文案会给 `pnpm add openclaw`——对宿主 CLI 是**恒无效**的指令。
  // 这里只覆盖 message，`code` / `packageName` / 栈信息保持原样，归因仍是 AGENT_LOAD_FAILED。
  error.message = message;
  return error;
}

/**
 * 解析可执行文件并校验版本与 Node。`AIEVAL_OPENCLAW_BIN` 可指向任意命令（含带参数的包装脚本时
 * 请写成绝对路径；本函数不拆参数）。
 */
export function resolveOpenClawBinary(): OpenClawBinary {
  const command = process.env.AIEVAL_OPENCLAW_BIN?.trim() || 'openclaw';
  const nodeVersion = process.versions.node;
  if (!isSupportedOpenClawNode(nodeVersion)) {
    throw binaryError(
      `OpenClaw 需要 Node >=24.16 <25 或 >=26.1，本机是 ${nodeVersion}——`
      + '升级 Node 后重试；重装 openclaw 不会让这一格变好',
    );
  }
  const result = spawnSync(command, ['--version'], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  if (result.error !== undefined) {
    throw binaryError(
      `找不到 openclaw 可执行文件（${command}）：${result.error.message}。`
      + `请安装 OpenClaw ${OPENCLAW_SUPPORTED_VERSION}${OPENCLAW_INSTALL_HINT}，`
      + '或用 AIEVAL_OPENCLAW_BIN 指定绝对路径',
      result.error,
    );
  }
  if (result.status !== 0) {
    throw binaryError(
      `openclaw --version 失败（退出码 ${String(result.status)}）：${(result.stderr || result.stdout).trim().slice(0, 400)}。`
      + `请确认安装的是 OpenClaw ${OPENCLAW_SUPPORTED_VERSION}`,
    );
  }
  const version = parseOpenClawVersion(`${result.stdout}\n${result.stderr}`);
  if (version === null) {
    throw binaryError(`openclaw --version 的输出里认不出 OpenClaw 版本：${(result.stdout || result.stderr).trim().slice(0, 300)}`);
  }
  if (version !== OPENCLAW_SUPPORTED_VERSION) {
    throw binaryError(
      `OpenClaw 版本不受支持：本适配器验过的是 ${OPENCLAW_SUPPORTED_VERSION}，本机是 ${version}——`
      + `请安装 ${OPENCLAW_SUPPORTED_VERSION}（或用 AIEVAL_OPENCLAW_BIN 指向该版本）`,
    );
  }
  return { command, version };
}
