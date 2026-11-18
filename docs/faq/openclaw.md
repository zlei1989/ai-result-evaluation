# OpenClaw 适配 FAQ

OpenClaw（宿主 `openclaw@2026.11.2` Gateway，wire v4）在**真实运行环境**里踩过的坑。每条四格：现象做小标题、日期、根因、解决方案；有外部资料就补第五格。

规矩：现象用**日志/界面里的原文**做标题（改写过的描述搜不到）；只写已证实的根因；同一现象只留一条最新的，与事实冲突时改旧条目不新开。

---

## AGENT_LOAD_FAILED：找不到 openclaw 可执行文件（spawnSync openclaw ENOENT）

**日期**：2026-11-09

**根因**：OpenClaw 按「宿主外部 CLI」接入，不随仓内依赖安装；`AIEVAL_OPENCLAW_BIN` 未设时适配器从 `PATH` 找 `openclaw`，找不到就抛 `AgentLoadError`（`AGENT_LOAD_FAILED`）。文案里同时校验 Node：OpenClaw 要求 `>=24.16 <25` 或 `>=26.1`，宿主 Node 太老时走同码的 `node-version` 语义。

**解决方案**：安装 `openclaw@2026.11.2`（`curl -fsSL https://openclaw.ai/install.sh | bash`），或设 `AIEVAL_OPENCLAW_BIN` 指向该版本可执行文件；升级宿主 Node 到满足下限的版本。重装包不会让 Node 太老那一格变好。

## exec denied: host=gateway security=deny

**日期**：2026-11-09

**根因**：`permission: 'read-only'` 的 OpenClaw host 用 `permissionMode:"full"` + 工具 deny 列表表达只读，`exec` / `process` / 写工具 / 派发 / `ask_user` 都在 deny 里。模型调 `exec` 时厂商回这一句；这是**预期**的权限拒绝，不是环境故障。评分阶段需要读 cwd 之外的执行记录时用 `read`，不要用 shell。

**解决方案**：确认这一轮确实是只读档；需要跑测试/命令的评审应改走候选执行阶段，而不是把只读档改宽。若 `read` 也读不到外部证据，检查 host 是否用了只读专用环境（`tools.fs.workspaceOnly` 应为 `false`）并把证据路径放进 host 配置的读放行范围。

**相关资料**：[OpenClaw 工具策略](https://docs.openclaw.ai/gateway/config-tools/tool-policy)、[OpenClaw Gateway 协议](https://docs.openclaw.ai/gateway/protocol)

## missing scope: operator.admin

**日期**：2026-11-09

**根因**：自实现的最小 Gateway 客户端只发了 `connect` 的 `minProtocol` / `maxProtocol` / `client` / `auth`，没有带参考客户端的缺省 `role:"operator"` 与 `scopes:["operator.admin"]`。Gateway 接受握手，但 `sessions.create` 回 `missing scope: operator.admin`——错误发生在**第一条写方法**上，而不是 `connect`，所以看起来像权限配置问题。真机范围：本地 loopback + 共享 token 也会这样，不是 token 无效。

**解决方案**：`providers/openclaw/gateway-client.ts` 的 `connect` 参数固定带 `role: 'operator'` 与 `scopes: ['operator.admin']`（与参考客户端同一缺省）。判据是 `gateway-client.test.ts` 的握手/请求用例，以及真机 `sessions.create` 不再回 scope 错。

## OpenClaw config is invalid：models.providers.aieval: Unrecognized key: "name" / tools.exec.mode: mode cannot be combined with security or ask in the same exec object

**日期**：2026-11-09

**根因**：自生成的 host 配置里 `models.providers.aieval.name` 不是该配置面的合法键（provider 显示名不是可写字段）；`tools.exec` 的 `mode` 与 `security`/`ask` 是**互斥的两种写法**，同时给会被 Gateway 的 config 校验拒掉。两处都发生在 `openclaw gateway run` 启动阶段，表现为进程退出、WebSocket 连接被拒（客户端只看到空 message 的 close）。

**解决方案**：`providers/openclaw/gateway-config.ts` 去掉 provider `name`；full 档写 `exec: { mode: 'full' }`，只读档写 `exec: { security: 'deny', ask: 'off' }`。判据是 `providers/openclaw/permission.test.ts` 的配置落点用例；真机启动用 `openclaw config validate` 复核。

## Runtime "openclaw" is not available for aieval/m1. Refresh the model catalog and choose again.

**日期**：2026-11-09

**根因**：两处叠加。① `models.mode:"replace"` 会连**运行时目录**一起替换掉；② 自定义的 OpenAI 兼容路由（`api:"openai-responses"`）可能被自动判成 Codex 兼容，模型目录给它的 runtime 是 `codex`；适配器若在 `sessions.create` 里显式要 `agentRuntime:"openclaw"`，Gateway 会回该模型的 openclaw runtime 不可用。错误发生在 `sessions.create`，不在模型请求。

**解决方案**：`providers/openclaw/gateway-config.ts` 固定 `models.mode:"merge"`，并在 provider 条目上显式写 `agentRuntime: { id: 'openclaw' }`，把这条路由钉在本适配器要用的 runtime 上；`sessions.create` **不再**传 `agentRuntime` 字段，避免与模型目录的 runtime 选择重复冲突。判据是 `permission.test.ts` 的配置落点用例与 `live-real.test.ts` 的真路径用例。

## Agent main has not completed startup inspection and preparation. Inspection and writable admission continue after the Gateway listener binds.

**日期**：2026-11-09

**根因**：`hello-ok` 只代表 WebSocket listener 已绑定；agent 数据库的启动检查与可写准入还在后台跑。这段时间里 `sessions.list` 可能已经能读，但 `sessions.create` 仍回这句；host 池把它当成 host 就绪并返回，第一发 `sessions.create` 就撞上。冷启动、多个 host 轮换时更容易出现。

**解决方案**：`providers/openclaw/index.ts` 的 `sessions.create` 对这句做有界重试（250 ms 间隔，30 s 预算）；`gateway-host.ts` 另用 `sessions.list` 等到会话存储可用。真路径判据是 `live-real.test.ts` 的子任务用例（新 host 上 `sessions_spawn` 必须先建出会话）。

## AGENT_LOAD_FAILED：OpenClaw 版本不受支持：本适配器验过的是 2026.11.2，本机是 2026.7.1

**日期**：2026-11-09

**根因**：本机 `openclaw` 来自「智启九章」的受管安装（`~/.openclaw/bin/openclaw` 固定指向 `~/.openclaw/runtime/openclaw-2026.7.1`），而适配器只接受验过的 `2026.11.2`。`AIEVAL_OPENCLAW_BIN` 未设时适配器按 `PATH` 先命中这个受管 wrapper，于是版本门直接拒绝；不是 Gateway 协议或凭据问题。

**解决方案**：并行安装 2026.11.2，不动受管的 2026.7.1：

```bash
npm install --prefix ~/.openclaw/runtime/openclaw-2026.11.2 \
  --omit=dev --ignore-scripts --no-audit --no-fund \
  --registry=https://registry.npmmirror.com openclaw@2026.11.2
npm rebuild --prefix ~/.openclaw/runtime/openclaw-2026.11.2
```

然后建一个用系统 Node 24.19 的 wrapper（不要用 `$HOME`——host 子进程的 `HOME` 是 host 目录）：

```bash
#!/bin/sh
exec /Users/zhanglei1120/.nvm/versions/node/v24.19.0/bin/node \
  /Users/zhanglei1120/.openclaw/runtime/openclaw-2026.11.2/node_modules/openclaw/openclaw.mjs "$@"
```

设 `AIEVAL_OPENCLAW_BIN=/Users/zhanglei1120/.openclaw/bin/openclaw-2026.11.2`；本仓 `apps/web-next/.env.local` 已指向它，重启 `pnpm dev` 生效。**不要**覆盖 `~/.openclaw/bin/openclaw`：那是智启九章管理的入口，换掉会影响它的 2026.7.1 运行时。判据：`openclaw-2026.11.2 --version` 输出 `OpenClaw 2026.11.2`，且 `live-real.test.ts` 文本用例通过。

## AGENT_MCP_UNAVAILABLE：MCP「context7」未能启动：工具表里没有它的工具（这一家起不来时不投结构化错误）

**日期**：2026-11-09

**根因**：OpenClaw 适配器原来把 `chat.history` 里**出现过的工具调用名**当成厂商工具表。模型这一轮没调用 context7 / playwright，历史里就没有它们，编排层按 `vendor-tool-table` 通道把「表里没有」读成 `unavailable` ⇒ 整行 `AGENT_MCP_UNAVAILABLE`。第二个原因是 OpenClaw 的 MCP 工具 id 是 `context7__query-docs`（不带 `mcp__`），而候选级共享匹配器只认 `mcp__<server>__<tool>`。第三个原因：playwright 的 stdio 命令是 `npx -y @playwright/mcp@latest`，冷启动超过厂商默认 30 s，会先报超时。

**解决方案**：`providers/openclaw/index.ts` 收尾改读 `tools.effective`（这一 session 的有效工具表，含 MCP 工具），不再用调用历史；映射时给 MCP 工具补 `mcp__<mcpServer>__<mcpToolName>`；`gateway-config.ts` 给 stdio MCP 120 s 连接/请求预算。判据：`live-real.test.ts` 的「⑫ MCP 工具没被调用也要进有效工具表」与「⑬ 实际 context7 / playwright 配置」两条真路径用例。

## 工具调用 × 1 skills_read 结果未采集

**日期**：2026-11-09

**根因**：`agent.item` 的 `phase:"start"` / `phase:"end"` 只带工具名、标题与状态，**没有参数和结果**；适配器原来照样把它投成一条 input=null 的工具调用消息（wire）。真正的参数与结果在 `chat.history` 的 assistant / toolResult 条目里，两者的 `roundTrip` 不同（wire 落在下一轮、history 落在本轮），消息合并键不同 ⇒ 界面上同一次调用出现两条，其中 wire 那条没有可配对的结果，显示成「结果未采集」。`skills_read` 是这条路径上最常见的工具，因为它在第一轮模型请求里就被调用。

**解决方案**：`providers/openclaw/events.ts` 对 input 为 null 的 wire 工具调用**不产消息**，工具调用/结果完全以 `chat.history` 为准；带参数的 `agent.tool` 仍可流式投。判据是 `conformance.test.ts` 的「工具调用 / 结果消息对齐」：同一次 exec 只允许一条调用、参数非 null、结果按 callId 配对；变异掉这条过滤会从 1 条变 3 条并当场红。


## 子会话抽屉没有实时消息（只有派发卡片，收尾后才一次性出现）

**日期**：2026-11-09

**根因**：OpenClaw 的子任务就是子会话；适配器原来只在**主会话收尾**时调 `collectOpenClawChildren`，等子会话静下来再读 `chat.history`。子会话运行期间没有消息投递，界面上的子任务节点也只在收尾的 `finalize.subagents` 里才出现，所以看不到实时流。

**解决方案**：`providers/openclaw/subagents.ts` 的 `startOpenClawChildPolling` 改成**订阅优先**：每 1 s 用 `sessions.list` 发现子会话（不读 history），发现后 `sessions.messages.subscribe`，`assistant` / `thinking` / `lifecycle` 实时投影；子会话 `lifecycle:end` 时读**一次** `chat.history` 补齐工具参数/结果/用量并投 completed 行；父会话收尾的 `collectOpenClawChildren` 做最终对账，并对与实时投递逐格相同的 record 去重。`TurnContext` 新增 `emitSubagent` 作为流外投递口。判据是 `live-real.test.ts` 的「⑮ 子会话消息在主会话收尾前出现」与 conformance 的「子任务同一身份只出一条」。实时粒度是**消息级**，不是 token 级；`parentCallId` 仍为 `null`。

**为什么仍要读 history**：真机订阅子会话只收到 `lifecycle` / `assistant` / `usage(outputTokens)` / `lifecycle end` 七条事件；`agent.item` 的工具事件只有名字与状态（`hasArgs:false`、`hasResult:false`），子会话里连工具事件都不出现，`usage` 也没有 input / cached。工具参数、结果与逐条用量只存在于 `chat.history`，所以订阅负责实时文本，收尾 history 仍是完整账本，**不能完全去掉补录**。
