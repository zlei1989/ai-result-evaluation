/**
 * 宿主 `openclaw` CLI 的定位与版本闸。
 *
 * 为什么 OpenClaw 不进仓内依赖：包解包约 300 MB、5300+ 文件、`engines` 是
 * `>=24.16.0 <25 || >=26.1.0`；把它塞进 `packages/server/agents` 会让 lockfile 与
 * `serverExternalPackages` 同时背上一棵与评测无关的树。本适配器只需要那个可执行文件，
 * 于是按「宿主外部 CLI」处理。
 *
 * 定位顺序（从最稳的形态到最泛的命令）：
 *   1. `AIEVAL_OPENCLAW_BIN` 显式覆盖；失效不致命，记 WARN 后继续找，避免上一次安装留下的
 *      失效路径把整家锁死（受管安装升级后旧包装脚本的目标会被删掉，正是这一格）；
 *   2. `~/.openclaw/runtime/openclaw-<version>` 自动发现（OpenClaw 受管安装的落点）。两种布局都认：
 *      `<root>/openclaw.mjs`（自解包）与 `<root>/node_modules/openclaw/openclaw.mjs`（npm prefix）；
 *      命中的是「node 可执行文件 + 入口绝对路径」，不走包装脚本，因此不受 host 子进程
 *      `HOME` 清洗的影响；
 *   3. `PATH` 上的 `openclaw`。
 *
 * 版本口径是**下限**不是精确版本：Gateway wire 固定为 v4（握手时显式校验），跨版本的差异在
 * 能力面（工具表 / 新工具），不在协议面。`OPENCLAW_MIN_VERSION` 是本适配器验证过的最老版本；
 * 更新的版本按协议握手与调用失败判，不在加载期猜。
 *
 * 三条判据都是**响亮失败**，不静默降级：
 *   1. 找不到可执行文件 ⇒ `AGENT_LOAD_FAILED` 文案列出全部尝试过的候选；
 *   2. 版本低于下限 ⇒ 点名下限与本机版本；
 *   3. 宿主 Node 不满足 OpenClaw 的运行下限 ⇒ `node-version` 语义，明说「重装包无效」。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLogger } from '@aieval/core';
import { AgentLoadError } from '../../errors';

const logger = createLogger('agents/openclaw/binary');

/** 本适配器验证过的最老 OpenClaw 版本；更新的版本按 wire v4 握手兼容 */
export const OPENCLAW_MIN_VERSION = '2026.9.4';

/** OpenClaw 的 Node 下限（与它 package.json 的 engines 逐字同源） */
export const OPENCLAW_NODE_FLOORS = [
  { major: 24, minor: 16, patch: 0 },
  { major: 26, minor: 1, patch: 0 },
] as const;

/** 定位结果的来源：显式覆盖 / 受管运行时发现 / PATH */
export type OpenClawBinarySource = 'env' | 'runtime' | 'path';

/** 定位结果：可执行文件 + 它自报的版本 */
export interface OpenClawBinary {
  /** 直接命令；runtime 发现时是 `process.execPath` */
  command: string;
  /** spawn 时插在 `gateway` 之前的参数；runtime 发现时是 `openclaw.mjs` 的绝对路径 */
  args?: readonly string[];
  version: string;
  source: OpenClawBinarySource;
  /** runtime 发现时的安装根；命令形态为 undefined */
  installRoot?: string;
}

/** 安装指引：文案里只出现这一条，别让用户去猜包管理器 */
export const OPENCLAW_INSTALL_HINT = ' curl -fsSL https://openclaw.ai/install.sh | bash';

/** 解析版本号；认 `OpenClaw 2026.11.2 (b556fdf)` 与裸 `2026.11.2` 两种形态 */
export function parseOpenClawVersion(output: string): string | null {
  const match = /OpenClaw\s+([0-9][0-9A-Za-z.\-+]*)/.exec(output) ?? /\b(\d{4}\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

/** 把 `x.y.z` 截成三段数字；非数字段按 0 处理（预发布后缀不参与比较） */
function versionParts(version: string): [number, number, number] {
  const [major = 0, minor = 0, patch = 0] = version
    .split(/[.\-+]/)
    .slice(0, 3)
    .map((part) => Number.parseInt(part, 10));
  return [Number.isFinite(major) ? major : 0, Number.isFinite(minor) ? minor : 0, Number.isFinite(patch) ? patch : 0];
}

/** 比较两个 `x.y.z`：负数表示 a 更老，0 表示同版本 */
export function compareOpenClawVersions(a: string, b: string): number {
  const left = versionParts(a);
  const right = versionParts(b);
  for (let index = 0; index < 3; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** 版本是否在本适配器的支持线下限之上（含下限） */
export function isSupportedOpenClawVersion(version: string): boolean {
  return compareOpenClawVersions(version, OPENCLAW_MIN_VERSION) >= 0;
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

/** 一次版本探测：成功给出可执行形态，失败给出可读原因（拼进总错误） */
type VersionProbe =
  | { ok: true; version: string }
  | { ok: false; reason: string };

/**
 * 用 `--version` 探一个候选。`home` 非空时把 `HOME` / `USERPROFILE` 指到探测用的临时目录，
 * 与 host 子进程的清洗后环境同形——依赖真实 `$HOME` 找运行时的包装脚本在这里就会被拒，
 * 而不是等 Gateway 起进程时才以一句 `Cannot find module` 爆掉。
 */
function probeVersion(
  command: string,
  args: readonly string[],
  home: string,
): VersionProbe {
  const result = spawnSync(command, [...args, '--version'], {
    encoding: 'utf8',
    timeout: 15_000,
    env: { ...process.env, HOME: home, USERPROFILE: home },
  });
  if (result.error !== undefined) {
    return { ok: false, reason: `找不到可执行文件（${command}）：${result.error.message}` };
  }
  if (result.status !== 0) {
    const output = (result.stderr || result.stdout).trim().slice(0, 400);
    return { ok: false, reason: `openclaw --version 失败（退出码 ${String(result.status)}）：${output}` };
  }
  const version = parseOpenClawVersion(`${result.stdout}\n${result.stderr}`);
  if (version === null) {
    return { ok: false, reason: `--version 输出里认不出 OpenClaw 版本：${(result.stdout || result.stderr).trim().slice(0, 300)}` };
  }
  if (!isSupportedOpenClawVersion(version)) {
    return {
      ok: false,
      reason: `版本 ${version} 低于适配器下限 ${OPENCLAW_MIN_VERSION}`,
    };
  }
  return { ok: true, version };
}

/** 受管运行时的一格：安装根 + 入口绝对路径 + 目录名里的版本（只用于排序） */
export interface RuntimeCandidate {
  installRoot: string;
  entry: string;
  /** 目录名解析出的版本；探测成功后以 `--version` 为准 */
  namedVersion: string;
}

/**
 * 扫 `~/.openclaw/runtime` 下的受管安装。
 *
 * 两种布局都收：自解包安装把入口放在根上，npm prefix 安装放在 `node_modules/openclaw/` 下。
 * 目录名不合版本形状的（`config-baseline` / `model-registry` 这类）直接跳过。
 */
export function discoverOpenClawRuntimes(runtimeRoot: string): RuntimeCandidate[] {
  let names: string[];
  try {
    // 不按 `isDirectory()` 过滤：托管安装可能把版本目录做成软链，入口是否存在才是判据
    names = readdirSync(runtimeRoot).filter((name) => name.startsWith('openclaw-'));
  } catch {
    return [];
  }
  const candidates: RuntimeCandidate[] = [];
  for (const name of names) {
    const namedVersion = name.slice('openclaw-'.length);
    if (!/^\d{4}\.\d+\.\d+/.test(namedVersion)) continue;
    const installRoot = join(runtimeRoot, name);
    const entry = [
      join(installRoot, 'openclaw.mjs'),
      join(installRoot, 'node_modules', 'openclaw', 'openclaw.mjs'),
    ].find((file) => existsSync(file));
    if (entry === undefined) continue;
    candidates.push({ installRoot, entry, namedVersion });
  }
  // 目录名倒序只是少探几次；真正的判据是每格 `--version` 的自报版本
  return candidates.sort((left, right) => compareOpenClawVersions(right.namedVersion, left.namedVersion));
}

/**
 * 真实用户 home：受管安装的发现根在它下面；`process.env` 只按点号读。
 * Windows 上 `HOME` 可能被 Git Bash 设成 POSIX 形态（`/c/Users/...`），优先用 `USERPROFILE`。
 */
function userHome(): string | null {
  const home = process.env.HOME?.trim();
  const userProfile = process.env.USERPROFILE?.trim();
  const candidates = process.platform === 'win32' ? [userProfile, home] : [home, userProfile];
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate !== '') return candidate;
  }
  return null;
}

/** 造一个探测用 home：包装脚本若依赖真实 `$HOME` 就会在这一步失败 */
function probeHome(): string {
  return mkdtempSync(join(tmpdir(), 'aieval-openclaw-home-'));
}

/** 删探测用 home：路径由本函数生成、在 `tmpdir()` 之下 */
function removeProbeHome(home: string): void {
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // 临时目录清理失败不影响定位结果；不把清理失败升级成加载失败
  }
}

/**
 * 解析可执行文件并校验版本与 Node。
 *
 * 显式覆盖失效时**不直接抛**：继续按受管运行时、PATH 找，最终错误里带上每一格的失败原因。
 * 这样「上一次安装留下的失效包装脚本」不会把已经装好的新版本一起挡在门外。
 */
export function resolveOpenClawBinary(): OpenClawBinary {
  const nodeVersion = process.versions.node;
  if (!isSupportedOpenClawNode(nodeVersion)) {
    throw binaryError(
      `OpenClaw 需要 Node >=24.16 <25 或 >=26.1，本机是 ${nodeVersion}——`
      + '升级 Node 后重试；重装 openclaw 不会让这一格变好',
    );
  }

  const attempts: string[] = [];
  const home = probeHome();
  try {
    const explicit = process.env.AIEVAL_OPENCLAW_BIN?.trim();
    if (explicit !== undefined && explicit !== '') {
      const probe = probeVersion(explicit, [], home);
      if (probe.ok) return { command: explicit, args: [], version: probe.version, source: 'env' };
      attempts.push(`AIEVAL_OPENCLAW_BIN=${explicit}：${probe.reason}`);
      logger.warn('AIEVAL_OPENCLAW_BIN 不可用，继续查找受管安装与 PATH', {
        command: explicit,
        reason: probe.reason,
      });
    }

    const usable: OpenClawBinary[] = [];
    const realHome = userHome();
    if (realHome !== null) {
      const runtimeRoot = join(realHome, '.openclaw', 'runtime');
      for (const candidate of discoverOpenClawRuntimes(runtimeRoot)) {
        const probe = probeVersion(process.execPath, [candidate.entry], home);
        if (probe.ok) {
          usable.push({
            command: process.execPath,
            args: [candidate.entry],
            version: probe.version,
            source: 'runtime',
            installRoot: candidate.installRoot,
          });
          continue;
        }
        attempts.push(`${candidate.installRoot}：${probe.reason}`);
      }
    }

    const pathProbe = probeVersion('openclaw', [], home);
    if (pathProbe.ok) {
      usable.push({ command: 'openclaw', args: [], version: pathProbe.version, source: 'path' });
    } else {
      attempts.push(`PATH 上的 openclaw：${pathProbe.reason}`);
    }

    if (usable.length > 0) {
      // PATH 可能是用户自己的更新版本；发现到多格时取版本最高的那格。
      // 同版本优先受管运行时：它用 node + 绝对入口，不依赖包装脚本，也不会受 host 子进程 HOME 影响。
      usable.sort((left, right) => compareOpenClawVersions(right.version, left.version)
        || (left.source === 'runtime' ? -1 : right.source === 'runtime' ? 1 : 0));
      return usable[0]!;
    }
  } finally {
    removeProbeHome(home);
  }

  throw binaryError(
    `找不到可用的 OpenClaw（要求 >= ${OPENCLAW_MIN_VERSION}）。已尝试：\n`
    + `${attempts.map((attempt) => `- ${attempt}`).join('\n')}\n`
    + `请安装 OpenClaw ${OPENCLAW_MIN_VERSION} 或更新版本${OPENCLAW_INSTALL_HINT}，`
    + '或用 AIEVAL_OPENCLAW_BIN 指定绝对路径',
  );
}
