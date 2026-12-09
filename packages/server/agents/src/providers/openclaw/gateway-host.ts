/**
 * OpenClaw Gateway 的**宿主生命周期**：起进程、握手、复用、回收。
 *
 * 为什么需要池：一个默认配置的 Gateway 进程 RSS 约 1.6 GB、冷启动 4–6 s；每个 run 起一个会让
 * 「无界并发」直接变成 OOM。池按**环境键**（路由 + 权限 + MCP/skills + 头）复用，同环境的 run
 * 只多一条 session；不同环境各占一个 host，并用上限 + 空闲回收兜住内存。
 *
 * 三条边界，写在这里避免下一个人误读：
 *   1. **不做自动重连**：host 崩了，在途 run 失败（`AGENT_FAILED`）；下一次 acquire 重新起。
 *   2. **回收是「整棵进程树 + 等确认」**：Gateway 会 spawn 子进程（插件、MCP stdio、工具），
 *      只杀直接子进程会留下孙进程捏着 state 目录；走 `terminateProcessTree`，等不到退出记 WARN。
 *   3. **状态目录保留**：resume 依赖它；host 空闲回收只关进程，不删目录。
 *
 * 凭据只出现在 host 的 `config.json`（0600）；子进程环境是**白名单清洗**的，不继承宿主
 * `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `OPENCLAW_*`（除本适配器显式设置的几格）。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { createLogger, getConfigDir, materializeSkills } from '@aieval/core';
import { terminateProcessTree, type ProcessTreeChild } from '../../process-tree';
import { resolveOpenClawBinary, type OpenClawBinary } from './binary';
import {
  OPENCLAW_REQUEST_TIMEOUT_MS,
  OPENCLAW_REQUIRED_METHODS,
  type OpenClawGatewayEvent,
} from './protocol';
import { buildOpenClawGatewayConfig, openClawEnvironmentKey, type OpenClawEnvironment } from './gateway-config';
import { createOpenClawGatewayClient, type OpenClawGatewayClient } from './gateway-client';
import { getOpenClawRuntimeHooks } from './runtime-hooks';

type SpawnEnv = NonNullable<NonNullable<Parameters<typeof spawn>[2]>['env']>;

const logger = createLogger('agents/openclaw/gateway-host');

/** 每个 host 的空闲回收上限（毫秒）；可用 `AIEVAL_OPENCLAW_HOST_IDLE_MS` 覆盖 */
export const OPENCLAW_DEFAULT_HOST_IDLE_MS = 10 * 60 * 1000;
/** 同时存活的 host 上限；可用 `AIEVAL_OPENCLAW_MAX_HOSTS` 覆盖 */
export const OPENCLAW_DEFAULT_MAX_HOSTS = 2;
/** 启动/握手预算：冷启动实测 4–6 s，这里留三倍余量 */
export const OPENCLAW_HOST_READY_TIMEOUT_MS = 30_000;

/** 一份已就绪的 host；`request` 是带超时的 RPC 入口 */
export interface OpenClawHost {
  readonly key: string;
  readonly env: OpenClawEnvironment;
  readonly hostDir: string;
  readonly port: number;
  readonly client: OpenClawGatewayClient;
  request: <T = unknown>(method: string, params?: unknown) => Promise<T>;
  onEvent: (listener: (event: OpenClawGatewayEvent) => void) => () => void;
}

interface HostRecord {
  host: OpenClawHost;
  activeRuns: number;
  lastUsedAt: number;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
}

const records = new Map<string, HostRecord>();
let hostRootOverride: string | null = null;

/** 测试用：把 host state 根指到临时目录；传 null 复位 */
export function setOpenClawHostRootForTesting(root: string | null): void {
  hostRootOverride = root;
}

/** 当前 host state 根：测试覆盖 > `AIEVAL_OPENCLAW_STATE_ROOT` > 全局配置目录/openclaw */
export function getOpenClawHostRoot(): string {
  if (hostRootOverride !== null) return hostRootOverride;
  return process.env.AIEVAL_OPENCLAW_STATE_ROOT?.trim() || join(getConfigDir(), 'openclaw');
}

function readPositiveInt(raw: string | undefined, fallback: number): number {
  const value = raw === undefined ? Number.NaN : Number.parseInt(raw, 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** 默认 host 上限与空闲回收；每次现读，环境变量改了不必重启测试 */
function hostLimits(): { maxHosts: number; idleMs: number } {
  return {
    maxHosts: readPositiveInt(process.env.AIEVAL_OPENCLAW_MAX_HOSTS, OPENCLAW_DEFAULT_MAX_HOSTS),
    idleMs: readPositiveInt(process.env.AIEVAL_OPENCLAW_HOST_IDLE_MS, OPENCLAW_DEFAULT_HOST_IDLE_MS),
  };
}

/** 取一个空闲端口：监听 0 拿到真实端口后立刻关；host 启动前没有别的监听者 */
async function allocatePort(): Promise<number> {
  const hooks = getOpenClawRuntimeHooks();
  if (hooks.allocatePort !== undefined) return hooks.allocatePort();
  return new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error('无法分配 Gateway 端口'))));
    });
  });
}

/** 子进程环境：白名单底 + host 目录 + 关闭渠道/发现/重生的开关 */
export function buildOpenClawHostEnv(hostDir: string, configPath: string, stateDir: string): Record<string, string> {
  // 逐格点号读取：静态守卫禁止 `process.env[...]`（下标读写会被当成别名写入的通道），
  // 而这里确实只需要这十几个宿主键；白名单之外的变量（含各种 API key）一律不进子进程。
  const env: Record<string, string> = {};
  const path = process.env.PATH ?? process.env.Path;
  if (path !== undefined) env.PATH = path;
  const home = process.env.HOME;
  if (home !== undefined) env.HOME = home;
  const userProfile = process.env.USERPROFILE;
  if (userProfile !== undefined) env.USERPROFILE = userProfile;
  const tmpdir = process.env.TMPDIR;
  if (tmpdir !== undefined) env.TMPDIR = tmpdir;
  const tmp = process.env.TMP;
  if (tmp !== undefined) env.TMP = tmp;
  const temp = process.env.TEMP;
  if (temp !== undefined) env.TEMP = temp;
  const lang = process.env.LANG;
  if (lang !== undefined) env.LANG = lang;
  const lcAll = process.env.LC_ALL;
  if (lcAll !== undefined) env.LC_ALL = lcAll;
  const shell = process.env.SHELL;
  if (shell !== undefined) env.SHELL = shell;
  const systemRoot = process.env.SystemRoot;
  if (systemRoot !== undefined) env.SystemRoot = systemRoot;
  const comSpec = process.env.ComSpec;
  if (comSpec !== undefined) env.ComSpec = comSpec;
  const pathExt = process.env.PATHEXT;
  if (pathExt !== undefined) env.PATHEXT = pathExt;
  const windir = process.env.WINDIR;
  if (windir !== undefined) env.WINDIR = windir;
  const appData = process.env.APPDATA;
  if (appData !== undefined) env.APPDATA = appData;
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData !== undefined) env.LOCALAPPDATA = localAppData;
  env.HOME = hostDir;
  env.USERPROFILE = hostDir;
  env.TMPDIR = join(hostDir, 'tmp');
  env.OPENCLAW_STATE_DIR = stateDir;
  env.OPENCLAW_CONFIG_PATH = configPath;
  env.OPENCLAW_SKIP_CHANNELS = '1';
  env.OPENCLAW_DISABLE_BONJOUR = '1';
  env.OPENCLAW_EXEC_SHELL_SNAPSHOT = '0';
  env.OPENCLAW_NO_RESPAWN = '1';
  env.OPENCLAW_TRAJECTORY = '0';
  return env;
}

/** 造一条带 `AGENT_LOAD_FAILED` 语义的错（文案由调用方给） */
function hostError(message: string, cause?: unknown): Error {
  const error = new Error(message, cause === undefined ? undefined : { cause });
  (error as Error & { code?: string }).code = 'AGENT_LOAD_FAILED';
  return error;
}

/** 把 stderr 末尾几行留在错误里：握手失败时那几行是唯一有用的诊断 */
function tailOf(lines: string[], maxLines = 12): string {
  return lines.slice(-maxLines).join('\n').slice(-2_000);
}

async function startHost(env: OpenClawEnvironment, key: string, hostDir: string): Promise<OpenClawHost> {
  const hooks = getOpenClawRuntimeHooks();
  const binary: OpenClawBinary = hooks.resolveBinary?.() ?? resolveOpenClawBinary();
  const configDir = join(hostDir, 'config');
  const stateDir = join(hostDir, 'state');
  const homeDir = join(hostDir, 'home');
  const workspaceDir = join(hostDir, 'workspace');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(join(homeDir, 'tmp'), { recursive: true });

  const skillsDir = env.skills === undefined || env.skills.length === 0 ? null : join(hostDir, 'skills');
  if (env.skills !== undefined && env.skills.length > 0) {
    // 物化到 host 的 skills/：同环境共享；不同内容的环境键不同，不会互相覆盖
    materializeSkills({ configHome: hostDir, skills: env.skills });
  }
  const config = buildOpenClawGatewayConfig({ ...env, skillsDir }, hostDir);
  const configPath = join(configDir, 'config.json');
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });

  const port = await allocatePort();
  const token = randomUUID();
  const child: ChildProcess = spawn(
    binary.command,
    [
      ...(binary.args ?? []),
      'gateway', 'run',
      '--port', String(port),
      '--bind', 'loopback',
      '--auth', 'token',
      '--token', token,
      '--allow-unconfigured',
    ],
    {
      cwd: hostDir,
      env: buildOpenClawHostEnv(homeDir, configPath, stateDir) as unknown as SpawnEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    },
  );

  const stderrLines: string[] = [];
  child.stdout?.on('data', (chunk: Buffer | string) => {
    logger.debug('Gateway stdout', { sample: String(chunk).slice(0, 2_000) });
  });
  child.stderr?.on('data', (chunk: Buffer | string) => {
    const text = String(chunk);
    stderrLines.push(text);
    if (stderrLines.length > 80) stderrLines.shift();
    logger.debug('Gateway stderr', { sample: text.slice(0, 2_000) });
  });

  const exitInfo: { code: number | null; signal: string | null; seen: boolean } = { code: null, signal: null, seen: false };
  child.once('exit', (code, signal) => {
    exitInfo.code = code;
    exitInfo.signal = signal;
    exitInfo.seen = true;
    logger.warn('Gateway 进程退出', { key, code, signal });
  });

  const listeners = new Set<(event: OpenClawGatewayEvent) => void>();
  const client = (hooks.createClient ?? createOpenClawGatewayClient)({
    url: `ws://127.0.0.1:${port}`,
    token,
    onEvent: (event) => {
      for (const listener of listeners) {
        try {
          listener(event);
        } catch (error) {
          logger.warn('Gateway 事件监听器抛错（已吞掉）', { key, event: event.event, error });
        }
      }
    },
    requestTimeoutMs: OPENCLAW_REQUEST_TIMEOUT_MS,
  });

  const host: OpenClawHost = {
    key,
    env,
    hostDir,
    port,
    client,
    request: <T = unknown>(method: string, params?: unknown): Promise<T> => client.request<T>(method, params),
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };

  const closeAndKill = async (): Promise<void> => {
    client.close();
    const outcome = await terminateProcessTree(child as unknown as ProcessTreeChild, { graceMs: 5_000 });
    if (!outcome.exited) {
      logger.warn('Gateway 进程未在回收窗口内退出', { key, outcome });
    }
  };

  try {
    /**
     * 子进程起来到开始监听有一个窗口（实测冷启动 2–6 s）：第一发 WebSocket 连接会吃
     * `ECONNREFUSED`，而 Gateway 的 error 事件不带 message。这里按固定间隔重试**连接**，
     * 总预算仍是 `OPENCLAW_HOST_READY_TIMEOUT_MS`；不要在第一次失败时就杀进程。
     */
    const deadline = Date.now() + OPENCLAW_HOST_READY_TIMEOUT_MS;
    let hello: Awaited<ReturnType<typeof client.start>> | undefined;
    let lastError: unknown = null;
    while (true) {
      try {
        hello = await client.start();
        break;
      } catch (error) {
        lastError = error;
        if (Date.now() >= deadline) break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    if (hello === undefined) {
      throw lastError instanceof Error ? lastError : new Error(`Gateway 启动超时（${OPENCLAW_HOST_READY_TIMEOUT_MS} ms）`);
    }
    // `hello-ok.features.methods` 是**保守发现表**（官方逐字说明它不是全量方法清单），
    // 缺一条不代表调不到；这里只记 WARN，真正的判据是第一次调用失败。
    const missing = OPENCLAW_REQUIRED_METHODS.filter((method) => !hello.methods.includes(method));
    if (missing.length > 0) {
      logger.warn('Gateway 的能力发现表没有列出本适配器要用的方法（继续按调用失败判）', { key, missing });
    }
    if (exitInfo.seen) {
      throw hostError(`OpenClaw Gateway 启动后立即退出（code ${String(exitInfo.code)}）：\n${tailOf(stderrLines)}`);
    }
    /**
     * `hello-ok` 只说明 WebSocket 服务已绑定，**不说明 agent 数据库的启动检查与可写准入完成**。
     * 真机上紧接着 `sessions.create` 会回 `Agent main has not completed startup inspection and preparation`。
     * 用一条轻量 `sessions.list` 把「sessions 可用」等到位；到点仍不可用就按 host 启动失败收场。
     */
    const sessionDeadline = Date.now() + OPENCLAW_HOST_READY_TIMEOUT_MS;
    let sessionsReady = false;
    let lastReadinessError: unknown = null;
    while (Date.now() < sessionDeadline) {
      try {
        await host.request('sessions.list', { limit: 1 });
        sessionsReady = true;
        break;
      } catch (error) {
        lastReadinessError = error;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    if (!sessionsReady) {
      throw hostError(
        `OpenClaw Gateway 已绑定但会话存储未就绪（${OPENCLAW_HOST_READY_TIMEOUT_MS} ms）：`
        + `${lastReadinessError instanceof Error ? lastReadinessError.message : String(lastReadinessError)}`,
        lastReadinessError,
      );
    }
    attachHostChild(host, child);
    logger.info('OpenClaw Gateway 就绪', {
      key,
      port,
      version: hello.version,
      cliVersion: binary.version,
      source: binary.source,
      installRoot: binary.installRoot,
    });
    return host;
  } catch (error) {
    const detail = tailOf(stderrLines);
    logger.warn('Gateway 启动失败', { key, error, stderr: detail });
    await closeAndKill().catch((cleanupError) => logger.warn('Gateway 启动失败后的回收也失败', { key, cleanupError }));
    throw hostError(
      `OpenClaw Gateway 启动失败：${error instanceof Error ? error.message : String(error)}`
      + (detail === '' ? '' : `\nGateway 输出：\n${detail}`),
      error,
    );
  }
}

/** 取一个 host：同环境复用，否则起新的；上限按「先回收空闲、再硬起」处理 */
export async function acquireOpenClawHost(env: OpenClawEnvironment): Promise<OpenClawHost> {
  const key = openClawEnvironmentKey(env);
  const existing = records.get(key);
  if (existing !== undefined) {
    existing.activeRuns += 1;
    existing.lastUsedAt = Date.now();
    if (existing.idleTimer !== undefined) {
      clearTimeout(existing.idleTimer);
      existing.idleTimer = undefined;
    }
    return existing.host;
  }
  const limits = hostLimits();
  if (records.size >= limits.maxHosts) {
    const idle = [...records.entries()]
      .filter(([, record]) => record.activeRuns === 0)
      .sort((left, right) => left[1].lastUsedAt - right[1].lastUsedAt)[0];
    if (idle !== undefined) {
      logger.info('Gateway host 达到上限，回收最久未用的空闲 host', { key: idle[0] });
      await stopRecord(idle[0], idle[1]);
    } else {
      logger.warn('Gateway host 达到上限且全部在跑：按硬起处理（内存风险已登记）', { key, maxHosts: limits.maxHosts });
    }
  }
  const hostDir = join(getOpenClawHostRoot(), key);
  const hooks = getOpenClawRuntimeHooks();
  const host = await (hooks.startHost?.(env, key, hostDir) ?? startHost(env, key, hostDir));
  const record: HostRecord = { host, activeRuns: 1, lastUsedAt: Date.now(), idleTimer: undefined };
  records.set(key, record);
  return host;
}

/** 归还一个 host：引用计数减一；归零后开空闲回收计时器 */
export function releaseOpenClawHost(host: OpenClawHost): void {
  const record = records.get(host.key);
  if (record === undefined || record.host !== host) return;
  record.activeRuns = Math.max(0, record.activeRuns - 1);
  record.lastUsedAt = Date.now();
  if (record.activeRuns > 0) return;
  const { idleMs } = hostLimits();
  if (record.idleTimer !== undefined) clearTimeout(record.idleTimer);
  record.idleTimer = setTimeout(() => {
    void stopRecord(host.key, record);
  }, idleMs);
  record.idleTimer.unref?.();
}

async function stopRecord(key: string, record: HostRecord): Promise<void> {
  if (record.idleTimer !== undefined) {
    clearTimeout(record.idleTimer);
    record.idleTimer = undefined;
  }
  records.delete(key);
  record.host.client.close();
  // client.close 是同步的；host 没有额外的关闭钩子，进程树回收在这里做
  const host = record.host as OpenClawHost & { __child?: ChildProcess };
  if (host.__child !== undefined) {
    await terminateProcessTree(host.__child as unknown as ProcessTreeChild, { graceMs: 5_000 });
  }
}

/** 宿主停机：回收全部 host（在途 run 的 session 由调用方先 abort） */
export async function disposeOpenClawHosts(): Promise<void> {
  const entries = [...records.entries()];
  records.clear();
  for (const [, record] of entries) {
    if (record.idleTimer !== undefined) {
      clearTimeout(record.idleTimer);
      record.idleTimer = undefined;
    }
  }
  await Promise.all(entries.map(async ([key, record]) => {
    const host = record.host as OpenClawHost & { __child?: ChildProcess };
    record.host.client.close();
    if (host.__child !== undefined) {
      const outcome = await terminateProcessTree(host.__child as unknown as ProcessTreeChild, { graceMs: 5_000 });
      if (!outcome.exited) logger.warn('宿主停机时 Gateway 未在窗口内退出', { key, outcome });
    }
  }));
}

/** 测试用：清空池并关掉所有 host（不删 state 目录） */
export async function resetOpenClawHostsForTesting(): Promise<void> {
  await disposeOpenClawHosts();
  hostRootOverride = null;
}

/** 暴露给测试的 host 数量（不返回记录本身，避免测试改内部状态） */
export function openClawHostCount(): number {
  return records.size;
}

/** 保留一个内部句柄：`startHost` 返回的 host 没有 `__child`，这里补上供回收使用 */
export function attachHostChild(host: OpenClawHost, child: ChildProcess): void {
  (host as OpenClawHost & { __child?: ChildProcess }).__child = child;
}
