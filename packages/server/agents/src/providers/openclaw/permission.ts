/**
 * OpenClaw 的权限档落点：**会话权限模式 + 工具 deny 列表**。
 *
 * 为什么不用原生 `permissionMode: "read-only"`：它的读边界是会话根（候选 cwd），而评分阶段要读
 * cwd 之外的 `events.jsonl` / `messages.jsonl`（`AgentRunInput.extraReadPaths`）——Gateway 的
 * `sessions.create` 没有「额外读放行」这一格。原生 read-only 实测还会保留 `exec` 工具（执行时才拒），
 * 读不到外部证据时评审者连 `read` 都会被边界挡住。于是只读档按 pi 的做法表达成**工具白名单**：
 * 用 full 模式放开读边界，用 deny 列表把写 / 执行 / 派发 / 外部副作用全部拿掉。
 *
 * 两条口径与 `permission.ts` 的总表同源：
 *   · `full`：保留编码面（read/ls/write/edit/apply_patch/exec/process）+ 派发 + ask_user + 目标；
 *     候选级 Web Search 打开时再从 deny 里移除 `web_search`（见 `openClawPermissionOptions`）；
 *   · `read-only`：只留读面 + 目标；写、执行、派发、ask_user、外部副作用全拒（`web_search` 永远拒）。
 *
 * **工具面必须逐件裁决**：OpenClaw 默认 58 件工具（含 browser / message / automations / secrets /
 * memory / media），远多于另外四家。`toolDeny` 是显式名单；`permission.test.ts` 钉住两档的参考集合，
 * 新增工具时先裁决、再改集合。参考集合不是「厂商一定会给」的承诺：同一档位在不同 OpenClaw 版本上
 * 的实际工具表可能少几件（例如 `skills_read`），真正收窄能力的是 `toolDeny`。
 */
import type { AgentPermission } from '../../types';

/** 与编码任务无关的 OpenClaw 内建工具：两档都拒 */
export const OPENCLAW_NON_CODING_TOOLS = [
  'automations',
  'browser',
  'canvas',
  'computer',
  'conversations_list',
  'conversations_send',
  'conversations_turn',
  'cron',
  'dashboard',
  'dir_fetch',
  'dir_list',
  'file_fetch',
  'file_write',
  'gateway',
  'github_identity_status',
  'heartbeat_respond',
  'image_generate',
  'intent',
  'memory_get',
  'memory_search',
  'message',
  'mobile_ui',
  'music_generate',
  'node_inference',
  'nodes',
  'openclaw',
  'plugins',
  'portal',
  'presence',
  'progress_card',
  'screen',
  'secrets',
  'sessions',
  'sessions_history',
  'sessions_list',
  'sessions_search',
  'sessions_send',
  'skill_library',
  'skill_workshop',
  'talk_voice',
  'terminal',
  'theme',
  'transcripts',
  'tts',
  'video_generate',
  'web_fetch',
  'web_search',
  'x_search',
] as const;

/** 只读档额外拒掉的写 / 执行 / 派发面（`group:fs` 的写三件 + runtime + 派发） */
export const OPENCLAW_MUTATION_TOOLS = [
  'apply_patch',
  'edit',
  'exec',
  'process',
  'sessions_spawn',
  'sessions_yield',
  'subagents',
  'write',
] as const;

/** 只读档连提问也拒：评审阶段没有人坐在 Gateway 前面答它，留下只会挂到预算耗尽 */
export const OPENCLAW_READ_ONLY_EXTRA_DENY = [
  'ask_user',
  'agents_list',
  'agents_wait',
] as const;

/** 两档都保留的读面与目标面 */
export const OPENCLAW_READ_TOOLS = [
  'get_goal',
  'create_goal',
  'update_goal',
  'read',
  'ls',
  'skills_read',
  'skills_search',
  'view_image',
] as const;

/** full 档保留的编码面（在只读面之上加写 / 执行 / 派发 / 提问） */
export const OPENCLAW_FULL_EXTRA_TOOLS = [
  'apply_patch',
  'edit',
  'exec',
  'process',
  'write',
  'ask_user',
  'sessions_spawn',
  'sessions_yield',
  'subagents',
  'agents_list',
  'agents_wait',
] as const;

/** 一档的落点：会话权限模式由 Gateway 收，工具 deny 由 host 配置收 */
export interface OpenClawPermissionOptions {
  /**
   * Gateway 的 `sessions.create.permissionMode`。两档都用 `full`：
   * 只读档靠 deny 列表拦写，**不用**原生 read-only 以免读边界挡住 `extraReadPaths`。
   */
  sessionPermissionMode: 'full';
  /** host 配置里的 `tools.deny`（显式名单，按档不同） */
  toolDeny: readonly string[];
  /** 本次允许出现的工具名（测试与排障用；不是发给厂商的字段） */
  expectedTools: readonly string[];
}

/** 权限档 → OpenClaw 落点（唯一真源；默认关闭 Web Search，即既有行为） */
export const OPENCLAW_PERMISSION_OPTIONS: Readonly<Record<AgentPermission, OpenClawPermissionOptions>> = {
  full: {
    sessionPermissionMode: 'full',
    toolDeny: OPENCLAW_NON_CODING_TOOLS,
    expectedTools: [...OPENCLAW_READ_TOOLS, ...OPENCLAW_FULL_EXTRA_TOOLS].sort(),
  },
  'read-only': {
    sessionPermissionMode: 'full',
    toolDeny: [...OPENCLAW_NON_CODING_TOOLS, ...OPENCLAW_MUTATION_TOOLS, ...OPENCLAW_READ_ONLY_EXTRA_DENY],
    expectedTools: [...OPENCLAW_READ_TOOLS].sort(),
  },
};

/** Web Search 工具名：deny 列表里的那一件，也是唯一会被候选开关移动的一件 */
const OPENCLAW_WEB_SEARCH_TOOL = 'web_search';

/**
 * 取一档；`webSearch === true` 时**只在 full 档**把 `web_search` 从 deny 列表里移出去，
 * 并把它加进 `expectedTools`（那份名单只给测试 / 排障看，不是发给厂商的字段）。
 *
 * 三条口径：
 *   · **只认显式 true**：`false` / `undefined` 都保持既有 deny（候选默认关闭、
 *     评分 / 用例同步不传这一格 ⇒ 行为逐字不变）；
 *   · **只读档永远 deny**：评分阶段没有人盯着搜索结果的真实性，工具面不接触外部状态；
 *   · **移除而非重排**：`toolDeny` 是显式名单，工具不在名单里就等于放行；重写一份完整名单
 *     会在厂商新增工具时悄悄多给能力。
 *
 * 注意：工具进表 ≠ 搜得到。OpenClaw 的 managed `web_search` 还需要 host 配置
 * `tools.web.search.provider`（本仓不配），未配时执行会失败——由列头提示「需要模型供应商支持」兜住。
 */
export function openClawPermissionOptions(
  permission: AgentPermission,
  webSearch?: boolean,
): OpenClawPermissionOptions {
  const base = OPENCLAW_PERMISSION_OPTIONS[permission];
  if (webSearch !== true || permission !== 'full') return base;
  return {
    ...base,
    toolDeny: base.toolDeny.filter((tool) => tool !== OPENCLAW_WEB_SEARCH_TOOL),
    expectedTools: [...base.expectedTools, OPENCLAW_WEB_SEARCH_TOOL].sort(),
  };
}
