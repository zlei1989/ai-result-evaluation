/**
 * Gateway host 的**配置生成**与**环境键**。
 *
 * 一份 host 配置 = 一个「环境」：路由（协议/地址/密钥/模型元数据）+ 权限档的工具策略 +
 * 本次要注入的 MCP / skills + 自定义头。同环境的 run 共用一个 host；不同环境各起一个。
 * 环境键里**不出现明文密钥**（只放哈希），但配置文件里必须是明文（Gateway 不会替我们解密）——
 * 所以配置文件 0600、目录在 host state 下，和另外四家把凭据写进各自 configHome 是同一处置。
 *
 * 两条与厂商配置面的对齐：
 *   · `api` 由本仓协议决定：`openai → openai-responses`、`anthropic → anthropic-messages`；
 *     baseUrl 按 wire 归一（openai 补 `/v1`、anthropic 剥 `/v1`），与 pi / dsh 同一把尺；
 *   · `tools.toolSearch: false`：默认 Tool Search 会把 `ask_user` 等放到 deferred 表里，
 *     控制臂与工具表判据都要求**直接工具**；关掉之后 58 件工具直接可见，再由 `tools.deny` 收窄。
 */
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { McpServers } from '@aieval/contracts';
import { ensureV1Suffix, stripV1Suffix } from '../../route';
import type { AgentPermission, AgentRunInput, ProtocolType, SkillRef } from '../../types';
import { openClawPermissionOptions } from './permission';

/** 形成一份 host 配置的全部输入（不含 token / port / 路径这些运行期参数） */
export interface OpenClawEnvironment {
  route: AgentRunInput['route'];
  permission: AgentPermission;
  requestHeaders?: Record<string, string>;
  mcpServers?: McpServers;
  skills?: SkillRef[];
  /** host 自己的 skills 落点（物化目录）；无 skills 时为 null */
  skillsDir: string | null;
  /**
   * 候选级 Web Search 开关（`AgentRunInput.webSearch`）。host 级别的 `tools.deny` 会因此不同
   * ⇒ 它必须进**环境键**：不同开关的 run 不能复用同一个 host（否则一行的放行会漏给另一行）。
   * `undefined` / `false` 都保持既有 deny（含 `web_search`）。
   */
  webSearch?: boolean;
}

/** 本仓统一的 provider id：只在本适配器生成的配置里出现，不会与厂商内建 id 冲突 */
export const OPENCLAW_PROVIDER_ID = 'aieval';

/** OpenClaw 的 `api` 取值（本仓只映射两条 wire） */
export function openClawApi(protocolType: ProtocolType): 'openai-responses' | 'anthropic-messages' {
  return protocolType === 'anthropic' ? 'anthropic-messages' : 'openai-responses';
}

/** baseUrl 归一：规则与 pi / dsh 逐字相同（openai 补 `/v1`，anthropic 剥 `/v1`） */
export function openClawBaseUrl(route: AgentRunInput['route']): string {
  return route.protocolType === 'openai' ? ensureV1Suffix(route.baseUrl) : stripV1Suffix(route.baseUrl);
}

/** 模型条目：未知模型 id 被 Gateway 接受（实测），故这里只给一份元数据骨架 */
export function openClawModelEntry(env: OpenClawEnvironment): Record<string, unknown> {
  return {
    id: env.route.modelId,
    name: env.route.modelId,
    reasoning: true,
    input: ['text'],
    contextWindow: env.route.contextWindow ?? 1_000_000,
    maxTokens: env.route.maxOutputTokens ?? 8_192,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: {
      supportsReasoningEffort: true,
      supportedReasoningEfforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    },
  };
}

/** 契约的 MCP 形状 → OpenClaw 的 `mcp.servers` 形状 */
export function toOpenClawMcpServers(servers: McpServers | undefined): Record<string, unknown> | undefined {
  if (servers === undefined || Object.keys(servers).length === 0) return undefined;
  const out: Record<string, unknown> = {};
  for (const [name, server] of Object.entries(servers)) {
    if (server.enabled === false) continue;
    if (server.transport === 'stdio') {
      out[name] = {
        command: server.command,
        ...(server.args === undefined ? {} : { args: [...server.args] }),
        ...(server.env === undefined ? {} : { env: { ...server.env } }),
        // 冷启动 `npx -y @playwright/mcp@latest` 会超过厂商默认 30s；真机上直接表现为
        // 「MCP 没起来」并把整行判失败。给 stdio 一条更宽的连接预算（与 host 冷启动同量级）。
        connectionTimeoutMs: 120_000,
        requestTimeoutMs: 120_000,
      };
      continue;
    }
    out[name] = {
      url: server.url,
      transport: 'streamable-http',
      ...(server.headers === undefined ? {} : { headers: { ...server.headers } }),
      connectionTimeoutMs: 60_000,
      requestTimeoutMs: 60_000,
    };
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

/** skills 源的内容指纹：目录名 + 每个文件的 mtime/size；内容改了键就变，host 不会拿到旧副本 */
function skillsFingerprint(skills: readonly SkillRef[] | undefined): string {
  if (skills === undefined || skills.length === 0) return '';
  const parts: string[] = [];
  for (const skill of [...skills].sort((left, right) => left.name.localeCompare(right.name))) {
    parts.push(skill.name, skill.sourceDir);
    try {
      const info = statSync(join(skill.sourceDir, 'SKILL.md'));
      parts.push(String(info.mtimeMs), String(info.size));
    } catch {
      parts.push('missing');
    }
  }
  return parts.join('\u0000');
}

/** 环境键：所有「会改变 Gateway 行为」的输入；密钥只以哈希出现 */
export function openClawEnvironmentKey(env: OpenClawEnvironment): string {
  const permission = openClawPermissionOptions(env.permission, env.webSearch);
  const payload = {
    protocolType: env.route.protocolType,
    baseUrl: openClawBaseUrl(env.route),
    apiKeyHash: createHash('sha256').update(env.route.apiKey).digest('hex'),
    requestHeaders: env.requestHeaders ?? null,
    contextWindow: env.route.contextWindow ?? null,
    maxOutputTokens: env.route.maxOutputTokens ?? null,
    permission: env.permission,
    // 显式写这一格：`toolDeny` 已经随开关不同，但环境键的语义要一眼读得出来「开关也是身份的一部分」
    webSearch: env.webSearch ?? false,
    toolDeny: permission.toolDeny,
    mcpServers: env.mcpServers ?? null,
    skills: skillsFingerprint(env.skills),
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 32);
}

/**
 * 生成一份完整的 Gateway 配置（可直接 JSON.stringify 落盘）。
 * `hostDir` 提供 workspace / skills 落点；`cwd` 由每个 session 单独给，不写进默认 workspace。
 */
export function buildOpenClawGatewayConfig(env: OpenClawEnvironment, hostDir: string): Record<string, unknown> {
  const permission = openClawPermissionOptions(env.permission, env.webSearch);
  const mcpServers = toOpenClawMcpServers(env.mcpServers);
  const skillNames = (env.skills ?? []).map((skill) => skill.name);
  return {
    gateway: {
      mode: 'local',
      bind: 'loopback',
      auth: { mode: 'token' },
    },
    agents: {
      defaults: {
        model: { primary: `${OPENCLAW_PROVIDER_ID}/${env.route.modelId}` },
        workspace: join(hostDir, 'workspace'),
        skipBootstrap: true,
        // 技能清单由我们给：不列出来时厂商会把自己的 bundled / 个人档技能塞进提示词
        skills: skillNames,
      },
    },
    models: {
      mode: 'merge',
      providers: {
        [OPENCLAW_PROVIDER_ID]: {
          baseUrl: openClawBaseUrl(env.route),
          apiKey: env.route.apiKey,
          api: openClawApi(env.route.protocolType),
          // 自定义 OpenAI 兼容路由可能被判成 Codex 兼容而自动选 `codex` runtime；我们通过
          // `sessions.create` 显式要 `openclaw`，必须把这条路由钉在 openclaw 上，否则会话创建会回
          // `Runtime "openclaw" is not available for aieval/<model>`（真机上会间歇命中）。
          agentRuntime: { id: 'openclaw' },
          ...(env.requestHeaders === undefined ? {} : { headers: { ...env.requestHeaders } }),
          models: [openClawModelEntry(env)],
        },
      },
    },
    ...(mcpServers === undefined ? {} : { mcp: { servers: mcpServers } }),
    skills: {
      allowBundled: [],
      load: {
        watch: false,
        ...(env.skillsDir === null ? {} : { extraDirs: [env.skillsDir] }),
      },
    },
    tools: {
      profile: 'coding',
      toolSearch: false,
      codeMode: { enabled: false },
      deny: [...permission.toolDeny],
      fs: { workspaceOnly: env.permission === 'full' },
      // `mode` 与 `security` / `ask` 是互斥的两种写法（Gateway 配置校验会拒同给）：
      // full 用 mode 的完整档；只读用 security=deny + ask=off。
      exec: env.permission === 'full'
        ? { mode: 'full' }
        : { security: 'deny', ask: 'off' },
    },
  };
}
