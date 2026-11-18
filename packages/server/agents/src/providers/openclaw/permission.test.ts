// @vitest-environment node
/**
 * OpenClaw 的权限档与配置落点：只读档靠 deny 列表、full 档靠 mode，两份配置都必须能过
 * Gateway 的 config 校验（`mode` 与 `security`/`ask` 互斥）。
 */
import { describe, expect, it } from 'vitest';
import { buildOpenClawGatewayConfig, openClawApi, openClawBaseUrl, type OpenClawEnvironment } from './gateway-config';
import { OPENCLAW_PERMISSION_OPTIONS } from './permission';

const route = {
  protocolType: 'openai' as const,
  baseUrl: 'https://gw.example.com/v1',
  apiKey: 'k',
  modelId: 'test-model',
};

function envOf(permission: 'full' | 'read-only'): OpenClawEnvironment {
  return { route, permission, skillsDir: null };
}

describe('openclaw 权限档', () => {
  it('full 保留写/执行/提问；read-only 把写/执行/派发/提问全部拿掉', () => {
    const full = OPENCLAW_PERMISSION_OPTIONS.full;
    const readOnly = OPENCLAW_PERMISSION_OPTIONS['read-only'];
    for (const tool of ['exec', 'write', 'edit', 'apply_patch', 'ask_user', 'sessions_spawn']) {
      expect(full.expectedTools).toContain(tool);
      expect(readOnly.expectedTools).not.toContain(tool);
      expect(readOnly.toolDeny).toContain(tool);
    }
    expect(readOnly.expectedTools).toEqual(expect.arrayContaining(['read', 'ls', 'skills_read']));
    expect(full.expectedTools).toEqual(expect.arrayContaining(['read', 'ls', 'exec']));
  });

  it('配置落点：full 用 exec.mode、read-only 用 security+ask（两者不可同给）', () => {
    const full = buildOpenClawGatewayConfig(envOf('full'), '/tmp/host') as {
      tools: { exec: Record<string, unknown>; fs: { workspaceOnly: boolean }; toolSearch: boolean; deny: string[] };
    };
    expect(full.tools.toolSearch).toBe(false);
    // 自定义 OpenAI 兼容路由必须显式钉在 openclaw runtime：不然 Gateway 可能自动选 codex
    const provider = (buildOpenClawGatewayConfig(envOf('full'), '/tmp/host') as {
      models: { providers: { aieval: { agentRuntime?: { id?: string } } } };
    }).models.providers.aieval;
    expect(provider.agentRuntime).toEqual({ id: 'openclaw' });
    expect(full.tools.exec).toEqual({ mode: 'full' });
    expect(full.tools.fs.workspaceOnly).toBe(true);
    expect(full.tools.deny).not.toContain('exec');

    const readOnly = buildOpenClawGatewayConfig(envOf('read-only'), '/tmp/host') as {
      tools: { exec: Record<string, unknown>; fs: { workspaceOnly: boolean }; deny: string[] };
    };
    expect(readOnly.tools.exec).toEqual({ security: 'deny', ask: 'off' });
    expect(readOnly.tools.fs.workspaceOnly).toBe(false);
    expect(readOnly.tools.deny).toEqual(expect.arrayContaining(['exec', 'write', 'apply_patch', 'ask_user']));
  });

  it('协议与 baseUrl 按 wire 归一', () => {
    expect(openClawApi('openai')).toBe('openai-responses');
    expect(openClawApi('anthropic')).toBe('anthropic-messages');
    expect(openClawBaseUrl(route)).toBe('https://gw.example.com/v1');
    expect(openClawBaseUrl({ ...route, protocolType: 'anthropic', baseUrl: 'https://gw.example.com/anthropic/v1' }))
      .toBe('https://gw.example.com/anthropic');
  });
});
