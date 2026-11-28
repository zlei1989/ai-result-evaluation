/**
 * 自定义请求头那张表的**工具函数**：形状检查、出口掩码、补丁消解、读盘归一化、出站过滤。
 *
 * 形状本体（`CustomHeadersSchema`、`CustomHeaderEntrySchema`、两份报错文案）与默认值住在
 * `settings.ts`；本文件向下取那几条。两个文件互相 import 成环，而它在求值期成立：本文件在求值期
 * 只声明函数（提升），不读对方的任何值，于是「谁先加载」都成立（口径的另一半在 `settings.ts`
 * 那条 schema 的注释里）。
 *
 * 敏感值的判定与掩码与 MCP 的 `headers` 共用同一把尺（`isSensitiveKey` / `maskApiKey`），
 * 本文件不另写第二份正则——漂移的表现是「MCP 的密钥保住了、请求头的密钥被掩码覆盖」。
 *
 * 四个工具的分界（改错哪一个都不报错，只表现为「网关那边的行为变了」）：
 *   · `maskCustomHeaders`（出口）与 `preserveUnchangedCustomHeaders`（入口）成对，且**只动值**：
 *     把 `enabled` 一起按掩码语义重写，就是把用户的开关状态改掉；
 *   · `normalizeCustomHeaders` 只服务读盘：把 `名字 → 字符串` 的历史形态升级成条目、缺 `enabled`
 *     按启用；它不在 API 门口跑——门口只收当前形态，放宽入口会掩盖客户端的旧形状；
 *   · `enabledCustomHeaders` 是**唯一**把设置那张表变成智能体入参（`名字 → 值`）的转换点：
 *     禁用条目在这里被滤掉，适配器永远看不见「有这一条但不发」。
 */
import { maskApiKey } from './provider';
import { CustomHeadersSchema, isSensitiveKey, type CustomHeaderEntry, type CustomHeaders } from './settings';

/**
 * 这张表合不合法：合法回 `null`，否则回第一处问题的一句话（界面行内校验用）。
 * 判据与 `CustomHeadersSchema` 同源——这里只是把「一次报第一处」抽出来，不另写一套规则。
 */
export function customHeaderIssue(headers: CustomHeaders): string | null {
  const parsed = CustomHeadersSchema.safeParse(headers);
  if (parsed.success) return null;
  return parsed.error.issues[0]?.message ?? '自定义请求头不合法';
}

/**
 * 读盘归一化：把落盘里 `名字 → 字符串` 的历史形态升级成 `名字 → { value, enabled: true }`，
 * 当前形态原样保留（含 `enabled: false`）；缺 `enabled` 按启用，值不是字符串的条目丢掉。
 *
 * 为什么必须归一化而不是让消费方自己兼容两种形状：`loadConfig` 刻意不做 schema 校验，
 * 旧文件会一路流到设置页与适配器；两处各兼容一遍，迟早漂成「界面显示启用、发出去时按停用」。
 * 丢掉非字符串值只影响手改坏的文件——它本来也发不出去（适配器侧还会再摘一次并 WARN）。
 */
export function normalizeCustomHeaders(raw: unknown): CustomHeaders {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const normalized: CustomHeaders = {};
  for (const [name, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof entry === 'string') {
      normalized[name] = { value: entry, enabled: true };
      continue;
    }
    if (typeof entry !== 'object' || entry === null) continue;
    const candidate = entry as { value?: unknown; enabled?: unknown };
    if (typeof candidate.value !== 'string') continue;
    normalized[name] = { value: candidate.value, enabled: candidate.enabled !== false };
  }
  return normalized;
}

/**
 * 出站那份：只取启用的条目，返回**新对象**。空表回 `{}`（调用方按「空集不给键」处置）。
 *
 * 这里是「禁用 = 不发给网关」的唯一实现点：四个调用点（候选 / 追问 / 评分 / 用例同步）都从这里取，
 * 谁直接拿 `settings.customHeaders` 交给适配器，禁用的头就会跟出去。
 */
export function enabledCustomHeaders(headers: CustomHeaders): Record<string, string> {
  const sendable: Record<string, string> = {};
  for (const [name, entry] of Object.entries(headers)) {
    if (entry.enabled) sendable[name] = entry.value;
  }
  return sendable;
}

/** 掩码一张头表：敏感键的 `value` 走 `maskApiKey`，`enabled` 逐字保留；**新建**对象，不改入参 */
export function maskCustomHeaders(headers: CustomHeaders): CustomHeaders {
  const masked: CustomHeaders = {};
  for (const [key, entry] of Object.entries(headers)) {
    masked[key] = {
      value: isSensitiveKey(key) ? maskApiKey(entry.value) : entry.value,
      enabled: entry.enabled,
    };
  }
  return masked;
}

/**
 * 补丁里那张表的「未改动」消解：敏感键的值是空串、或与**落盘值**的掩码串逐字相同 ⇒ 换回落盘原值。
 *
 * 与 MCP 的 `preserveUnchangedSecrets` **同一条理由**，只是那张表住在第二个位置：
 * 设置页拿到的是掩码，原样回传就会把真值覆盖成掩码串——错误要到下一次运行才以 401 现身，
 * 而落盘文件里看上去一切正常。非敏感键**不做消解**：空串是用户真填的值（改成空 = 这条头发空值）。
 * 落盘里没有这个键时不给「原值」，补丁值照收——否则用户新填的密钥会被静默吃掉。
 *
 * `enabled` 一律照收（只消解值）：用户可能只动了开关而没碰值，把它一起当「未改动」保留旧值
 * 就等于「点了停用，保存后还是启用」。
 *
 * 同名按 HTTP 口径（大小写不敏感）在落盘里找原值：用户把 `X-Token` 改成 `x-token` 只是重敲了一遍，
 * 不该因此丢掉密钥。返回的是**整张新表**（与 `customHeaders` 的整份替换语义一致）。
 */
export function preserveUnchangedCustomHeaders(current: CustomHeaders, incoming: CustomHeaders): CustomHeaders {
  const resolved: CustomHeaders = {};
  for (const [key, entry] of Object.entries(incoming)) {
    const original = findStoredEntry(current, key);
    const unchanged =
      isSensitiveKey(key) && original !== undefined && (entry.value === '' || entry.value === maskApiKey(original.value));
    resolved[key] = {
      value: unchanged ? original.value : entry.value,
      enabled: entry.enabled,
    };
  }
  return resolved;
}

/** 落盘里同名的那个条目（HTTP 头名不区分大小写：`X-Token` 与 `x-token` 是同一个头） */
function findStoredEntry(current: CustomHeaders, key: string): CustomHeaderEntry | undefined {
  if (current[key] !== undefined) return current[key];
  const folded = key.toLowerCase();
  for (const [name, entry] of Object.entries(current)) {
    if (name.toLowerCase() === folded) return entry;
  }
  return undefined;
}
