// @vitest-environment node
/**
 * OpenClaw 宿主 CLI 的定位与版本口径。
 *
 * 重点钉两件事：受管安装的两种落点都能被发现（自解包 `openclaw.mjs` 与 npm prefix 的
 * `node_modules/openclaw/openclaw.mjs`），以及显式 `AIEVAL_OPENCLAW_BIN` 失效时继续找
 * 受管运行时——受管升级后旧包装脚本指向的目标会被删掉，这一格就是那次故障的回归守卫。
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  compareOpenClawVersions,
  discoverOpenClawRuntimes,
  isSupportedOpenClawNode,
  isSupportedOpenClawVersion,
  OPENCLAW_MIN_VERSION,
  parseOpenClawVersion,
  resolveOpenClawBinary,
} from './binary';

let root = '';
const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;
const originalBin = process.env.AIEVAL_OPENCLAW_BIN;
const originalPath = process.env.PATH;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'openclaw-binary-'));
});

/** 还原环境变量：原始值缺席时删键，不写字符串 `undefined` */
function restoreEnv(name: 'HOME' | 'USERPROFILE' | 'AIEVAL_OPENCLAW_BIN' | 'PATH', value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  restoreEnv('HOME', originalHome);
  restoreEnv('USERPROFILE', originalUserProfile);
  restoreEnv('AIEVAL_OPENCLAW_BIN', originalBin);
  restoreEnv('PATH', originalPath);
});

/** 造一格受管运行时；`bundle` 决定入口放在根上还是 npm prefix 下 */
function writeRuntime(version: string, layout: 'bundle' | 'npm'): { installRoot: string; entry: string } {
  const installRoot = join(root, '.openclaw', 'runtime', `openclaw-${version}`);
  const entry = layout === 'bundle'
    ? join(installRoot, 'openclaw.mjs')
    : join(installRoot, 'node_modules', 'openclaw', 'openclaw.mjs');
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, `console.log('OpenClaw ${version} (fake)');\n`);
  return { installRoot, entry };
}

describe('OpenClaw 版本口径', () => {
  it('解析 `OpenClaw 2026.9.4 (hash)` 与裸版本两种形态', () => {
    expect(parseOpenClawVersion('OpenClaw 2026.9.4 (3a9d69d)')).toBe('2026.9.4');
    expect(parseOpenClawVersion('2026.11.2')).toBe('2026.11.2');
    expect(parseOpenClawVersion('something else')).toBeNull();
  });

  it('版本闸是下限不是精确版本：2026.9.4 与更新的版本都收，低于下限的拒', () => {
    expect(isSupportedOpenClawVersion(OPENCLAW_MIN_VERSION)).toBe(true);
    expect(isSupportedOpenClawVersion('2026.11.2')).toBe(true);
    expect(isSupportedOpenClawVersion('2027.1.0')).toBe(true);
    expect(isSupportedOpenClawVersion('2026.7.1')).toBe(false);
    expect(compareOpenClawVersions('2026.9.4', '2026.11.2')).toBeLessThan(0);
    expect(compareOpenClawVersions('2026.10.0', '2026.9.9')).toBeGreaterThan(0);
  });

  it('宿主 Node 闸只认 24.16+ / 26.1+ 两条线', () => {
    expect(isSupportedOpenClawNode('24.16.0')).toBe(true);
    expect(isSupportedOpenClawNode('24.15.9')).toBe(false);
    expect(isSupportedOpenClawNode('25.9.0')).toBe(false);
    expect(isSupportedOpenClawNode('26.1.0')).toBe(true);
  });
});

describe('受管运行时发现', () => {
  it('同时认自解包与 npm prefix 两种落点，并按版本倒序', () => {
    const older = writeRuntime('2026.9.4', 'bundle');
    const newer = writeRuntime('2026.10.1', 'npm');
    const found = discoverOpenClawRuntimes(join(root, '.openclaw', 'runtime'));
    expect(found.map((candidate) => candidate.installRoot)).toEqual([newer.installRoot, older.installRoot]);
    expect(found[1]?.entry).toBe(older.entry);
  });

  it('跳过不是 openclaw 运行时的目录与没有入口的目录', () => {
    mkdirSync(join(root, '.openclaw', 'runtime', 'config-baseline'), { recursive: true });
    mkdirSync(join(root, '.openclaw', 'runtime', 'openclaw-2026.10.2'), { recursive: true });
    expect(discoverOpenClawRuntimes(join(root, '.openclaw', 'runtime'))).toEqual([]);
  });
});

describe('resolveOpenClawBinary 的回退', () => {
  it('AIEVAL_OPENCLAW_BIN 指向已失效的旧包装脚本时，继续找受管运行时', () => {
    const runtime = writeRuntime('2026.9.4', 'bundle');
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    // 断掉本机 PATH 上的 openclaw，判据只落在「受管运行时发现」这一格
    const emptyPath = join(root, 'empty-path');
    mkdirSync(emptyPath, { recursive: true });
    process.env.PATH = emptyPath;
    // 受管升级后旧的版本化包装脚本还在，但它指向的安装已经被删掉
    const staleWrapper = join(root, '.openclaw', 'bin', 'openclaw-2026.11.2');
    mkdirSync(dirname(staleWrapper), { recursive: true });
    writeFileSync(staleWrapper, '#!/bin/sh\nexit 1\n');
    chmodSync(staleWrapper, 0o755);
    process.env.AIEVAL_OPENCLAW_BIN = staleWrapper;

    const binary = resolveOpenClawBinary();
    expect(binary.source).toBe('runtime');
    expect(binary.command).toBe(process.execPath);
    expect(binary.args).toEqual([runtime.entry]);
    expect(binary.version).toBe('2026.9.4');
    expect(binary.installRoot).toBe(runtime.installRoot);
  });
});
