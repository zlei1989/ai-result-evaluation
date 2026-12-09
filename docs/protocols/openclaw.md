# OpenClaw 接入

## 定位

OpenClaw（宿主 CLI，`>=2026.9.4`，wire v4）是**网关型**智能体：一行一次 `openclaw gateway` 进程，通过 WebSocket RPC（wire v4）创建会话、投提示词、收事件。它没有可用作编码候选的批式入口——`openclaw agent exec` 虽然能跑一次，但不投流式事件、不收会话 id、没有 `ask_user` / 人工注入 / 续接，对齐不了 `AgentRunInput` 的交互面；本仓因此走 Gateway RPC。

`openclaw` 本体**不进仓内依赖**：解包约 300 MB、5300+ 文件，`engines` 是 `>=24.16.0 <25 || >=26.1.0`。适配器按「宿主外部 CLI」解析，顺序是 `AIEVAL_OPENCLAW_BIN` → `~/.openclaw/runtime/openclaw-*` 自动发现 → `PATH`；版本闸是**下限** `2026.9.4`（不是精确版本），并校验宿主 Node；缺失或低于下限给 `AGENT_LOAD_FAILED`。自动发现同时认两种受管布局：`<root>/openclaw.mjs`（自解包）与 `<root>/node_modules/openclaw/openclaw.mjs`（npm prefix）；命中后用 `process.execPath + 入口绝对路径` 起进程，不依赖包装脚本，也不受 host 子进程清洗 `HOME` 的影响。显式 `AIEVAL_OPENCLAW_BIN` 失效时记 WARN 后继续找，不把整家锁死。Gateway 的 WebSocket 客户端在包内用 Node 24 内置 `WebSocket` 自实现，**零新增 npm 依赖**。

## 版本与工具面

- **版本口径是下限**：`>=2026.9.4`。Gateway 的 wire 固定为 v4，握手时显式校验；更新的包版本按同一 wire 接入，不在加载期钉死。跨版本真正的差异在**工具表**，不在协议面。
- **工具表随版本变**：`skills_read` 从较新的版本才有；`2026.9.4` 的工具表里没有它。`permission.ts` 的 `expectedTools` 是参考集合，不是「厂商一定会给」的承诺；只读 / full 的实际收窄靠 `tools.deny`，新增工具由下方「只读 deny 列表」那条边界兜底。
- **未知工具调用的处置随版本变**：模型调用一个不在本 session 工具表里的工具时，较新版本会回一条拒绝结果，`2026.9.4` 直接丢弃这次调用、不产生下一轮。判据只能落在「工具表里没有它 + 工作区没有副作用」，不能把某代厂商的拒绝文案写成契约。
- **`idle` 档的 followup 可能在本轮收尾后才起下一轮**：`chat.send({queueMode:"followup"})` 在厂商侧排队，补充句的模型请求可以落在适配器这次 `run()` 返回之后；它不进本轮的 `messages` / `tokens`，但已经交付给厂商并在账本里记一条 `inject-message`。真路径用例读 `gateway.seen` 而不是 `run()` 的返回快照，就是为了不赌这个时序。

## 形态与交互

- **host 池，不是每 run 一个进程**：一个默认 Gateway RSS 实测约 1.6 GB、冷启动 4–6 s；每 run 起一个会 OOM。池按**环境键**（协议 / baseUrl / apiKey 哈希 / 自定义头 / 权限档 / MCP 定义 / skills 指纹 / 上下文窗口）复用，同环境的 run 只多一条 session；不同环境各占一个 host。默认最多 2 个 host，空闲 10 分钟回收。**`configHome` 因此不是每 run 独立目录**——这是本仓既有契约的明确偏离：同环境并发 run 共享 host 的 `state/` / `home/`，session 仍按 run 唯一 key 隔离。
- **一次 run**：`sessions.create`（key / model / cwd / permissionMode / thinkingLevel）→ `sessions.messages.subscribe` → `chat.send` → 消费 `chat` 与 `agent` 事件 → 收尾 `chat.history` / `sessions.list` / `skills.status`。中途取消走 `sessions.abort`（真机实测：`chat` 落 `aborted`、`agent` lifecycle 落 `cancelled`）。
- **事件与消息**：内容只从 `agent` 面取（`assistant` / `thinking` / `tool` / `item`），`chat.delta` 不重复喂合并器；收尾以 `chat.history` 为准（完整工具入参 / 结果 / 用量 / custom nested 都在那里）。`agent.item` 的 start/end 只有名字、标题与状态、没有参数，**不产消息**——产了会多出一条 input=null 的调用，和 history 里同 callId 的完整调用各成一条，界面显示「工具调用 × 1 … 结果未采集」。两条入口共用 `providers/openclaw/message.ts` 的归一。
- **用量**：逐 assistant 消息读 `usage`：`input` 是非缓存输入、`cacheRead` 是缓存读、`output` 是输出；合计含子会话。缺任一必需格 ⇒ 整格 `null` + 点名 WARN，绝不填 0。
- **子任务**：`sessions_spawn` 就是子会话。主会话运行期间每 1 s 用 `sessions.list` 发现子会话，发现后对子会话 `sessions.messages.subscribe`，把 `assistant` / `thinking` / `lifecycle` 事件实时投影（消息级，不是 token 级）；子会话 `lifecycle:end` 时读**一次** `chat.history` 补齐工具参数/结果/用量，收尾再按 `parentSessionKey` 有界等子会话静下来，并对与实时投递逐格相同的 record 去重。`parentCallId` 今天给不出，如实 `null`。
- **提问**：`ask_user` 落成 `question.list` 的 pending 记录；适配器把题面物化进账本（`family:'ask-user'` 的 tool-call，id = question id），把端口答复按 `questionId` 装进 `question.resolve`。没有回调时立即 cancel，不让模型挂在无人答的提问上。
- **人工消息**：只接 `'idle'` 档（`chat.send` 的 `queueMode:"followup"`）；真路径探针（`live-real.test.ts`）量到补充句进了厂商侧的下一轮模型请求——那一轮可能在本轮 `run()` 返回之后才起，故不进本轮的消息与用量账。`'round'` 的 `steer` 实测会把在途 run 一起 abort，在真路径确认无破坏投递之前如实声明 `off-by-adapter`；撤回两档 `none`（没有按 id 撤回的公开 RPC）。
- **续接**：`sessionId` = Gateway session key；`sessions.describe` / `sessions.list` 校验存在，缺失时抛中文错，不静默开新会话。真路径探针（`live-real.test.ts`）量到第二轮请求体里带回了第一轮答复。
- **权限档**：`full` 走 `permissionMode:"full"`。`read-only` **不用**原生 `read-only`：它的读边界是 session root，读不到评分阶段的 `extraReadPaths`（cwd 之外的执行记录）；只读档因此用 `permissionMode:"full"` + 一份显式 deny 列表把写 / 执行 / 派发 / ask_user 全部拿掉，读边界放开。这与 pi 的「只读靠工具白名单」同形，代价是新版本新增工具需要重新裁决。
- **工具面**：OpenClaw 默认 58 件工具（browser / message / automations / secrets / memory / media 等），远多于另外四家。适配器用显式 deny 收窄到编码相关 + `ask_user` + skills 读；`toolSearch:false` 让工具直接可见；出站工具表按 deny 收窄后的集合核对，版本差异见《版本与工具面》。**候选级 Web Search**：`full` 档 + 开关打开时从 `tools.deny` 移除 `web_search`，关闭 / 未表态时保留 deny（只读档永远 deny）；它进 host 配置的**环境键**，不同开关各用一个 host。⚠️ managed `web_search` 真正执行还需要 host 配置 `tools.web.search.provider`（本仓不配），未配时工具在表里但搜索会失败。
- **MCP / skills**：MCP 进 host 配置的 `mcp.servers`，厂商侧证据是 `tools.effective` 返回的**这一 session 有效工具表**（不是 `chat.history` 里的调用名——模型没调用过的 MCP 工具也要算「装上了」；OpenClaw 的 id 是 `server__tool`，适配器补成 `mcp__<server>__<tool>` 后再进观测格）。stdio MCP 的 `connectionTimeoutMs` / `requestTimeoutMs` 放到 120 s：`npx -y @playwright/mcp@latest` 冷启动会超过厂商默认 30 s。skills 物化到 host 的 `skills/` 并进 `skills.load.extraDirs`，厂商侧证据是 `skills.status`。两者都进环境键：不同注入集各起一个 host。
- **结构化输出**：主会话没有原生 schema 通道（只有子智能体的 `swarmOutputSchema`）。首轮把 schema 约束追加进提示词，修正轮在同一 session 用 `chat.send` 追问；`applied.structuredOutput` 恒 `false`。
- **看门狗**：Gateway 全程有事件，沿用骨架两级静止上限；没有批式「无进度」的豁免问题。

## 状态机与时序

- **建 run**：`sessions.create` → 订阅 → `chat.send`；`chat.send` 的 `runId` 是本次运行的连接级身份。
- **收尾**：`chat` 的 `final` / `error` / `aborted` 或 `agent` lifecycle 的 `phase:"end"` 三处任一触发；收尾只跑一次，先读 `chat.history`，再读子会话与 `skills.status`。
- **取消**：`interrupt` 发 `sessions.abort`；骨架的 `signal` / 看门狗 / 用户终止都走这一条。
- **续接**：同一 session key 再 `chat.send`；`TurnStart.continue` 是结构化输出修正轮，仍是同一 session。

## 数据与契约

| 契约面 | 取值 / 落点 |
|---|---|
| `protocolTypes` | `['openai','anthropic']`；`api` 落 `openai-responses` / `anthropic-messages`，baseUrl 按 wire 归一 |
| `cancelMidTurn` / `usage` | `true` / `true` |
| 消息五格 | 思考 / 工具入参 / 工具结果 / 子任务 / 流式增量全 `yes`；思考来自 `agent.thinking` 与 history，子任务来自子会话 |
| 注入面 | MCP / skills 全 `yes`；判据通道分别是工具表与 `skills.status` |
| 交互面 | `askUser: 'yes'`，`askUserChannel: 'vendor-tool'`，`real-path` |
| 人工消息面 | `idle` `yes`（真路径，`followup` 后的模型请求含补充句）；`round` `off-by-adapter`；撤回 `none`；续接 `yes`（真路径，`live-real.test.ts` 的两轮请求体） |
| 耗时量级 | `minutes`（首次 run 含 Gateway 冷启动；同环境后续复用） |
| 推理证据 | `needsMessagesForReasoningEvidence: true`（思考正文在消息账本，不在运行级事件） |
| 结构化输出 | `applied.structuredOutput` 恒 `false`（填充层 + 同会话修正） |

## 真路径探针

`packages/server/agents/src/providers/openclaw/live-real.test.ts` 是默认跳过的真路径用例：真宿主 `openclaw gateway` + 真适配器 + 脚本式假 Responses 网关（只扮演模型）。`AIEVAL_OPENCLAW_BIN` 可省——省掉时走受管运行时发现；给了失效路径也会继续找。跑法：

```bash
AIEVAL_OPENCLAW_LIVE=1 AIEVAL_OPENCLAW_BIN=<openclaw> pnpm vitest run \
  packages/server/agents/src/providers/openclaw/live-real.test.ts
```

覆盖 15 条主通路：文本与用量、`exec` 真执行、`ask_user` 真问答、结构化输出填充层、取消、续接、skills 注入、只读档拒绝写、MCP stdio 真调用、`sessions_spawn` 子任务、`idle` 档人工消息、**未被调用的 MCP 也必须进有效工具表**、实际 context7 / playwright 配置（HTTP + `npx` 冷启动）、工具调用/结果按 callId 唯一且参数齐全、**子会话消息在主会话收尾前实时出现**。`skills_read` 那条在工具表没有该工具的版本（如 `2026.9.4`）上显式跳过并在摘要里给原因，不算通过。未覆盖：`round` 档（`steer` 会打断在途 run）、按 id 撤回（无公开 RPC）、`modelRetries` 的 per-run 翻译（host 级配置不按 run 改）、多 host 并发压力。子会话实时是消息级轮询，不含 token 级增量。

## 已知边界与取舍

- **`configHome` 偏离**：同环境 run 共享 host state/home；不同环境隔离。这是「host 池 vs 1.6 GB/进程」的取舍，不接受就只能退回 per-run host 或批式 `agent exec`。
- **实时与账本的分工**：子会话确实可以用 `sessions.messages.subscribe` 拿到 `assistant` / `thinking` / `lifecycle` 实时事件；但真机的 `agent.item` 只有名字、标题与状态（`hasArgs:false`、`hasResult:false`），子会话的订阅里连工具事件都不出现，`agent.usage` 也只有 `outputTokens`。因此**工具参数 / 结果 / 逐条 input-cached-output 只能来自 `chat.history`**；实时订阅负责「先看见」，子会话结束时的一次 history 读取负责「完整账本」，父会话收尾再做最终对账。
- **每 host 约 1.6 GB**：默认 `AIEVAL_OPENCLAW_MAX_HOSTS=2`；超过上限且无空闲 host 时硬起并落 WARN。
- **`round` 注入不成立**：`steer` 会 abort 在途 run；如实不接。
- **只读 deny 列表**：新版本新增工具若带写能力，需要重新裁决并补进 `toolDeny`；参考集合由 `permission.test.ts` 钉住。
- **工具面不是跨版本恒定的**：`2026.9.4` 没有 `skills_read`；适配器不依赖具体工具名，只依赖「工具表里有没有」。`expectedTools` 是参考集合，不是能力承诺。
- **`idle` 档的另一半在 run 之外**：followup 的下一轮可能在本轮收尾后开始，本轮结果只记交付事实，不记那一轮的消息与用量。
- **没有原生结构化输出通道**、**没有 `modelRetries` 的 per-run 翻译**、**没有按 id 撤回**、**没有 MCP connected 状态**。
- **宿主外部 CLI**：解析顺序是 `AIEVAL_OPENCLAW_BIN` → 受管运行时发现 → `PATH`；live smoke 与真机用例默认跳过，跳过的理由写在台账里。

## 排障

报错原文与处置见 [OpenClaw FAQ](/faq/openclaw)：`AGENT_LOAD_FAILED：找不到 openclaw 可执行文件`、`exec denied: host=gateway security=deny`。

## 相关链接

- [四家横向对比](/protocols/comparison)
- [OpenClaw FAQ](/faq/openclaw)
- [消息规范](/protocols/message-spec)
