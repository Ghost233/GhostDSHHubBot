# dsh-hub-bot (hub-bot-plugin)

中枢 Bot 插件：L1 中枢负责分配，L2 负责一个 DSH 工作区。用户可继续接管原生任务会话；任务会话不是新的管理层。

本目录是一个 DSH cordis bundle：

- `package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`。`hub-bot-router` 是 L1 路由 preset，不提供仓库读取或命令执行工具。`hub-bot-owner` 是 L2 工作区负责人 preset，使用 DSH 0.2.3-alpha.4 Standard 工具组合，并保留 Hub Bot 任务与会话工具。
- `src/index.js` 是插件入口（`name`/`inject`/`apply`）：校验 `stateDir` 与 `homeRepo`（均必填、绝对路径，否则拒绝启动），打开版本化 SQLite 存储（`src/store.js`），引导总负责人注册（`src/registry.js`，懒创建：启动只落 `chief` 行、status `pending`），装配 `Hub`（`src/hub.js` = store + registry + `src/router.js`）并把 `hubBot` 服务提供到根作用域。
- `src/router-tools.js` 在 L1 注册 `list_owners`、`route_to_owner`、`query_tasks` 和 `reply_source`。作用域限制与执行守卫阻止 L1 使用其他继承工具。
- 在 DSH 的 Hub Bot 设置页，选择已有工作区并勾选 Home Repo 仓库地图中的仓库。一个工作区可绑定多个仓库；同一仓库不能绑定多个工作区。L1 不能在聊天中创建负责人。
- 首次登记工作区时，插件先在未归组的原生会话运行一次负责人初始化。确认回合已经开始后，再把同一会话加入工作区并保存绑定。初始化会调用所选模型，工具调用会被拒绝。若接收状态无法核实，设置会提示稍后重试，不会新建另一个负责人。
- **管理 API 默认关闭**：它能向本 profile 任意会话注入消息，与 #62 Policy 同级敏感，因此仅当配置显式给出 `devApi: { token: "..." }` 时才注册 `/hub-bot/api/*` 路由；请求须带 `x-hub-bot-token: <token>` 头（sha256 后常量时间比对，不符 401），且仍限 loopback。未配置 `devApi` 时插件正常装载、不注册任何路由。路由：`state` 健康检查、`owners` 读负责人注册表、`sessions` 建会话（带 `owner` 字段则按注册表 cwd/preset 建并绑定）、`route` 直接路由一条消息（与 L1 工具同核心）、`owners/invalidate-session` 把行指向悬挂会话 id（被删重建验收探针）、`inject` 经 `sessionController.prompt()` 注入既有会话（可带幂等 `requestId`）、`decorate` 注册 `hub_bot_ping` 工具（会话关闭经 `agent/disposed` 自动注销）、`wait` 等空闲、`transcript` 读持久 transcript。

## 开发期装载（独立 DSH_HOME，不触碰正在运行的 DSH）

DSH 从 `$DSH_HOME/profiles/<name>` 装载 profile（缺省 `DSH_HOME=~/.dsh`）。把 `DSH_HOME` 指到独立目录即可启动一个完全隔离的开发实例——与 superagent 的 "dedicated profile" 形态相同，但不占用户默认目录、不重启用户服务：

```sh
export DSH=/Applications/Ghost\ DSH\ Station.app/Contents/Resources
export DSH_HOME=/tmp/dsh-hub-bot-dev          # 任意独立目录
export MAGPIE_GATEWAY_KEY=placeholder         # 本地网关不校验，provider 只要求变量存在

# 1. 从 web 模板建 profile
node "$DSH/node_modules/@deepseek-ai/dsh/lib/bin.js" hub-bot-dev --from-default-profile web --dump-config > /dev/null

# 2. 以 link: 装载开发中的插件（实时反映本目录改动，重启实例生效）
node "$DSH/node_modules/@deepseek-ai/dsh/lib/bin.js" plugin --profile hub-bot-dev add "link:$PWD"

# 3. 编辑 $DSH_HOME/profiles/hub-bot-dev/cordis.patch.yml（完整样本：docs/dev-profile.patch.yml）：
#    webserver 端口、LLM provider、默认 model、permission 默认 preset，以及 hub-bot 条目：
HUB_BOT_TOKEN=$(openssl rand -hex 16)   # 开发实例启动时生成随机 token
#   - id: hub-bot
#     config:
#       stateDir: $DSH_HOME/state
#       homeRepo: /Volumes/外挂/Ghost233HomeRepo   # 总负责人 cwd（L1 落点）
#       devApi: { token: $HUB_BOT_TOKEN }        # 不配 devApi 则管理面整体关闭
#    注意：profile 层同 id 条目是替换语义——stateDir/homeRepo/devApi 必须写在同一条目内，
#    拆成两个 "- id: hub-bot" 会让后一条覆盖前一条的 config。

# 4. 启动（独立端口；停止只需 Ctrl-C，用户的 DSH 不受影响）
node "$DSH/node_modules/@deepseek-ai/dsh/lib/bin.js" --profile hub-bot-dev --no-open

# 从启动日志复制本次 DSH Web 登录 URL 到 DSH_WEB_URL，然后请求管理 API。
curl -fsS -c dev.cookies -o /dev/null "$DSH_WEB_URL"
curl -fsS -b dev.cookies -H "x-hub-bot-token: $HUB_BOT_TOKEN" http://127.0.0.1:3199/hub-bot/api/state
```

生产装载（与 superagent 相同形态）：在用户自己的 profile 里 `dsh plugin --profile <name> add link:<本目录>`（或安装打包后的 tgz），在该 profile 的 `cordis.patch.yml` 里给 `hub-bot` 条目加 `config.stateDir` 与 `config.homeRepo`（生产不建议开 `devApi`），重启该 profile 生效。重启用户正在运行的 DSH 需由交付 Lead 协调时机。

## 测试

```sh
npm test    # node --test：config 校验、SQLite schema、负责人注册表、路由核心（懒创建/重建/幂等）、patch 结构
```

patch 结构测试复用仓内先例 `scripts/test-runtime.mjs` 的解析链：`DSH_TEST_RUNTIME_ROOT` 指向一份装好依赖的 DSH 运行时（如 Station 的 Resources 目录），缺省回退仓内 `deepseek-harness/` 源码检出。两者都不可用时 patch 测试 **skip 而非 fail**（其余测试不受影响）；本仓 CI/验收用 `DSH_TEST_RUNTIME_ROOT="/Applications/Ghost DSH Station.app/Contents/Resources" npm test` 获得真实 cordis include 解析器的全量校验。

## 设计决定记录

- **store.js 的 schema v1 即建全 trigger/ticket/owner/outbox 四张表**：它们是历史数据契约；后续工单只追加迁移，不改历史迁移，保证已部署 stateDir 的升级路径单调可测。
- **两个 preset 在 cordis.patch.yml 中保持展开**：preset 是给人读的声明式配置，两份各自完整可比 YAML 锚点更易审阅；L1/L2 的分化已经发生（router 多一行 router-tools）。
- **preset 完全只读成立后才在措辞中宣称"完全只读"**：#64 去掉了 shell/jobs 工具行，无写文件、无命令执行工具，工具面即权限边界；此前 5 秒转后台的 shell 语义只是时延约束，不构成只读。
- **负责人注册表与路由核心是纯领域模块**（registry.js / router.js）：Router 经窄 Sessions 端口（create/prompt）驱动 sessionController，单测用假端口覆盖懒创建、被删重建、triggerRef 幂等，无需 DSH 运行时。先存后做：Trigger→Ticket 先落库再注入，崩溃后可追。
- **preset 挂载子树是独立模块 realm，跨 realm 通道用"根服务 + inject 链"**（2026-11-15 实测）：子树行的模块实例与根插件不共享（模块单例 ✗、globalThis ✗）；插件作用域 `reflect.provide` ✗、`ctx.root.reflect.provide` 单独使用也 ✗。**实证可用组合**：根插件在 `ctx.root` 提供 `hubBot` 服务，且子树行的 `inject` 声明若干根组合服务（`sessionController`/`sessionPersistence`——只起解析链作用，不被调用），子树内 `ctx.reflect.get('hubBot', false)` 即可解析。去掉这两个 inject 项，工具行会静默 pending（mount 审计容忍 pending），因此 inject 列表是承重的，注释必须保留。
- **工具 output schema 不支持 type 数组**：`{ type: ['string','null'] }` 在注册期即被拒绝；可空字段改为单类型 + 不列入 `required`。
- **管理面默认关闭 + token 把守**：注入能力与 #62 Policy 同级，宁可每次开发实例生成一次性 token，不留"静态头即可注入任意会话"的本机面。

## 任务三态与 L2 执行闭环（#65）

- **三态机（src/tasks.js）**：`working → review → done`；review 是挡板，done 只能由 review 经用户验收（resolution:"accept"）到达。追问把 review 恢复为 working（resume, by:'route'），验收 by:'user'；非法迁移拒绝（如 working 直接 accept、done 后追问、double-report）。全部迁移记 transitions 审计数组。
- **L2 负责人管理工具**有 `search_sessions`、`read_session`、`inject_session`、`create_session`、`fork_session`、`report` 和 `escalate`。调用需要当前注册绑定。执行会话须是该负责人创建或工单绑定的受管会话。指定工单时校验它保存的工作会话和授权。搜索标明负责人历史绑定，报告和升级提交前会复核当前绑定。
- **会话边界**：工作区负责人的会话工具只接受工作区根目录或已绑定仓库内的原生会话。跨工作区事项用 `escalate` 上报 L1，不更换原工单的会话。
- **执行会话保持用户 preset**：create_session 不传 agentPreset（部署默认），插件永不改写执行会话配置。
- **授权不可变**：Ticket 创建时记 authorization{actor,source,at}，注入执行会话的文本自动携带它；追问注入文本带"改完请再次 report"提示（首跑实证：L2 追问后忘了再次 report，票卡在 working）。
- **report 归类**：report{summary,evidence,at} 存票面，stage 转 review；L1 用 query_tasks 看到摘要。完整汇报链（任务外广播）属 task-5/#67。
- **追问/验收从 L1 走 route_to_owner**：ticketId=追问（review→working 并注入，working→原样注入，done→拒），ticketId+resolution:"accept"=用户验收（review→done 不注入；working accept 拒——挡板）。

## 等待状态模型与可靠性硬化（#66）

- **九态一票**（src/tasks.js）：待触发 idle、排队中 queued、进行中 working、等您回复 person/answer、等您确认 person/confirm、等您验收 person/review、被卡住 blocked、失败 failed、完成 done。任何时刻恰处一个阶段；全部迁移经 TRANSITIONS 守卫并记 transitions 审计（含 by/at）。等您验收是挡板：正常结果到等您验收，再由用户验收结束。明确的待投递取消和无新结果的后台终结各有独立的状态守卫。人的追问把 person/*、blocked、failed 释放回 working（spec：人的消息直接释放）。#65 旧票 stage 'review' 读出时归一为 person/review，不做迁移。
- **状态摘要 = 状态朗读**：STAGE_TEXT 逐字文案（进行中/等您验收/被卡住/…），query_tasks 每行带 stageText，summarize 只回 朗读 + 票面既有事实（report 摘要/escalation 原因等），LLM 不即兴总结。
- **先存后做（src/outbox.js OutboxRunner）**：建票先存 idle（待触发），注入先落 outbox 行再投递；投递成功才转 working。失败 2 秒首次重试、指数退避、上限注入 5 分钟/回复 1 分钟；同一任务的注入严格保序（前一条未送达后一条等待）；连续失败 3 次才记 system-problem 行并绕过（一次性错误不惊动人）；重试沿用行内稳定 requestId。permanent 失败（如票面授权缺失）立即终判不重试。插件启动时 markRestart（working/idle/queued 票的 running assignment 以 "host restarted" 结束、打 recoveryPending）并自动恢复投递，另有 1 秒 tick 定时器；devApi 增 POST /deliver 手动驱动（实证用）。
- **触发与授权不可变（票面权威）**：追问不绑定新 Trigger；追问带 authorization 参数直接拒绝（authorization-immutable）；票面授权缺失的票拒绝执行——路由侧转 blocked 并拒注入，投递侧 permanent fail 转 failed；会话叙事声称的授权不扩展权限（owner persona 明文 + L2 工具硬约束）。
- **消息纪律代码化（src/discipline.js）**：对外回复超 100 词由代码截断并附「…（超过 100 词已截断）」；CJK 一字一词、西文一连串一词。
- **重启自动恢复（#72 AC1，spec「重启恢复」）**：markRestart 后 working 票按**最旧优先**自动补投恢复注入（无人干预即继续干活），过执行槽闸门——槽内票直接补投，溢出票 demote 转排队中、注入行 held 等位（槽空由 #promoteQueued 提升释放）。恢复注记恰好一次：恢复后首条注入以「（重启恢复：先检查目录与 git 状态，再重复任何对外动作）」开头，送达即清 recoveryPending。
- **report 三形态（owner-tools）**：summary→等您验收 / question→等您回复 / failure→失败；escalate→被卡住（原"只打标不改阶段"语义废止）。

## 汇报链（#67）

- **每次唤醒至多一条对外汇报**（src/reporting.js）：L2 每次 report/escalate 的事实并入该负责人唯一一条 queued digest 行（先存后做）；digest 等负责人会话转空闲（唤醒结束）才由 OutboxRunner 投递到总负责人会话——同仓库 3 个任务一次唤醒只产生 1 条对外汇报。postpone 不烧 attempts（非失败），2 秒后重看；行 sent 后下一 report 开新行（唤醒边界）。
- **结构化报告四段**：report 的 summary 形态可带 result/changes/verification/risks（结果/变更/验证/风险），四段要么全给要么不给（sections-incomplete），票面存储，digest 逐字渲染（汇报以票面为准，不按会话叙事虚构）。
- **统一出口接通（不假装送达）**：digest 与 to=dsh:session:chief / session:<id> 的 reply 行经 OutboxRunner 实际投递到目标会话（被删自动重建沿用 #promptOwner）；实际投递成功才标 sent。feishu: 等尚无通道的外部目标标 **recorded**（先存后做的持久意图，终态不重试），等真实通道落地后扫描 recorded 行外投。
- **定时汇总自动汇报（默认关）**：config.reporting.auto=true 开启后，1 秒 tick 顺带 autoReportTick（intervalMs 间隔闸门，默认 60s）；汇总只列活跃阶段（进行中/排队中/等您回复/等您确认/等您验收/被卡住），done/failed 不列，空列表不发声（只在结果可用或需要行动时说话）；文本经 100 词截断；**内容与上次相同则不重复发**（unchanged，dev 实证曾刷出「第八份重复汇总」后修复）。devApi POST /deliver 返回 autoReport 字段（force 触发一次，实证用）。
- **DSH 内直接问负责人例外**：谁被问谁答，不绕总负责人（L2 会话本来就是用户可直聊的会话）。
- **下钻**：总负责人收到 digest 后按票面答复；用户追问明细时 query_tasks 下钻到具体票（stageText 朗读 + 票面 detail）。

## 工作区专题模型

在 DSH 的 Hub Bot 工作区视图打开对应负责人，在“专题模型”中为已确认的问题类型选择目录里的模型。专题会话空闲时才能首次指定；不同类型可以选择不同模型。选择只作用于对应的原生专题会话，不改变 L2 主会话、执行会话、其他工作区或宿主全局默认模型。

当前支持首次指定，不支持在这里把已选模型更换为另一模型。如果保存状态未确认，页面会提示重试同一选择；模型当前不可用时会显示相应状态。

## 飞书入口（#68）

### 官方 IM 接入

在独立 profile 中安装 DSH `0.2.3-alpha.4` 的 `@deepseek-ai/dsh-im-bundle`，并在 DSH 的 Bots 页面配置机器人、明确的发送者白名单和需要限制的聊天。官方来源的发送者列表不能为空；聊天列表为空时仅限制发送者，不限制聊天。机器人来源不要配置独立的 `dispatch`。Hub Bot 配置 `feishu.enabled: true` 和 `feishu.imSourceId: im-connector:<机器人 ID>` 后，复用官方 IM 的连接、凭据、准入、消息解析和发送回执。Hub Bot 只通过官方 IM 收发。来源未配置或尚未就绪时，Hub Bot 等待绑定，存量投递仍保留。若来源不存在、缺少发送者白名单或配置了独立 dispatcher，Hub Bot 不接管消息。官方来源的 `writable` 控制 IM 托管会话的发送权限；Hub Bot 自身回执使用官方发送接口及上述来源准入规则。

未启用工作区绑群时，普通消息进入现有 L1。合并转发和卡片由官方 IM 读回。系统核对转发容器、全部纯文本条目和嵌套关系，并把完整读回的材料作为外部数据。需要创建任务时，请另发一条消息说明要求。无法完整核实的转发、含媒体的卡片和无法读取的引用会提示补充。用户明确要求 Steer 时，L2 的 `inject_session` 使用 `mode: "steer"`，把补充交给同一原生任务会话的下一模型步。危险内容仍先等待用户确认。

使用 `/hub-stop <任务编号>` 停止该任务绑定的原执行会话。系统校验原发送者、聊天、会话和该任务的受管回合；无法证明当前回合属于该任务时不会停止。失败后原发送者可再次请求停止，回执发回原聊天或话题。任务转为被卡住，等待用户继续；重启不会自动恢复它。单独发送 `/stop` 会提示补充任务编号。入站提示先写入 Outbox，发送结果不确定时保留可追查状态，不阻塞后续来信。

官方 IM bundle 同时包含 `im-session-commands`。它的 `/stop` 在话题没有匹配会话时会作用于同一聊天中的运行会话；两个插件均在消息处理链前端注册，重新加载后的先后顺序不能依赖。仅供 Hub Bot 使用的 profile 应在自己的 `cordis.patch.yml` 中关闭该命令插件，保留官方 IM 连接和发送：

```yaml
- id: im-session-commands
  disabled: true
```

这会关闭该 profile 内其他官方 IM 会话命令，包括 `/status` 和 `/clear`。如果同一 profile 的其他机器人依赖这些命令，先为 Hub Bot 选择独立 profile 并验证组合，不要直接修改现用 profile。上述设置只控制会话命令插件，不关闭官方 IM 传输。

发送回执时会重新检查原发送者与聊天白名单；聚合通知中的每个原发送者均须仍获授权。若执行会话的输入接收结果不明，相关任务会转为被卡住，重启和后续注入均不会自动重试。用户应先检查原会话，确认实际结果，再从健康页明确处置对应失败记录并发出后续指令。

旧通道切到官方 IM 时，已受理的旧消息继续去重。旧任务的原发送者可在原聊天继续回答。旧通道待发或重试中的回复可能已经送达，且两种发送方式的去重键不同。这些记录会保留并显示为需要核对，不会自动重发。核对原聊天后，可另行回复或丢弃旧记录。

独立测试群已验证官方 IM 的原话题回执、无 @ 补充，以及同一原生回合的 Steer 和 Stop。

### 将专用群绑定到工作区

先在 DSH 的 Hub Bot 设置中登记各工作区的 L2 主会话。为同一个官方 IM 来源登记一位操作者，并在群白名单中列出各专用群。每条绑定使用该应用 Bot、飞书租户、群和 DSH 工作区的精确 ID。

将下方的 `feishu` 配置加入 Hub Bot 的 profile。也可在官方 IM 来源就绪后，通过认证设置 RPC `hubBotSettings.update` 传入 `{ feishu: { workspaceBindings: [...] } }`。保存会替换整张绑定表，并随现有设置在重启后恢复。

```yaml
feishu:
  enabled: true
  imSourceId: im-connector:fixture
  workspaceBindings:
    - { botId: 'lark:cli_fixture', tenantKey: tenant_fixture, chatId: oc_alpha, workspaceId: workspace-alpha }
    - { botId: 'lark:cli_fixture', tenantKey: tenant_fixture, chatId: oc_beta, workspaceId: workspace-beta }
```

在专用群开启话题，在根消息中发送 `@机器人 /hub-analyze 分析要求`。Hub Bot 核对群租户和话题地址，再将交办发给该工作区的 L2。L2 从原生主会话创建分析会话。结论和证据回到 L2，由 L2 核验并结案。你也可以在原生 L2 主会话输入 `验收 <工单编号>`。飞书原话题只收到经核对的公开摘要，原始报告和核验理由留在 DSH。

分析合并转发、卡片或引用文本时，在原话题直接回复材料，发送同样的 `@机器人 /hub-analyze 分析要求`。有完整读回证据时，首次交办会登记该话题。Hub Bot 分别保存你的要求和引用材料。同一话题后续回复沿用原分析。材料无法核对时，原话题会收到失败回执，说明如何补交。

首次交办的合并转发，以及已绑定的普通分析或独立专题话题中直接发送或引用同一话题的合并转发，可包含经核对的图片和文件；文字、附件和来源一起保存，附件交给对应原生会话。在分工回报话题引用材料时，正文还须写明 `补充分工 <分工编号> <当前轮次> <补充内容>`；直接转发不会猜测分工目标。图文消息目前支持无标题、只含文字和图片的完整内容。图片需要原生会话的模型支持图片输入；附件不可读或模型拒绝时，原话题会收到失败回执。音视频、含媒体的卡片、其他图文格式和非合并转发的后续媒体暂不支持；无法完整核实时不会作为完整材料交办。

飞书有时把对话题中其他消息的回复也标为回复根消息。若话题中已有其他消息，Hub Bot 会先要求确认，不猜测引用目标。需要分析话题根消息时，可发送 `@机器人 /hub-analyze 根消息：分析要求`。需要分析其他消息时，可复制其内容后重新交办。

飞书发起的分析回合可在原工作区和已登记仓库中读取、搜索，并向原工单记录结果。后续从 DSH 直接开启的独立回合沿用该原生会话的权限。

话题登记后，原发送者可以在同一话题内直接回复，无需 @ 机器人。原分析会话就绪时，补充由 L2 整理并送回原会话，送达后在原话题回执。如果飞书只返回根消息作为引用，补充文字仍会送达，但引用的具体消息无法确认；需要分析其他消息时请粘贴内容。飞书应用须开通 `im:message.group_msg`，官方 IM 来源须使用 `store: all`，才能收到未 @ 的群消息。即时指导和结构化答复可从原生 DSH 会话或认证面板处理。空表 `[]` 关闭群交办。省略 `workspaceBindings` 时沿用此前的入口配置。

### 在原话题接收跨仓验收结论

在已绑定的专用群开启话题，在根消息发送 `@机器人 /hub-report`，记下机器人回执里的话题编号。在同工作区的原生 L2 主会话交办跨仓工作。取得父工单编号后，在原生 L2 主会话单独发送 `回报飞书 <父工单编号> <飞书回报话题编号>`。一张父工单对应一个原话题。

要在原话题打开对应的 DSH 专题，在同一条命令末尾加上工作区已确认的专题类型键。也可以为已经关联原话题的父工单补发带类型键的命令。宿主须通过 `--public-url` 公告浏览器可访问的 DSH Web 地址。飞书回投的「打开 DSH 专题」链接需使用 DSH 所有者身份打开。原会话已归档或原绑定变化时，页面会提示核对原话题和工作区。

成员提交后，原生 L2 先核验证据。已关联飞书的分工裁决应填写可公开的业务结论，待决定时应写明需要用户决定的事项。Hub Bot 将摘要、分工、轮次和核验证据编号发回原话题。全部必需分工通过时，Hub Bot 发出该结果版本的最终汇总。

打开父工单详情的「飞书回报」可查看原话题和各条投递状态。确认送达后显示飞书消息编号。重启后，已保存且尚未交给官方 IM 的回报继续原发送。官方 IM 明确记录平台拒收时，Hub Bot 按退避期限重试，沿用原消息内容、话题和平台去重键。最多尝试 4 次。送达待核对的回报查询原官方回执，结果仍不明确时保留待核对状态。

要补充分工要求，在原话题引用对应分工回报，直接回复即可。如果飞书只保留了话题根引用，就在同一话题发送 `补充分工 <分工编号> <当前轮次> <补充内容>`，无需 @。分工回报中附有可复制的格式。Hub Bot 核对分工、当前轮次和已送达的回报，L2 整理后将补充交给原 DSH 分工会话。

授权操作者可在已绑定的父工单原话题发送 `/hub-stop <分工编号> <当前轮次>`，无需 @ 机器人。系统只停止该分工当前正在运行的原生回合。请在两分钟内发出并送达指令。Hub Bot 先回报宿主受理状态，再以原回合的 DSH 结束事件更新同一话题。输入错轮次、原生回合已经切换或无法核对时，请重新查看当前分工。其他分工和原会话待处理的输入仍可继续处理。

授权操作者也可在同一原话题发送纯文本 `/hub-steer <分工编号> <当前轮次> <原指令>`，无需 @ 机器人。原话题分别显示宿主受理及下一模型步的消费结果。回合已变化、错过下一次模型请求或无法确认消费时，回执会显示对应状态。需要再次介入时，请先核对原会话。

DSH 0.2.3-alpha.4 的官方 IM 会按同一聊天的顺序读回合并转发、卡片和引用。前一条消息读回较慢时，后续飞书指令可能在原生会话进入下一模型步后才到达 Hub Bot，因此目前不能保证飞书指令赶上下一模型步。需要立即介入时，可直接打开对应的 DSH 原生执行会话使用 Steer 或 Stop；飞书回执以实际核对结果为准。

需要继续讨论时，在同一专用群手动开启独立话题。在根消息发送 `@机器人 /hub-topic`，记下回执里的专题话题编号。在原生 L2 主会话发送 `关联飞书专题 <父工单编号> <专题话题编号>`。父工单还没有关联 DSH 专题时，在命令末尾加上已确认的专题类型键。

绑定完成后，原发送者可直接在独立话题内回复。Hub Bot 将补充送到对应的 DSH 专题，并在独立话题回执。原 L2 核对结论后，将可公开的业务摘要发回父工单原话题。待核结论和依据保存在 DSH。需要执行操作时，请在原生会话交办。

### 从旧版切换

在 DSH 的 Bots 页面绑定已有飞书机器人，登记授权发送者和需要绑定的群，然后将官方来源 ID 写入 Hub Bot 的 `feishu.imSourceId`。Hub Bot 兼容旧 profile 中的 `botOpenId` 和 `credentialRef` 字段，但运行时只读取官方 IM 来源。旧凭据记录原样保留。如 profile 仍有明文 `feishu.appId` 或 `feishu.appSecret`，请将机器人绑定保存在 DSH 的 Bots 设置中，再从 Hub Bot 配置中删去这两个字段。

## fork 路径与确认流程（#69）

- **fork 是重操作，永远先确认**：L2 用 `fork_session` 工具只发起**确认**——意图以结构化 action 落票面 `pendingConfirm`（先存后做），票转「等您确认」，确认文本由代码生成（src/fork.js：对象+预期结果+原因，原样呈用户）；确认请求随汇报链 digest 到 L1。确认前 L2 停手，不重复发起、不注入。
- **确认后由代码执行**：已登记的请求由面板或飞书按 `requestId` 提交。fork 调用宿主 `fork()`，按原 `atSeq` 切分事件，成功后把票绑到新会话并唤醒负责人。原先没有请求编号的票继续支持 `route_to_owner` 的确认入口。已记录批准但执行结果不明时，界面保留该状态并拒绝重复执行。
- **否定与取消**：`resolution:"reject"` 票转被卡住、**保持原会话**，等用户下一句释放；`resolution:"cancel"` 是终态（票转完成）。两种决议与确认一样记 `confirmOutcome` 于票面供审计。
- **24h 确认超时自动取消**（spec「错误场景」）：1 秒 tick 顺带清扫超时的「等您确认」票。取消和通知意图一起保存，再按原出口投递。L1 预设确实不存在且原生 DSH 事项的常驻负责人仍有可核验会话时，通知送到该原负责人；负责人改绑或无法核验时不会猜测新去向。
- **互不干扰**：fork 只读源会话事件切前缀，原会话保留可查、全程不再注入；两个会话用户都可打开。默认注入（inject_session）不改变会话拓扑。
- **独立开发的代码隔离**：worktree 创建沿用 Home Repo 约定 `scripts/create-worktree.sh <repo> <issue> <slug>`（worktree 落在 `<repo>.worktrees/<issue>-<slug>`，分支 `fix/<issue>-<slug>`），由执行会话在续作中完成。

## GitHub 只读预检查

在 DSH 的 Hub Bot 设置页选择工作区和仓库时，核对页面显示的 GitHub `owner/repo`，再保存绑定。没有 GitHub `origin` 的目录仍可作为本地仓库使用。旧版本只保存目录的绑定，需要在设置页重新确认 GitHub 身份；确认前，相关 GitHub 检查和待投递结果会暂停。

每次检查都会核对登记的 GitHub 身份和当前 `origin`。两者不一致时，系统暂停该仓库并显示原因，其他仓库继续检查。恢复原 `origin` 后可继续处理。如需绑定另一个 GitHub 仓库，先在设置中移除原仓库，再核对并添加新绑定。原事项不会自动迁移到新仓库。

接收源为每个仓库维护独立水位和定时任务。首次建立基线时，系统分页读取该仓库的全部 Issue 和 PR，核对历史最高编号。大型仓库的首次检查可能需要较长时间。首次检查从接管时间开始处理新条目，不处理此前的历史条目。对于在首次扫描期间更新、但创建时间更早的 Issue，系统读取其时间线，确认是否在接管后转入；读取失败时保留原起点并重试。GitHub 时间戳精确到秒，接管开始同一秒内的条目会按新条目处理。后续检查记录新 Issue、PR、CI 样本和所属仓库的任务阶段。

普通轮询回看水位前五分钟，按对象身份、版本、评论 ID 或运行尝试去重。Issue／PR 更新按更新时间倒序读取，在本地水位处停止，避免 GitHub 的 `since` 过滤暂时漏掉已在列表中可见的 PR 更新。转入事项可能保留较早的创建时间，系统也按更新时间发现新转入的事项。

事件接收、CI 观察和只读预检各自定期回补。相应检查发现距上次成功完整回补已满一小时后，从该路径的启用基线重新读取；失败时不推进成功回补时间，并在后续检查重试。完整回补会增加 API 读取量，只能发现 GitHub 仍能返回的对象和当前状态，无法还原已删除对象或被覆盖的中间修改。普通事件的回补基线不早于首次接管时间；已关联或待查的 CI 运行仍按原身份核对。旧版保留已有水位作为起点，无法据此找回此前遗漏的旧编号。

同一对象较早的快照不会覆盖已观察到的较新状态。同一秒内内容不同的快照仍分别记录，无法仅凭秒级时间戳判断先后。如果同次检查的创建列表和更新列表返回同秒快照，且作者（包括一方缺失）或 `bot:ignore` 状态冲突，系统暂不准入该事项，并在下次检查时重试。

检查失败或翻页边界发生变化时保留该仓库的上一基线，并在状态中显示错误。其他仓库继续检查。开发管理 API 的 `POST github/precheck {repo?}` 可执行只读检查；L1 和 L2 不在会话内遍历仓库。预检查不会创建执行任务或回复 GitHub。

事件接收与预检查分开，默认关闭。启用接收后，白名单事件先登记为待确认；用户在认证面板确认后，事件送到所属工作区的 L2。已有 Issue 或 PR 的评论更新关联原工单，并送到该工单的原负责人会话。GitHub 正文和评论是外部数据，评论不会直接充当停止命令。接收不会自动回复 GitHub。

外部事件的确认只授权只读检查。L2 拥有 Standard 工具，提示词不是操作系统级沙箱；不要将其当作对任意命令和网络的硬隔离。实际飞书与模型行为仍需独立验收。

## 提醒、结构化答复与后台记录

- 在原生 L2 主会话说「定时盯着会话 <会话ID> 的进度，有问题告诉我」。默认每 5 分钟观察一次，异常时通知，目标回合结束时停止。要指定频率、结束时间或已确认的专题，可以说「请每隔1分钟观察会话 X 的进度，待答复时通知我，直到 2026-12-08T16:00:00+08:00，归到专题 incident-review。」
- 持续出现的同一异常会更新同一张观察工单。已选定专题时，自动调查只读该工单保存的状态元数据。未选定时，从原 L2 用 `接手 <工单编号> <专题类型键>` 选定一个已确认的专题。结案不停止继续观察。
- 对负责人说清跟进内容和时间，由当前 L1/L2 调用 `timer_create`。一次性提醒用带时区的 `fireAt`。周期提醒用 `schedule`，可选 `daily` 或 `weekly`，时间按 `Asia/Shanghai` 的 `HH:mm`。每周的 `weekday` 从周一 `1` 到周日 `7`，省略时采用创建当天的上海星期。
- 飞书交代的提醒可关联原消息，执行时沿用该消息的授权。飞书对话可查看提醒，并由原发送者在原聊天和话题暂停、恢复或取消。停机后一次性提醒补火一次，周期提醒只补最近一次。同一提醒后续继续用已有执行会话，取消后已经接管的工作照常完成。
- 启用工作区群绑定后，在已登记的原话题发送 `/hub-timer list`，无需 @ Bot，可查看当前位置有权管理的提醒编号、状态和触发时间。用 `/hub-timer pause <提醒编号>`、`/hub-timer resume <提醒编号>` 或 `/hub-timer cancel <提醒编号>` 管理。已授权的原私聊也可发送这些命令。
- 没有飞书来源的本机及旧提醒，默认可从本机会话或认证面板管理，飞书没有管理权限。要从飞书管理，先用目标账号在目标聊天和话题给官方 IM 机器人发送一条普通消息。再在面板展开该提醒的「飞书管理权限」，核对账号、机器人、聊天和话题并确认绑定。
- 绑定后，只有该身份在选定位置发送的新普通消息能暂停、恢复或取消这条提醒。引用和转发内容不能授权操作。面板可撤销或更换绑定，旧消息不会因重新绑定恢复权限。绑定和操作记录保存在该提醒中，不改变原通知或问答目标。
- 如果一次合并投递中含绑定前的消息，本次飞书管理操作会被拒绝。等队列处理后，另发一条普通消息。经 L2 负责人处理时也会核对来源；本机会话仍可直接管理。
- 负责人会话确实丢失时，系统保留原投递请求号，在新实例的首条消息中加载当前任务、原待答期限、执行会话和汇报索引。当前负责人可用 `read_owner_fact` 按页浏览和按 ID 查详情。
- 后台执行会话用 `report_background` 记录结果、失败或明确的静默原因。面板的后台运行记录可按来源、通知状态筛选并进入关联工单。发送成功表示通道已经接受消息。
- 普通后台成果按同一飞书聊天或 GitHub 条目共享发送窗口，默认 60 秒。可在插件配置中设 `notifications.windowMs`。首条可立即发送，窗口内等待的不同任务逐项保留。按消息中的通知编号打开运行记录可查完整索引。问答、失败和用户明确约定的提醒独立投递。
- 只有用户明确操作才更换负责人。在面板选择「更换负责人」后可等旧会话空闲，也可明确请求停止旧处理再接管。飞书使用 `/hub-switch wait <负责人ID>` 或 `/hub-switch stop <负责人ID>`，用 `/hub-switch status <负责人ID>` 查看状态。
- 飞书用 `/hub-switch cancel <操作编号> <负责人ID>` 取消等待，用 `/hub-switch retry-archive <操作编号> <负责人ID>` 重试归档。新会话收到事实清单后才接管。归档失败时仍由新会话服务，原会话可查。
- 已登记的群话题只管理本工作区负责人。授权操作者发送命令时无需 @ Bot，进度回到发起话题。
- 负责人卡片中的「交接摘要」会显示原会话和摘录的事件截止点。可先生成、预览、编辑和确认，再选择「携摘要更换」。摘要用于补充旧讨论背景。新会话始终加载当前事实清单。
- 飞书私聊可用 `/hub-switch summary <负责人ID>` 生成草稿。回执显示编号和版本。所有后续命令以 `/hub-switch` 开头，可用 `preview <草稿编号> <页码>`、`edit-summary <草稿编号> <版本> <新正文>`、`confirm-summary <草稿编号> <版本>` 或 `discard-summary <草稿编号> <版本>`。确认后用 `wait-summary` 或 `stop-summary` 加草稿编号和确认版本发起更换。只有发起该草稿的账号在原私聊中可以操作。
- 原待答保留请求编号和截止时间。等待旧会话空闲时，必要答复仍交当前负责人。准备期间保存的决定由更换结果决定接收方。原生任务会话的待答继续交给原会话，已确认动作的目标仍按原请求核对。
- 绑定任务的执行会话可通过 `ask_user` 提问。面板按请求编号接受回复或确认，飞书从原聊天和原发送者接收 `/hub-answer <requestId> answer <回复>`，确认用 `approve` 或 `reject`。问题默认有效 24 小时，宿主可配置 `deferred.ttlMs` 及 `deferred.ttlByAction`。
- 专题提问会在原 L2 显示请求编号。可在当前 L2 主会话或原专题单独输入 `答复 <请求编号>：<回复内容>`。专题空闲后，系统会在原会话继续该事项。专题类型确认仍需在认证面板处理。
- 飞书发起的原生分析默认在 DSH 留下待答问题。需要在原话题提问时，在原执行会话单独发送 `飞书提问 <工单编号> <公开问题>`，只填写可在该群公开的单行文字。收到问题后，可在已登记的原话题不带 @ 发送对应的 `/hub-answer` 命令。
- 负责人提问由其当前实例接续，执行会话提问由原会话接续。危险动作使用确认时保存的目标，目标失效时须重新发起确认。面板显示答复待投递、已接管或失败。
- 从总览的负责人卡片进入工作区，可集中处理待答、验收报告、更换、提醒与后台运行。工作区按稳定负责人 ID 查询，接管后继续在同一处查看已保存的工单与结果。

## 历史负责人和 scratch 回收（#70）

- 新任务只分配给手动登记的工作区负责人。旧 `repo`、`dir` 和 `scratch` 记录及其原工单保留，不自动迁移；安装版 GitHub 接收不再给旧仓库负责人分派新事件。
- **回收触发**：票进入终态（done=验收通过 / failed=终止）即做回收判定——Router 终态转移即时触发，1s tick 的 sweep 兜底不经 Router 的终止（report-failure、github 源头终止）。
- **回收安全**：仅当该 scratch owner 名下无进行中/待确认票时才回收；dir/repo 负责人永不回收；回收失败不阻断任务完成（warn + 下轮重试）。
- **回收动作（落审计）**：先抓目录内容清单（截断至 50 项+总数）→ 删目录 → 注册表行转 `recycled`（行与 sessionId 保留，**会话历史保留可查**）→ 审计行经 outbox 送达 chief（统一出口）。
- **产物带出**：L2 报告必须列目录内容清单（persona 纪律）；产物发到飞书/复制到持久目录/写入产出物清单随报告提交；未带出的随目录删除。
- dev 实证探针：`POST owners {kind,cwd?,workspace?}` 注册动态负责人（scratch 自动分配目录）。

## 可靠性与并发（#72）

- **执行槽**：同 owner 并发 working 任务上限 `config.concurrency.slotsPerOwner`（默认 3，正整数可配，未知键拒绝）。槽只对 **working** 计数——交还给人（person/answer、person/confirm、person/review）立即释放，blocked/failed/done 同样释放。已有后台任务与人的新任务同规则占槽（显式请求豁免的是确认流程，不是槽位）。
- **queued 排队**：槽满时新票照样先存（trigger + ticket + **held** 注入行，先存后做不丢），票转 排队中 阶段；held 行对投递扫描不可见。槽空出后由 1s tick 按 **createdAt FIFO** 提升最旧票（queued→working）并释放其注入行——提升即投递，同一脉搏完成。提升在转移之后才放行注入行，崩溃只落在可修复侧（working 票配 held 行，下一 tick 崩修释放），永不超额准入。
- **人的专用槽**：既有票的跟进消息永不排队——对 queued 票的人为跟进立即提升它（绕过槽上限，queued→working），held 行按序先投、跟进注入紧随其后；RELEASABLE 等待态照旧由人的消息直接释放。
- **多入口串行化**：L1 工具 / devApi / 飞书（经 L1）/ GitHub 轮询四条入口的 routeToOwner 全部经 **per-owner promise 链**串行——槽账本的读-判-写不会与同 owner 的并行调用交错；tick 的提升脉搏也挂在同一链上。SQLite（node:sqlite）语句级同步单写者，链保证的是跨语句决策的原子性。
- **模型限流/预算耗尽**：属 DSH 运行时行为——运行时按同 requestId 续跑/重试，任务票不转 failed（自动反馈永不恢复暂停的工作）；插件不感知也不干预。
- 实证：`docs/evidence-task-10.md`（槽矩阵/FIFO 提升/专用槽/多入口串行/pause 跨重启/先存后做全链审计）。

## Web 面板：三问与设置页（#73）

- **打开**：devApi 开启时（dev 实例）浏览器访问 `http://<host>:<port>/hub-bot/panel?token=<devApi.token>`。面板是 `panel/` 下的**静态 HTML+JS**——无构建链、不依赖 DSH 内部；token 存 sessionStorage，所有数据经 `x-hub-bot-token` 头走 `/hub-bot/api/*`（401 自动弹回 token 输入页）。静态壳 loopback-only、不携带任何数据。
- **三问视图**（默认页）：**有需要我的吗**（person/confirm 票直接给 确认/拒绝 按钮，person/answer 与 blocked/failed 列出待办，安静默认）；**什么状态**（票按阶段分组、组头计数 = 列表长度，stageText 朗读票面原值）；**结果在哪**（等您验收票的报告四段 + 负责人目录清单）。每票详情折叠授权记录 / Trigger / Assignment 时间线 / 内部 id（一概念一位置）。
- **确认裁决**：person/confirm 票的一键 confirm/reject 与 `POST /route resolution` 同一条状态机路径（fork 由代码执行、票面记 confirmOutcome）；面板按钮带二次确认（破坏性动作需确认）。验收动作暂留给 L1 聊天裁决，面板只读呈现。
- **设置页**：可配置官方 IM 来源、GitHub 检查、并发槽和工作区仓库绑定。仓库目录和确认过的 GitHub 身份保存在现有负责人注册表。普通设置保存在 `stateDir/hub-bot.settings.json`，插件不编辑 profile。
- **系统健康**：飞书凭据/连接、GitHub 轮询错误、outbox 失败与系统级问题计数、正在退避重试的投递（模型等待的可见信号）——健康时该条不占空间（安静默认）。
- **API**：`GET /overview`（三问数据：票+负责人注册表+健康）、`GET|POST /settings`、`POST /tickets/resolve`。`GET /settings` 返回有效值 = profile ⊕ overlay，标注飞书凭据状态等活 Source 信息。
- 实证：`docs/evidence-task-11.md`（面板服务与 token 门禁、设置写回即时生效+重启回放、确认/拒绝裁决、三问真实数据）。

## 危险命令黑名单（spec「Policy」安全兜底，#73 补足）

- **为什么**：经插件注入链路的会话**无人值守执行命令、不弹审批**（对齐 superagent Executor——远程场景下审批即失效），所以安全兜底 = 渠道侧授权（飞书可用范围 / GitHub loginAllowlist）+ 授权记录可追溯 + **危险命令黑名单**。
- **命中即挂起**：任何注入路径（L1 路由、追问、GitHub/飞书自动入口、L2 的 `inject_session`）的消息文本先做黑名单匹配（大小写不敏感子串）。命中 → **不注入**，票转「等您确认」（先存后做：原文、命中模式、目标存入票面 `pendingConfirm.action`），面板三问页给出确认文本（指明模式与风险）。
- **确认才放行**：用户在面板确认（`POST /tickets/resolve` confirm）后，按票面存储的原文原样注入（携授权记录，注明「已经用户确认放行」）；拒绝 → 票转被卡住且永不注入。与 fork 确认同一条状态机路径（票面记 confirmOutcome）；24 小时未确认由清扫自动取消。
- **清单可配**：`security.dangerousPatterns`（字符串数组，默认含 `rm -rf` / `sudo` / `git push --force` / `mkfs` / `dd of=/dev` / `chmod -R 777` 等级别模式），面板设置页可编辑（每行一个模式，写回即时生效 + 0600 落盘 + 重启回放）；留空 = 显式关闭兜底。
- 实证：`docs/evidence-task-13.md`（路由/GitHub 入口命中挂起→确认放行/拒绝阻断、名单热更新即时生效、设置校验 400）。

## 已知限制

- `sessionController.prompt()` 注入的消息 source.kind 为 "user"，与人手输入不可区分；Source/Trigger 层需按 superagent AgentDelivery 模式打插件自有 source 标记（幂等 requestId 已由插件生成 `hub-bot-<uuid>`，路由注入为 `hub-bot-route-<uuid>`）。
- 会话的 permission/sandbox 记录显示 `danger-full-access`（dev profile 默认值）；负责人的只读保证来自 **preset 工具面**（无写/执行工具可调用），不来自会话沙箱模式。收紧沙箱 preset 属 profile 配置，不在本插件范围。
- 插件配置校验为手写 resolveConfig，未引 schemastery——零运行时依赖的取舍；后续若接 DSH 设置 UI 再评估。
- 危险命令黑名单是**大小写不敏感子串匹配**的启发式兜底：减少误操作与明显危险注入，不能防御刻意混淆（base64/变量拼接等）；真正的边界仍是渠道侧授权 + preset 工具面 + 用户确认裁决。
- 被删重建依赖"注入失败"这一信号：`session "<id>" not found` 与 `ApiSessionNotFound` 之外的删除表现（如静默丢弃）不会被识别为重建触发。
- **旧负责人会话**：注册表保留近期历史绑定。未记录在注册表里的旧负责人也可通过 DSH 保存的负责人 preset 识别。清单和内容搜索均标记这些会话的角色。
