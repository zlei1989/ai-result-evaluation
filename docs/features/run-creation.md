# 创建评测

## 定位

创建评测 = 给一道固定的题（用例）配一组候选（智能体 × 模型 × 思考强度 × 可选 Web Search）与执行模式。创建那一刻把用例的题面、仓库来源与评分表快照进本轮——换用例、改用例、删用例都不影响已建的轮。创建后即落库（`idle`）**不自动开跑**：「开始」是评测详情页的显式动作。入口在 `/runs` 页右上「创建评测」，右栏表单（`?panel=new`）。

## 页面形态与交互

### 表单字段

| 字段 | 控件与行为 |
|---|---|
| 用例 | `Select`，选项显示「标题 · 仓库名 · commit 短哈希」（仓库名走 `displayRepoName`）；必填。编辑态原用例被删掉时补一个**禁用占位项**（否则下拉空白，用户只改执行模式、一保存就换了个用例） |
| 备注 | 可选单行 `Input`，紧跟在「用例」下方。记录这一次测试的目的（如「对比模型不同版本间的差异」）；它会接在评测列表「标题」列的用例标题后面，并在评测详情顶部信息卡里显示一行。空串 / 纯空白 = 没写：列表只显示用例标题、详情不出现「备注」行。**它不是用例快照**：换用例不会重取，只在编辑表单里改 |
| 执行模式 | `Radio.Group`：串行（默认）/ 并行；串行在前、并行在后。默认串行是因为并行不设并发上限——多候选一起开跑时最先撞上的通常是供应商限流 |
| 候选 | `Form.List` 动态增减，每个候选四个设置：智能体（Claude Code / Codex / DeepSeek Harness / Pi Coding Agent / OpenClaw）+ 模型 + **思考强度** + **Web Search**（默认关） |
| 使用智能体评分 | `Switch`，默认关。打开而未配置默认评分智能体时给内联 `Alert` 指向设置页并说清「这一轮会创建失败（服务端当场拒绝）」；「或新建评测时关闭『使用智能体评分』」那条出路只出现在**服务端**的拒绝文案里。值随创建一并落库 |

编辑态复用同一张表单（`mode: 'new' | 'edit'`），差别只有候选可以带 `id`（见《修改、重跑与删除评测》）。

### 候选表格

候选是一张 small `Table`，列序固定**智能体 ｜ 模型 ｜ 思考强度 ｜ Web Search ｜（无标题的）操作列**：字段名交给列头、`Form.Item` 不再给 `label`（右栏只有 ~545px 宽，竖排标签在多候选时最贵），可访问名由控件自己的 `aria-label` 承担；操作列右对齐，三个图标按钮顺序是**上移 / 下移 / 删除**——候选顺序就是**串行的执行顺序**；边界候选**置灰而不是隐藏**，删除用危险色 `variant="link"`；**删光最后一个候选是可达状态**，空态文案「还没有候选：点下面的「添加候选」加一个」；模型池与强度档位由整张表的 `shouldUpdate` 订阅（判据是 `(agentKind, modelKey)` 的**签名**，候选数变化也必须重画——否则新加的候选根本不出现）。窄栏时首列钉左、**Web Search 与操作列钉右**（开关与按钮必须始终够得到，右栏默认只有 420px）。

### 模型候选池按协议过滤

判据是「智能体接受的协议**集合**」`AgentProviderMetadata.protocolTypes`，四处消费点统一走 `acceptsProtocol(metadata, providerRecord.protocolType)`——协议类型只决定「模型能否驱动某智能体」，不可行的组合在创建阶段就消失，而不是等到运行时炸：

- 选 `Claude Code` → 只列 `anthropic` 协议供应商的模型（它的集合是 `['anthropic']`）。
- 选 `Codex` → 只列 `openai` 协议供应商的模型（它的集合是 `['openai']`）。
- 选 `DSH` → **两类协议供应商的模型都列**（它的集合是 `['openai','anthropic']`：两条 wire 都真机跑通含计量）。
- 自动拉取（`fetched`）与手工维护（`manual`）的模型用 `Tag` 区分来源。
- 过滤后无可选项时，该候选立即内联 `Alert` 说明原因与出路，实际文案「{智能体} 没有可选的模型：请到设置里添加协议匹配的供应商，并为它维护模型清单」——`ui` 不硬编码「哪家配哪种协议」。
- 候选池与元数据的唯一出口是 `GET /api/runs/model-options`（`listAgentModelOptions()`）：一次取回各家的 `protocolTypes` / `usage` / `cancelMidTurn` / `efforts` / `webSearch` / `messageCapability` / `turnInjection?` 与各自过滤后的模型清单，**表单不硬编码各家与协议的对应关系**。
- 模型下拉在模型名后补窗口 `Tag`（`1M` / `200K`），`Select` 的 value 不变（仍是 `providerId::modelId`）；**换模型或换智能体都要作废候选已选强度**（与「换智能体作废模型」同一口径）。

### 思考强度

- **未选 = 不指定**：各适配器把厂商的思考强度字段**整个省掉**（不是传一个默认档，也不是 `undefined` 占位）——claude / codex / openclaw 本来就不传，dsh 不再注入 `high`、pi 不再注入 `medium`；实际跑在哪个档由厂商 / 模型默认决定（dsh 在本网关的模型默认实测是「不发 reasoning」）。**要关闭必须显式选 `off`**（契约里的统一档名 `EFFORT_OFF`，各家负责翻成厂商词汇）；档位字符串按上游词汇**原样透传**，不做值映射、不做就近取整（`medium` → `high` 是静默改语义）。
- 强度下拉的选项 = 该候选当前模型的 `option.efforts`（服务端已算好投影进行的池；一个档都没有该键**不出现**，界面只给「未指定」）；推荐档标「推荐」、**默认不预选**（预选会让「我没选过」与「我选了推荐档」在快照里长得一样）；占位符就是「未指定」——未选时没有可承诺的具体档；**关闭档不带「推荐」后缀**。
- 候选 =（上游声明过 `supportedEfforts` ? 上游 ∩ 该家档位域 : 该家**完整档位域**）**∪ 关闭档**，在服务端算好；关闭档 `EFFORT_OFF` 若该家能收且不在交集里则并入并**排第一位**——它表达的是「我们这一侧关掉思考」，不是模型声明的能力，不受交集裁剪。档位域只有一处算法：`intersectEfforts`（`contracts/src/effort.ts`），两个角色四个调用点共用——候选池传**该家完整档位域**，评分校验与设置页评分配置卡片传规范五档 `CANONICAL_EFFORT_LEVELS`。
- 每个智能体的档位域写进注册表元数据（`reasoningEfforts`，**必填**，由注册表测试强制每家显式声明）；**「未选时会落到哪一档」不进元数据**——未选时各适配器不下发强度字段，没有可声明的东西。今天的档位域：

| 智能体 | `reasoningEfforts` | 备注 |
|---|---|---|
| cc | `['off', 'low', 'medium', 'high', 'xhigh', 'max']` | —— |
| codex | `['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']` | ⚠️ `ultra` / `persistent` 被**厂商改写**：分别落到「该模型最高档」与 `disabled`（关掉推理） |
| dsh | `['off', 'low', 'high', 'max']` | 由 overlay 的 `DSH_REASONING_WIRE` 派生 |
| pi | `['off', 'minimal', 'low', 'medium', 'high', 'max']` | 不收 `xhigh`（厂商会静默夹档） |
| oc | `['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']` | —— |

- **创建与编辑都按同一份候选校验，但只有显式选过才校验**（`candidate.effort !== undefined` 且不在候选里 ⇒ 建行即拒）——这一道拦的是**绕过表单直接打接口**：命中即抛 `INVALID_QUERY`，中文原因**同时点名两个值域**与最终候选（「{智能体} 不能按 {档} 跑 {模型}：该模型支持的档位是 …，{智能体} 能收的是 …，可选的是 …」）。未选不校验、也不替它补一个档。

### Web Search

- **候选级开关，默认关闭**：打开 = 要求这一候选的模型请求里带 **search 工具**；关闭 = 必须把它隐藏。它**不是** `WebFetch` / `web_fetch` 的总开关——取页面的那件工具不归它管。
- 列头是 `Web Search` + 问号图标，移入提示固定为**「需要模型供应商支持」**：工具进得了请求体，不代表这个模型 / 网关真的兑现搜索（自定义网关不实现 hosted 工具、非 Claude 模型、搜索凭据缺失都会让它失败）。
- 四家的落点（打开 ⇒ 工具在请求里；关闭 ⇒ 摘掉）：

| 智能体 | 打开 | 关闭 |
|---|---|---|
| Claude Code | 从 `disallowedTools` 移除 `WebSearch` | 把 `WebSearch` 加回名单 |
| Codex | 顶层 `web_search: 'cached'`（厂商默认档，hosted 工具进请求体） | 顶层 `web_search: 'disabled'` |
| DeepSeek Harness | overlay 覆盖 `tool-web`：`search: true`（同时写回 `fetch: true` 与 60s 搜索预算） | overlay 覆盖 `tool-web`：`search: false` |
| OpenClaw | 从 host 配置 `tools.deny` 移除 `web_search` | 保留 deny |

- **Pi Coding Agent 没有内置 Web Search**（1.3.0 的内置工具只有 `read / bash / powershell / edit / write / grep / find / ls`）：它的开关**置灰**，服务端也拒绝 `webSearch: true`，适配器收到 true 同样抛中文错。要支持只能新增一个真实搜索工具 + 搜索后端，不在本轮。
- **老 `run.json` 缺这一格读作关闭**：新快照总是显式写布尔值；旧数据缺席时编排层按 `false` 传给适配器。故旧 cc/Claude 候选重跑时不再默认带 `WebSearch`——这是「默认关闭」的直接后果。
- **改开关算改了这个候选**：`isSameCandidateTarget` 计入 `webSearch`，保存时与改模型 / 改强度一样先弹作废确认框、重置那一行的结果。
- 已知边界：dsh 的 `web_search` 会进工具表，但本仓刻意不注入 `DEEPSEEK_API_KEY`（避免误计费）⇒ 执行时仍会报 `WEB_PROVIDER_CREDENTIAL_MISSING`；openclaw 的 managed `web_search` 需要 host 配置 `tools.web.search.provider`，本仓不配。两者都在列头提示的「需要模型供应商支持」范围内。

### 提交与落库

提交校验：至少一行；每个候选的智能体与模型均已完成选择（强度可留「未指定」、Web Search 可留默认关闭）；执行模式已选。备注可空，提交前 `trim()`（纯空白按没写处置）。创建后即落库（状态 `idle`），不自动开跑。

## 数据与契约

- `RunCreateSchema.candidates[]` 每个候选 `agentKind` / `providerId` / `modelId` / `effort` / `webSearch`：`effort` 与 `webSearch` **逐行且必须显式声明**——zod 3 的 `z.object` 默认 strip 未知键，不声明的话表单提交的强度 / 开关会被**静默丢弃**（不是 400）。`useAgentJudge` 同理，payload 显式补 `useAgentJudge: values.useAgentJudge ?? false`，不显式声明就会被静默丢掉。
- `RunCreateSchema.note` 是**可选**字符串（缺省由 api 收敛成空串），同样**必须显式声明**（zod strip 的坑同上）：表单两条路径都交 `note: values.note`，`createRun` / `planRunUpdate` 落盘前 `trim()`。落盘形状是 `EvalRun.note`（`.default('')`，旧 `run.json` 缺这一格照读成空串）——入参可选、快照必有，两者形态不同是刻意的。
- **服务端创建时再拦一次**（`createRun`）：`useAgentJudge === true` 时校验 `defaultJudgeAgent` 非空、且**设置页全局默认评分模型**所属供应商的协议能被该智能体接受（用例上不再有评分模型覆盖）；三处都抛 `CONFLICT` + 可直接展示的中文原因（未配置 / 枚举之外的值 / 协议不接受，`requireJudgeAgent`）。
- **强度进行的快照**（`candidates[].effort`），**窗口不进**：窗口是模型属性（与 `baseUrl` 同口径，运行时现读），强度是这个候选的配置（与 `modelId` 同级，必须跟着行一起被重跑、被展示、被比较）。记的是**我们要求的**档位，不是实际生效的档位。
- `EvalRun` 冗余快照：`caseId` + `caseTitle` / `repoPath` / `repoBranch` / `commitHash` / `rubric` / `includeSteps` 七格——用例改分支 / 删除后，这一轮从哪个分支的哪个 commit、用哪把尺子、开没开「包含步骤」起跑仍读得出来；分支 tip 每次评测重新解析（跟随语义），`commitHash` 钉死（优先于分支）。
- 备注（`EvalRun.note`）是**这一轮自己的用户注解**，不在这七格快照链里：换用例不重取它，列表标题列 / 详情顶部显示时也不从用例回查（用例改名 / 删除都不影响）。
- `AgentModelOption`：`contextWindow?`、`efforts?`（已按规则算过）、`recommendedEffort?`（必须落在 `efforts` 里才有值）；`AgentOptionGroup`：`efforts`（该家完整取值域，**唯一消费方是设置页的评分配置卡片**——候选表单不读它，候选内强度选项来自模型条目自己的 `efforts`）、`webSearch`（这一家有没有内置 Web Search 工具，候选表单据此置灰开关）、`messageCapability`、`turnInjection?`。

## 状态机与时序

```text
创建（POST /api/runs）
  └─ 落库 idle（不自动开跑）
       └─ 「开始」＝详情页显式动作（Modal.confirm 列出本次将执行的候选清单，避免误点跑掉几十分钟）
            ├─ 并行：所有候选同时开跑，不设并发上限
            └─ 串行：一行跑完（含评分）才起下一行
```

- **执行模式随评测落库，运行中不可改**：中途切换会让 `skipped` 语义混乱，且「这一轮用什么模式跑的」本身是复现条件。修改见《修改、重跑与删除评测》。
- **串行不是「共用一个工作目录」**：每个候选依然有独立工作区与独立配置目录——串行若共用一个目录，第二个智能体是在第一个智能体的改动之上继续写，分数无意义、整轮作废；串行省的是 CPU 与供应商配额，不省工作区（靠用例级本地缓存，每个候选复制是秒级的）。
- **并行不设并发上限**：最先触发的通常是限流而不是机器瓶颈，靠**失败隔离**（一行的失败不牵动其他行）兜住；**时限不设**——执行与评分都跑到自己收场，已登记的代价：滴流的上游响应、或忽略停止信号的适配器会把这个候选一直挂在 `running` / `judging`，出路只剩用户点「终止」。
- **编排层准备阶段**（第 1/2 步之前）：`parseRepoSource(run.repoPath)` → remote 时 `ensureMirror`（不联网更新）→ `resolveRemoteRef`（缺省 `fetch: true`，分支 tip 重新解析；钉死的 commit 已在镜像里时一次都不抓，否则这是本轮唯一一次 fetch）→ `prepareCandidateWorkspace` 传**具体 hash** → `EvalCandidate.baselineCommit` = 该 40 位 hash；none（无来源）时绕过镜像与用例缓存，`prepareEmptyCandidateWorkspace` 现场初始化空仓库（`git init -b main` + 空提交）→ 照常建 `test/{candidateId}` 候选分支，基线 = 那次空提交。基线解析口径（local 取来源仓库当前检出的 HEAD，remote 取远端默认分支，none 取空仓库的空提交）见《用例管理》的评测准备一节。

## 已知边界与取舍

| 边界 | 状态 | 处置与判据 |
|---|---|---|
| 并行不限并发 | 取舍 | 风险登记：最先撞限流；配套是候选级失败隔离 + 「终止」出口，不设全局超时（一行卡住全轮停摆是被否决的方案） |
| 模型池与强度候选按注册表元数据现算 | 判据 | 「绕过表单直接打接口」由服务端同一份候选校验拦（建行即拒、中文原因点名两个值域），不是只靠表单 |
| 窗口未知 ⇒ 四家都不注入 | 判据 | 不拿兜底数字冒充「已知」；手工覆盖只保护窗口这一格，档位永远以上游为准 |
| 「使用智能体评分」打开而未配置默认评分智能体 | 由创建拦住 | 界面 `Alert` 已说清会被服务端拒绝；服务端三处 `CONFLICT` 是真正那道门 |
| 推荐档不预选 | 刻意 | 只在选项标签上标「推荐」——预选会让「我没选过」与「我选了推荐档」在快照里长得一样 |

## 相关链接

- [功能总览](/features/) —— 本域目录层：三大模块与数据模型清单
- [用例管理](/features/case-management) —— 表单里那个「用例」带来什么：题面、仓库来源（含远端镜像）、commit 与评分表快照
- [修改、重跑与删除评测](/features/run-edit-rerun-delete) —— 创建之后的编辑（复用同一张表单、候选可带 `id`）与两个重跑出口
- [Codex 接入](/protocols/codex)、[《Claude Code 接入》](/protocols/cc)、[《DeepSeek Harness 接入》](/protocols/dsh)、[《Pi Coding Agent 接入》](/protocols/pi) —— 四家候选智能体
- [《设置》](/features/settings)、[《评分》](/features/judging)、[《评测详情与候选》](/features/run-detail) —— 供应商协议与模型清单（窗口 / 档位的维护口径）、两条评分通路、详情页形态
- [故障索引](/faq/) —— 创建链路上的报错排障入口
