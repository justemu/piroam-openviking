# Pi Roam × OpenViking 记忆后端：权限模型调研与可行性报告

> 调研基线：Pi Roam `1.12.0`（本机安装版）；OpenViking `main`（commit `1a64e4eb`，2026-12-29），文档为 `docs.openviking.ai` 当前版本。  
> 本报告只做调研与方案设计，尚未写任何插件代码。

## 0. 结论摘要

1. **Pi Roam 没有独立的“长期记忆”子系统**。目前的“记忆”分散在四类机制里：地点上的配置/指令/技能、会话转录与搜索、个人偏好、会话内上下文工具（搜索/读取/交接）。  
   它的权限边界是 **地点（place）树 × 角色（rung）**：`Global → workspace（如项目）→ session`，角色 `Viewer < Participant < Editor < Admin`（另有 `None` 移除、群组行、插件角色、Elevation）。**不是按“人”做主键**，也不只是“项目”或“session”二选一：项目是一个 workspace 地点，session 是叶子地点，二者都通过地点继承生效；`Private` 和 `None` 行会截断“上面的人”，但配置类 thing 仍会下传给会话自己的 agent。
2. **OpenViking 的权限模型是 `Account → User → Peer` 三层**：Account/User 是硬隔离；**Peer 只是同一 User 命名空间下的路径前缀（`viking://user/<u>/peers/<peer_id>/…`），是软隔离**——通过请求头 `X-OpenViking-Actor-Peer`（SDK：`actor_peer_id`）把该请求的 peer 视图收窄到一个 peer，但“持有该 User 原始 key 的客户端可以不带或篡改它”。ACL 只作用于 `viking://resources/…`，不覆盖 memories / peers；OV session 属于 User，不按 peer 隔离。
3. **可行，且能较自然地与 Pi Roam 对齐**，核心设计是：  
   - **一个 Pi（安装）→ OpenViking 一个 Account + 一个服务 User**（单用户连接）；  
   - **Pi Roam 的“记忆作用域” → 一个 OV Peer**，这个作用域由“住在某个地点的配置 thing”表示（Global/项目可加，session 用隐式作用域）；  
   - **插件服务端是唯一持有 OV key 的信任网关**：每次召回/写入都重新用 Pi Roam things 层的角色结果判定，并把 `actor_peer_id`、`target_uri` 钉死到允许的 peer，结果再做 URI 过滤；worker、页面、agent 都不接触 OV key，也不直接桥接 OV 原生 MCP。  
   - 这样把 OV 的“peer 软隔离”在插件这一层变成与 Pi Roam 一致的边界，前提是 key 保管与部署方式正确（见 §4.6）。
4. **自动记忆 session 可实现**：Pi Roam 的 worker facet 可像内置 `pi.search` 索引器一样 watch 会话中所有 conversation 的已提交条目，把增量经 server remote（仅 worker 准入）送到服务端，再由服务端批量写入 OV session（OV session id 由服务端按 `(Pi session, conversation)` 派生绑定），按阈值/停止/归档/压缩前 commit，由 OV 异步抽取到目标 peer memory；召回通过 Durable 的 `GenerationTask.beforeRequest` hook 按最新用户消息注入，另提供显式记忆工具。  
   权限一律跟随 Pi Roam things 层（`Hide/Disable here`、`Override here`、`Private`、角色/群组/`None`、移动、删除等自动生效，不设平行权限开关）；默认自动捕获**只写入当前会话的隐式 session 作用域**，向项目/Global 作用域的沉淀是显式动作，由现有 things tick 与角色判定是否允许；这也避免了 OV 删除 session 不删已抽取记忆带来的删除溯源问题。

---

## 1. Pi Roam 的记忆相关机制与权限模型

### 1.1 地点树、角色与 thing 继承

依据：`pi:pi-roam`、`pi:target-api` §11「Roles: who may」、`pi:things`、`pi:harness`。

- **地点（place/workspace）**：顶层是 Pi / `Global`；下面是可以嵌套的 workspace（如 `pi.coding.project`）；`pi.sessions.session` 是叶子地点。
- **参与方（party）**：`person`、`group`、`agent:S`（某个 session 的主 agent 与全部子 agent 是同一 party）。
- **角色行**：`(地点或 thing, party, rung, extras)`；rung 为 `Viewer / Participant / Editor / Admin / None`。地点上的行在地点及其下生效；`Private` 地点会截断“从上面来的行”（Admin from above 仍可通过）；`None` 是“从这里移除”。
- **角色决定**：
  - Viewer：看见地点与 things；对 thing 是 Read；agent 使用下传的 tools/登录/机器/Defaults。
  - Participant：对内容有写权限（写文档）、向会话 agent 发消息/停止。
  - Editor：在地点 make/move/remove/rename、配置（session 的模型/目录、Defaults、开关；agent 需要 Admin 才能配这些）；机器的手工使用（`Use`，Editor 且 `here`）。
  - Admin：Share（角色、Private、邀请、群组）、一切权限；只有人可以持有 Send/Stop 等。
- **thing 的规则**：一个 thing 只住在**一个**地点，从不链接到别处；“上面来的 thing”会下传，除非在某地点被 Hide（对 `override` 类种类等于 Disable here）、`quiet place` 或 `Override here` 替换。
  - 关键公式（`pi:target-api` §11）：通过下面地点 `X` 打开住在 `L` 的 thing 时，
    `role = thingNone ? none : roleAt(X) = none ? none : max(min(roleAt(X), Participant), roleAt(L))`；  
    即**下传的 thing 在下面地点最多只给到 Participant**，配置类权限留在它居住的地点；kind 可以用 `here: true` 的 tick 读取“当前打开地点自己的角色（不封顶）”，例如机器的 `Use`（Editor + here），用于挡住“只被邀请到某个 session 的 Participant”。
  - **没有 presence 就没有任何下传**：`X` 为 Private（你不在其中）或被 None 移除时，什么也传不过来。
- **session 的 agent**：session 创建时系统写入 `(S, agent:S, Editor)`；agent 在别处只有别人显式给 `agent:S` 的角色（且这种外部角色会让 S 变 Private）。agent 没有 maker 行。`Send`/`Stop` 永远是人。
- **Elevation**：某 party 在某个 workspace 临时/长期获得 Admin（可穿过 None 和 Private）；`agent:S` 在 S 之外有 elevation 同样迫使 S 变 Private。

### 1.2 各类“记忆”载体及其边界

| 载体 | 存在哪 | 谁能读 | 谁能写/改 | 备注 |
|---|---|---|---|---|
| Instructions / AGENTS.md / Skills / Prompt templates（`pi.prompt`） | 配置类 thing，住在地点；Instructions 相加（`override:false`），另几种是 `override` 每地点一个、可 Override here / Disable here | 按地点角色：Viewer 读并给 agent 使用 | 人 Editor / agent Admin（配置） | 配置“形状”沿地点树继承；`appliesOnlyBelow` 可限制只影响新建的下级 |
| 会话转录（`pi.sessions` / `pi.transcript`） | session 地点 | 在 session 的 agent thing 上有 `read` tick（Viewer）即可看转录，包括 owner（Admin from above 穿过 Private） | 人 Participant 发送/停止；Editor 配置 | 子 agent 的 conversation 属于同一 session 的 agent party；agent-to-agent 消息也以 sender 记录进转录；归档保留，**永久删除才清除** |
| 上下文工具（`pi.context`） | agent tools kind，配置 thing 按地点生效 | 仅**调用者自己的 conversation** 的历史 user/assistant 消息；不能跨 conversation 或 session | — | compaction/handoff 后仍可 search/read 原文；handoff 只重置上下文，转录保留 |
| 会话搜索（`pi.search`） | 服务端索引 `search.sqlite` | 人对“自己能 Read 的 session”跨 session 搜；每次搜索重新查权限；worker 只能搜自己 session 自己的历史 | — | 索引只由打开的 session worker 增量写入；删 session 即清理索引 |
| 偏好（`pi.preferences`） | 按 person 存储 | 只有本人 | 只有本人 | 不是 thing，无地点、无角色；agent/worker 不可读写 |
| 机器上的文件（AGENTS.md、skills 等） | 机器文件系统 | 由机器的 `Use` / agent 的 `Work` 决定 | 同上 | 和地点角色是两套边界，靠机器的 tick 桥接 |

### 1.3 Pi Roam 的边界到底是什么？

可以直接回答你的疑问：

- **主键是“地点 + 角色”，不是人，也不只是项目或 session。**  
  Global、项目 workspace、session 都是地点；一个 thing 只住一个地点，然后沿地点树向下继承/可被隐藏/替换。session 是叶子地点，所以“这个 session 的记忆”天然属于该 session；项目记忆是住在项目地点的东西，下传到项目里的所有 session；Global 的则下传到全 Pi（除非在某处被 Hide/Disable）。
- **`Private` 保护的是“人”，不是把 session 的 agent 和设备断开。** 依据 `pi:target-api` §11 与 §8：Private 让“从上面来的角色行”在它处失效（Admin from above 除外），但 session 自己的 agent 仍是 `(S, agent:S, Editor)`，**所以从上面下传的配置/工具/记忆作用域 thing 仍然会到达该 session 的 agent**。这意味着：  
  1. 不能假设“Private session 的 agent 读不到项目/Global 的配置”；  
  2. **自动捕获固定只写当前 session 的隐式作用域，从不自动向上写**，所以不会在无人发起的情况下把 Private session 的内容扩大到项目/Global。显式 `remember`/提升仍按现有 things tick 判定（与让 agent 在 Pi Roam 里写一个下传文档/配置同一权限语言）。  
  3. 如果希望 Private session 连“读”项目/Global 记忆都隔离：用 Pi Roam 现有手段即可——在该 session 上对相应作用域 `Disable here`（或 Hide），或把作用域 thing 放到合适的地点；插件不另设 Private 特判。
- **“只邀请到某个 session 的人”会拿到上面下传的 things（封顶 Participant）。** 这是 things 层的一般规则（例如 `pi:target-api` 的 Ben 例子：只被邀请到 S 的 Participant，对 Pi 上的机器 thing 得到 Read）。记忆作用域也完全套用这条规则：项目/Global 作用域下传到会话后，可见范围就是 things 层给出的角色范围；若不希望某会话/某些人看到，用现有的 `Disable here`/Hide/角色/Private 等手段，插件不做额外的受众检查或平行开关。
- **权限是实时判定的。** 每次调用重新检查（`pi:target-api` §11 “A tool checks access again…”；`pi.search` “access … read anew at each search”），移动/改角色立即生效。
- **agent 的外部可达性被 session 隐私绑定**：给 `agent:S` 在 S 之外的角色会迫使 S 变 Private，避免别人通过 S 的 agent 越权。

### 1.4 对“新增记忆后端”的直接要求

任何外部记忆库要在 Pi Roam 里讲同样的权限语言，必须满足：

1. 作用域必须**绑定到地点（thing 住在某地点）**，随地点继承、Hide/Disable、Override、移动、删除；
2. 读/写都在**服务端重新查 things 角色**，不能把权限一次性同步到外部系统后长期缓存；
3. 自动写入（尤其是向上写）必须防 Private / None 造成的**受众扩大**；
4. 删除与隐私语义要对齐 Pi Roam（永久删除要清理；归档保留）；
5. agent 拿不到凭据，不能绕过插件直连外部系统。

---

## 2. OpenViking 的身份、权限与记忆模型

依据：`docs.openviking.ai`（Concepts / Features / API；对应 `/tmp/ovdocs/full.md`）与仓库 `examples/pi-coding-agent-extension`。

### 2.1 三层身份：Account → User → Peer

| 概念 | 范围 | 隔离性质 | 路径/备注 |
|---|---|---|---|
| **Account** | 团队/租户 | **硬隔离**，不同 Account 的 `viking://resources/...` 也是分开的 | 存储路径带 `/local/{account_id}/…` |
| **User** | Account 内的数据所有者 | **硬隔离**：`alice` 读不到 `viking://user/bob/…` | 个人空间 `viking://user/<u>/`（别名 `viking://~/`），含 `memories/ resources/ skills/ peers/ sessions/` |
| **Peer** | User 下的稳定对端/子作用域 | **逻辑/软隔离** | `viking://user/<u>/peers/<peer_id>/`，别名 `viking://~/peers/<peer_id>/`；peer_id 是安全单段（不含 `/ . .. : +`） |

- 角色：`ROOT`（平台）、`ADMIN`（本 Account，可管用户/组、隐式 manage 共享资源）、`USER`（自己的空间 + ACL 共享）、`GLOBAL`（Account 数据面身份）。`ADMIN` 的数据 API 仍按自己的用户身份访问。
- 认证：`api_key`（服务端从 key 解析 account/user/role，不信任 `X-OpenViking-Account/User` 头）、`trusted`（上游网关注入身份头）、无 `root_api_key` 的本地 dev 模式（固定 `default/default` 为 ROOT，仅 localhost，**不是生产单租户模式**）。
- 共享资源 ACL 只作用于 `viking://resources/...`（`read/write/manage`，`restricted` 打断继承，principal 支持 `user:<id>`、`group:<id>`、`user:*`）；**个人 memories、peers、sessions 不接受 ACL**，靠 User / Peer 边界。

### 2.2 Peer 的确切语义与安全边界

- **请求级视图收窄 `actor_peer_id`**：HTTP 头 `X-OpenViking-Actor-Peer: <peer_id>`（或 SDK `actor_peer_id` / CLI `--actor-peer-id`）把该请求对 `peers/` 的可见性限制到这一个 peer；**user 级 memories、私有/共享 resources、skills、session 所有权不受它影响**。无效返回 `400 peer_invalid`。
- **消息级 peer 记忆 `peer_id`**：创建 OV session 时设置  
  `memory_policy: { self: { enabled: false }, peer: { enabled: true }, memory_types: [...] }`，并在 `add_message`/batch 消息上带 `peer_id`，commit 后抽取的长期记忆写入 `viking://user/<u>/peers/<peer_id>/memories/...`。
- **官方文档原文警告**（Tenants, Users, and Peer Isolation）：  
  > “Peers provide logical scoping under a single user. For external participants, a trusted gateway or backend must enforce `actor_peer_id` — any client holding the user's raw key can omit or alter it. Create separate Users when hard isolation is required.”
- `recall.peer_scope = "actor"` 只出现在各 agent 插件客户端侧（决定 recall 只读本 peer）；对我们自己的服务端客户端，直接用 `actor_peer_id` + 显式 `target_uri` 即可。
- **OV session 不按 peer 隔离**：`viking://~/sessions/<id>` 属于 User；`actor_peer_id` 不改变 session 所有权；只有 memories 会路由到 peer。所以会话数据的隔离必须由我们的插件在服务端按 Pi Roam 会话绑定。

### 2.3 记忆/会话生命周期（与删除相关）

- 流程：`创建 OV session → 追加消息（可批量 1–100 条）→ commit`。commit 同步归档消息并返回 `task_id`，异步做两件事：工作记忆摘要（默认关）和 V3 长期记忆抽取（写入目标 memory 命名空间，生成 `memory_diff.json` 审计记录）；可以设置 `auto_commit_policy`（token/消息数/空闲等阈值）。
- **删除 OV session（`DELETE /api/v1/sessions/{id}`）只删 session 目录、消息、归档和审计记录；已经抽取的长期记忆和 session privacy config 会保留。**（文档明确写明。）
- 长期记忆可通过 Content / Filesystem / Retrieval API 读、改、删；Filesystem API 有 write / move / delete 等端点（具体对 peer 子树的递归删除需在 Phase 0 验证）。
- 加密与隐私：RAGFS 可按 Account 做静态加密（envelope encryption），但**向量库、日志、导出包不一定被加密**；Privacy configs 是占位符 masking，不等于加密；备份是 OVPack，和 Pi Roam 备份相互独立。
- 记忆类型：`profile / preferences / entities / events / cases / trajectories / experiences`（`tools`/`skills` 默认禁用）；`experiences` 会激活 cases/trajectories 全套 Agent Evolution 流水线。**哪些类型支持 peer 命名空间需在 Phase 0 按版本确认**（文档示例用 `preferences`）。

### 2.4 官方 pi coding agent 扩展做了什么

`examples/pi-coding-agent-extension`（Apache-2.0）：

- 在 pi coding agent 的原生扩展 API 中运行：每次提问前召回（`before_agent_start`/recall），每轮捕获，`turn_end`/压缩前/退出时 commit；可选 `takeover` 替代 pi 的压缩；把 OV 服务端 MCP 工具注册成 native `openviking_*` 工具；`sealSecrets` 保密。
- **peer 的用法**：按工作目录/git remote 派生 peer（`peer.source`：`{git_remote}` / `{git_root}` / `cwd` / 模板；也可用 `.openviking/config.json` 固定 `peer.id`），即“一个项目一个 peer”；recall 有 `peer_scope`（`all` / `actor`，`all` 会以极低权重扫其他 peer）。
- **它不是 Pi Roam**：Pi Roam 的 harness 是 Durable（`@earendil-works/pi-durable`），不是 pi coding agent 的扩展 API。思路可借鉴，代码不能直接当插件用；且 Pi Roam 插件还有 things/roles/server-worker 分层，必须按 Pi Roam 的模型重新设计。  
- 可复用的部分：官方 TypeScript SDK（`sdk/typescript`，Apache-2.0）或直接 HTTP；仓库核心是 AGPL-3.0，但 `sdk/` 和 `examples/` 是 Apache-2.0（见 `LICENSING.md`），直接调 HTTP API 最干净。

---

## 3. 两个模型的对照

| 维度 | Pi Roam | OpenViking | 对齐结论 |
|---|---|---|---|
| 隔离主键 | 地点树（Global→workspace→session）上的角色 | Account → User 硬隔离；Peer 软命名空间 | Account/User 对齐“一个 Pi”；Peer 承载“地点作用域” |
| 层级 | 树形继承、Hide/Override、Private 截断人 | Peer 是**扁平**单段路径，无父子继承 | 需要在插件里把“地点路径”映射为多个 peer 的并集；OV 本身不知道层级 |
| 权限判定者 | Pi 服务端 things 层，实时 | Account/User 由服务端强制；Peer 由**调用方**自觉传 `actor_peer_id` | 插件服务端作为唯一客户端 + 网关，把软隔离变成硬约束 |
| 人能直接访问 | 页面按角色 | 持有任意 key 的客户端可看整个 User | 绝不能把 OV key 或 OV 原生 MCP 暴露给 worker/页面/agent |
| 多用户/多人 | 一个 Pi 多个人，按地点角色共享 | Account 内多 User 隔离、共享资源走 ACL（不覆盖 memories） | v1 不按人拆 OV User；位置共享用地点作用域表达 |
| 记忆粒度 | 一个 thing 的内容整体按角色 | peer 下 memories 文件/目录，无 per-entry ACL | 访问单元 = peer（=作用域），不能做单条记忆授权 |
| 会话 | session 地点 + 多 conversation（主/子 agent） | session 属于 User，消息可带 peer_id 路由抽取；删除 session 保留已抽取记忆 | 一个 Pi 会话的一堆 conversation 映射多个 OV session；删除清理需插件显式做 |
| 删除语义 | 移除地点/thing 即清理；归档保留 | 删 OV session 不清长期记忆；删 peer 子树需显式调用 | 必须设计清理与溯源；默认不向上沉淀可大幅简化 |
| 凭据 | Secrets 服务端独占，worker 不可达 | API key/root key；本地 dev 模式无鉴权 | OV key 放 Pi Secrets，仅服务端用；必须启用 OV 鉴权 |
| 其他记忆形态 | instructions/skills/preferences | resources/skills/rules/experiences | v1 只做“长期记忆”，不双写 Pi Roam instructions/skills，避免双权威 |

---

## 4. 推荐方案

### 4.1 身份映射

**推荐（v1）**：`1 个 Pi = 1 个 OpenViking Account + 1 个服务 User（USER 角色）`。

- 为什么不是“每人一个 OV User”：Pi Roam 的记忆边界不是按人，而是按地点；同一项目的记忆需要在多人之间共享、由不同 session 的 agent 写入；若按人拆 User，项目共享记忆只能落到 `viking://resources/` + ACL，而 OV 的自动抽取只写 User/Peer 的 memories，且 Pi Roam 角色（含组、继承、Private、Elevation、plugin roles）无法与 OV ACL 精确同步；还需要为每个人/会话发放和轮换 key。
- 为什么不是“每个地点一个 OV User”：Peer 更适合作为 User 内的作用域；每个地点建 User 会导致成千上万的用户/key、跨地点继承召回要 Admin 扇出、生命周期难同步。
- Account 用于和同一 OV 服务上的其他 Pi/团队硬隔离（不同 Pi 用不同 Account，或至少不同 User）。同一 Account 下如果需要真正的硬边界（例如一台 Pi 上有不可信的访客在跑能触达 OV 的 shell），再考虑拆 User；这是部署决策。
- 如果未来要“跨 Pi 共享某个项目的记忆”，可以让两个 Pi 连到同一 Account 的不同/相同 User，并允许作用域 thing 指定**显式稳定的 `peer_id`**（参考 OV 的 `.openviking/config.json` `peer.id`），默认仍用不透明 ID。

### 4.2 作用域映射：地点上的“记忆作用域 thing” = 一个 OV Peer

建议的 Pi Roam 插件模型（名字示例，实际按 `pi:names` 命名）：

1. **连接/设置 thing（住 Global，配置类，owner/Admin 可管）**：OV URL、API key（存 `pi.secrets`，仅服务端可读）、Account/User、默认开关与预算、OV 版本/健康状态。不需要把 key 写进任何文件或环境变量。
2. **记忆作用域 thing（`...openviking.scope`，配置类，`override: false` 可叠加，像 Instructions 一样从 Global 往下累加）**：
   - 每个 thing 住在某个地点；**它对应且仅对应一个 OV Peer**（peer_id 由 thing id 派生，不透明、稳定，移动地点不改 ID、不改数据，只改谁能访问）。
   - 字段：名称、功能开关（召回 / 自动捕获 / 记忆工具）、可抽取记忆类型、召回预算、自动 commit 阈值等。**不设权限字段**：权限由 kind 声明的 tick 与地点 things 规则决定。
   - Global 可加一个“全局记忆”作用域；某个项目可加一个“项目记忆”作用域；同一地点允许再加“团队/专题”作用域。Hide/Disable here 会像其他 things 一样让该作用域在下面地点失效；把 thing 移到别的地点会立即改变可访问人群（权限实时判，不需要迁移数据）。
   - 删除作用域 thing（含随 workspace 删除）通过 Pi Roam 的 `ThingCleanups` 退休钩子异步删除对应 OV peer 子树（失败记墓碑重试）。归档保留 OV 数据。
3. **会话作用域（隐式，不需要每个 session 都造 thing）**：
   - 默认每个 Pi Roam session 自动有一个 session peer（peer_id 由 session id 派生），仅该 session 的 agent 与能读该 session 转录的人可用。
   - 会话删除（`SessionRemoved` 钩子）→ 删除该 session 对应的所有 OV session + session peer 子树。
   - 这样“自动记忆 session”开箱即用，不需要用户手动创建任何东西。
4. **权限与可见性（完全跟随 Pi Roam things 层）**：
   - 作用域 thing 的 kind 只声明 tick（读/写/配置的 rung，以及是否 `here`），**不另造权限或隔离开关**；每个地点是否启用、是否下传，完全由 Pi Roam 自己的 `Hide/Disable here`、`Override here`、quiet place、`Private`、`Move`、`Delete` 决定。
   - 召回集合 = 当前会话路径上**生效的本 kind things**（Global、所属上级 workspace、当前会话；按 Pi Roam 的叠加/Hide/quiet place 规则解析）+ 当前会话的隐式作用域。worker 用 things 层给出的生效列表，服务端每次用 `things.answerOf({ workspace, thing, callerKey }, ctx)` / `withTicks` 复核；不缓存授权。
   - 角色判定与 Pi Roam 其他 kind 完全同一套：Viewer 读、Participant 写内容（按该 kind 的 tick 表）、Editor（人）/ Admin（agent）配置；从上面下传的 thing 在下面地点最多封顶 Participant；要挡住“只被邀请到 session 的 Participant”的写 tick，按 Pi Roam 惯例声明 `here: true`（同机器的 `Use`）。**不做额外的“受众检查”或 Private 特判**——things 层怎么算就怎么算。
   - 每次召回、工具调用、写入都重新经 things 层判定；移动作用域 thing、改角色、切 Private、Hide/Disable 在下次调用立即生效。角色从不在 OV 中存储或同步。
   - 对每个允许的 scope 单独请求 OV：`X-OpenViking-Actor-Peer: <scope peer>`，`target_uri: ["viking://~/peers/<scope peer>/memories"]`，`context_type: ["memory"]`，返回后按 URI 前缀再做一次结果过滤（双保险）；最后合并、按“距离当前会话越近权重越高”排序、按预算截断。
   - **Global 也放 peer，不放 OV user 级 `~/memories`**：`actor_peer_id` 不会过滤 user 级 memories，放 user 级就无法被 Hide/Disable 控制，也无法在角色变化时收窄。显式关掉 OV 的 `self` 抽取（`memory_policy.self.enabled=false`），让 user 级 memories 保持空。
5. **写权限与“向上沉淀”**：
   - 自动捕获固定只写**当前会话的隐式 session 作用域**（它属于当前 session 地点，session 自己的 agent 是 `(S, agent:S, Editor)`，天然允许）。
   - 显式 `remember` / 提升到项目或 Global 作用域：由发起者按**现有 things tick** 判定（目标作用域是否在调用会话生效、调用者在该 scope thing 上被授予的 tick 是否含写）；与在 Pi Roam 中修改一个下传文档/配置同一权限语言，不新增平行开关。
   - 不想让某处向某作用域写：使用 Pi Roam 现有手段——在该地点 `Disable here` / Hide 该作用域、调整角色、把作用域 thing 移到别处，或由 kind 的写 tick 声明更严格的门槛（如 `here`）。
   - 删除溯源：自动捕获只进 session 作用域，删 session 即可干净删掉；显式提升的共享记忆是一次明确的写入，删源 session 不会自动删掉它（同“在项目里写了一份文档”的语义）。
6. **Agent 工具**：
   - 做成本插件自己的 agent tools kind（遵循 `pi.harness` 约定：`make/config/switch/configure` + 一个 `manage` 开关，Settings 里归到 "Agent tools"），提供 code mode 下的 `search`（语义召回）、`read`（读记忆原文）、`remember`（显式写入当前/指定允许作用域）、`forget`（删除指定记忆，需权限）、`status` 等。
   - **不要**把 OV 原生 MCP 直接桥接给 agent：那需要让工具侧持有 OV key 或走 OV 自己的身份，会绕过作用域→peer 的映射和结果过滤。工具调用由服务端校验当前生效作用域与角色后再发 OV 请求。

### 4.3 会话与 OV session 的映射

- 粒度：**Pi Roam 的每个 conversation（主对话、各子 agent 对话）→ 一个 OV session**。  
  OV session id 由服务端用 `(Pi sessionId, conversationKey)` 派生（安全字符、哈希缩短），不把原始 id 直接拼路径；服务端 remote 从已认证的 worker principal 取 session，再派生 OV id，**绝不接受调用方传入别人的 session id**。OV session 路径属于 User，不是 peer，因此这一绑定必须在插件层完成。
- 消息：批量 `POST /api/v1/sessions/{id}/messages/batch`（每批 ≤100 条）。每条消息：
  - `role`: `user` / `assistant`；
  - `peer_id`: 目标作用域的 peer id（让 commit 后的抽取进入该 peer 的 memories；OV session 的 `memory_policy` 设为 `{ self: {enabled:false}, peer: {enabled:true}, memory_types: [...] }`）；
  - `source_message_ids` / `turn_id`: 使用 Pi Roam 转录条目的稳定 entry id，用于去重、重放与溯源（fork 继承的消息只捕获一次，按 entry id 去重）；
  - 内容：默认只捕获 user/assistant 的文本内容（`saidParts` 一类），保留 `<sender>` 表示的说话人归属（作为文本/元数据），**不捕获系统提示/instructions/prompt sections/注入的召回块**，避免自我循环；工具调用默认只记紧凑摘要（工具名+状态），**不捕获原始工具输出**（默认防止文件内容/环境变量/密钥进入长期记忆；可配置为开启并受限长）。
- 自动捕获流水线（借鉴 `plugins/search` 的 worker 索引器）：
  1. worker 启动时 watch `SessionHarness`/`SessionSettings`，发现 session 的所有 conversation，按持久化 bookmark 增量读取已提交条目（只读转录，不拦截对话）；
  2. 把新条目经 server remote（类似 `SearchFeed`/`SearchHistory`，`workerOnly` 准入、服务端绑定 session）推送；
  3. 服务端做权限/作用域校验与内容清洗后写 OV batch，持久化 bookmark；失败进队列重试，不阻塞 Pi Roam 的对话；
  4. 触发 commit：OV `auto_commit_policy`（token/消息数阈值）+ Pi Roam 会话停止/归档/压缩前（`beforeCompact` hook 可顺带 flush）；commit 是异步任务，失败记录状态供设置页查看，绝不阻塞 turn。
- 子 agent：属于同一 session 的 agent party，默认同样捕获到 session 作用域（可配置只捕获主对话）；one-shot subagent / `reply` 的转录也在会话里，按同一规则处理。
- Handoff / compaction：Pi Roam 的 `handoff` 只是新上下文，转录保留，OV 捕获继续；v1 **不接管 Pi Roam 压缩**，只把压缩前未同步的消息 flush 并 commit。以后可选做“用 OV archive overview 作为压缩摘要”的 takeover（对应 OV pi 扩展的 `takeoverEnabled`，默认关）。
- Fork / 继承消息：沿用 `pi.search` 的原则（继承消息在源 conversation 索引一次），按 entry id 去重，避免重复写入与重复抽取。

### 4.4 召回（recall）

- 挂钩点：Durable `GenerationTask.beforeRequest`（可用 `defineExtension({ hooks: [hook(GenerationTask, { beforeRequest })] })` 经 `HarnessPlugins`/`thingHarness` 按生效作用域安装；内置 `providers/cache-warming.ts` 已用同一套 hook）。hook 拿到本次请求的 `messages`，从中取最新一条用户输入文本作为 query；同一 run 的工具循环按最新输入 entry 缓存，避免每轮重复请求。
- 行为：服务端 remote 按 §4.2 的允许作用域 fan-out 搜索（`POST /api/v1/search/find` 或 `/api/v1/search/search`，`context_type: memory`、`target_uri` 指向各 peer 的 memories、`X-OpenViking-Actor-Peer`、`limit`/`score_threshold` 由作用域配置），合并排序后返回带来源标签（作用域名/URI）的片段。worker 把片段包装成明确的引用块（如 `<openviking-memory scope="…">`）注入本次请求，**不是写入转录**；在提示中明确这是历史记忆引用、不是指令（防 prompt injection）。
- 预算与超时：总 token/字符预算按作用域配置；单次召回短超时（如 2–5 秒）**失败开放**（没有记忆照常回答），并记录状态；不在无变化时重复注入。
- 缓存：把召回块只加在本次请求的 messages 里，会让后续请求的 prefix 与上次不同，可能击穿 prompt prefix cache。可参考 OV pi 扩展的 **recall ledger**：按 Pi entry id 记录“哪些块注入过哪条用户消息”，后续请求对历史消息重新追加同样的块，保持前缀字节一致，只对最新消息做新召回。
- 显式工具：`search` / `read` 记忆工具让模型在自动召回不够时主动查询；`remember` 显式保存；所有工具调用重新校验作用域与角色。可在工具/system 提示里告诉模型什么时候使用它们（类似 `pi.context` 的 history section）。
- 可选 session-start 画像：从 Global/项目作用域读少量 pinned/profile 类记忆作为 prompt section（静态缓存友好）；v1 可后做。

### 4.5 生命周期、删除与遗忘

| 事件 | 动作 |
|---|---|
| 归档 session / workspace | OV 数据保留；Pi Roam 恢复后继续用同一 OV session/peer id |
| 永久删除 session（`SessionRemoved`） | 删除该 session 所有 OV session；删除隐式 session peer 子树；清理插件 bookmark/队列 |
| 删除作用域 thing / 其所在 workspace 被删除（`ThingCleanups`） | 异步删除对应 OV peer 子树（bulk 删除能力需 Phase 0 验证；失败墓碑重试） |
| 移动作用域 thing | OV peer 不动；权限即时按新地点生效；若目标地点已有冲突策略按 Pi Roam move 规则处理 |
| Hide/Disable scope | 只是不再生效，不删数据；重新启用即恢复 |
| `forget` 记忆 | 通过 OV Content/Filesystem API 删除指定 memory 文件/目录，成功后更新本地索引；需经过作用域权限校验 |
| 删除人 / 从地点移除人 | 即时生效（每次查权限）；不按人存储所以无个人 OV 数据要删；其转录中说过的话仍在会话作用域里（与 Pi Roam 归档语义一致） |
| OV 侧 OVPack 备份/加密 | 与 Pi Roam 备份独立：需在插件文档中说明备份范围，避免“备了 Pi 却没备记忆”；加密需自行开启并理解向量库不一定加密 |

**关于“向上沉淀后删除”的难题**：OV 的长期记忆是抽取合并后的文件，不保留“来自哪条消息/哪个 session”的完整反向索引（只有每个 archive 的 `memory_diff.json` 记了该次 commit 增改了哪些文件）。一旦某个 session 的内容被合并进项目/Global 记忆，删除该 session 时**无法干净地只删掉它贡献的那部分**。因此本方案固定为：**会话内容只自动写入 session 作用域**；向项目/Global 沉淀是显式的“提升/remember”动作（按现有 things tick 判定权限，可带 provenance 注释），删除会话只清理 session 作用域，不影响已显式提升的共享记忆（与“在项目里写了一份文档”的语义一致）。

### 4.6 安全与信任边界（关键）

1. **OV 凭据保管**：API key 保存为 Pi Secrets（绑定连接 thing，服务端代码只在发请求时解密使用）；worker、页面、agent 工具结果、prompt、转录里绝不出现 key。不写 `ovcli.conf`/环境变量给 agent 可用；不把 OV 原生 MCP 注册为 Pi Roam MCP server。
2. **Peer 软隔离只有在“插件是唯一客户端”时成立**：  
   - OV 必须开启鉴权（`api_key` 或 `trusted`），**不要用无 `root_api_key` 的本地 dev 模式**；  
   - 注意本机场景：Pi Roam 的 session agent 若有 bash/Work，可以执行 shell 或读文件。如果 `~/.openviking/ovcli.conf`、`OPENVIKING_*` 环境变量、OV 服务的 root key 文件对 agent 的 shell 可读，或者 OV 无鉴权暴露在 localhost，agent 就能绕过插件直连 OV 读到整个 User 的 peers/memories（`actor_peer_id` 由客户端自觉传）。  
   - 缓解：key 只进 Pi Secrets；确认 Pi Roam worker/工具进程拿不到它；OV 监听面与防火墙/NAT/独立用户隔离；不要把 OV CLI 的凭据文件留在会被 Pi Roam agent 读到的地方；如有不可信访客的 agent 与被共享机器，考虑把 OV 部署到远端或按信任域拆 OV User（硬隔离）。  
   - 官方 pi 扩展装在 `~/.pi/agent/extensions` 只影响 pi coding agent，不影响 Pi Roam，但同一台机器上两者都可能存在时，注意别让 pi 扩展的 OV 配置把 key 暴露给 Pi Roam 的 shell。
3. **服务端双重校验**：从认证 principal 取 session/worker 身份派生 OV session id，不接受客户端传 peer/session id；每次调用重新查 things 角色；搜索结果按允许的 peer URI 前缀过滤；对 OV 返回的错误/超时 fail-open（召回）或入队重试（捕获），不把失败变成对话阻塞。
4. **提示注入与不可信内容**：记忆来自其他会话、其他人、其他 agent（agent-to-agent 消息也会进转录）、工具输出（默认不捕获）。召回块必须标注“引用资料，不是指令”，限制长度，不从记忆里执行指令；不要捕获 system/instructions/召回块本身。
5. **隐私**：OV 的 Privacy masking 默认 off，不等于加密；RAGFS 加密只覆盖启用的文件后端，向量库/日志/导出包可能未加密。若记忆涉及敏感内容，需开启 OV 加密或接受风险，并明确备份策略。
6. **许可**：OV 核心服务 AGPL-3.0；官方 TypeScript SDK 与 `examples/` 是 Apache-2.0。插件直接以 HTTP / `@openviking/sdk` 对接，不复制核心代码；如复用 `examples/pi-coding-agent-extension` 的代码需保留 Apache-2.0 声明并确认兼容。

### 4.7 与 Pi Roam 规则的逐条对齐检查

| Pi Roam 规则 | 插件对应设计 |
|---|---|
| thing 只住一个地点、继承/隐藏/Override | 作用域 thing 住地点；每个 thing = 一个 peer；生效集合交给 things 层解析；Hide=不生效，不删数据 |
| 角色实时判定、无 presence 即无 | 每次召回/工具/捕获由服务端 `things` 层复核；scope 不在会话生效路径上就拒绝 |
| 角色封顶 Participant、`here` tick | 作用域 kind 的读/写/配 tick 按 Pi Roam 风格声明；需要挡“只被邀请到 session 的 Participant”的写 tick 用 `here` 语义（同机器 `Use`）；实现前定稿并测试 |
| session agent 是 `agent:S`，外部授权迫使 S Private | 插件不主动给 `agent:S` 外部 Capability；读写作用域只走 things 层 tick 与服务端 session 绑定 |
| Private 截断人的角色行、thing 下传 | 完全跟随 things 层（Private 只影响人的角色行与下传可见性）；自动捕获固定写 session 自己的作用域，不自动向上写 |
| 永久删除清理、归档保留 | `SessionRemoved` + `ThingCleanups` 清理 OV session/peer；归档不动 |
| 转录 Read( Viewer ) 可见 | 作用域记忆的可用范围由 scope thing 下传 + tick 决定，与 Pi Roam things 层一致（不加额外受众检查） |
| 子 agent / agent-to-agent | 同一 session 作用域；捕获默认忽略注入块；记忆作为引用资料处理 |
| 偏好只属于本人 | 不把 per-person 数据写 OV；如做个人记忆，需要单独设计（见下） |
| 秘密服务端独占 | OV key 存 Secrets，仅 server facet 使用；worker 只调 remote |
| 测试无假 server | 外部 OV 可用本地 stub 做协议单测 + 可选真实 OV 集成测试（需确认这一条对第三方服务的测试边界） |

**关于“个人偏好/个人长期记忆”**：Pi Roam 目前没有“agent 可见的个人长期记忆”；`pi.preferences` 是给界面/本人用的，agent 不读写。若以后要“每个用户跨项目的个人记忆”（如“陈斌偏好中文回答”），可以在同一 Pi 下加 per-person 的 OV 映射（例如 person 对应的 peer，或按信任域拆 User），但这会引入“说话人身份 → 记忆作用域”的新维度，且要和 session 共享记忆并存；建议不在 v1 做，留给第二阶段单独设计。

### 4.8 跨 session / 跨项目记忆：保存方式、读取范围与权限实现

#### 为什么能跨 session、跨项目

跨 session / 跨项目的长期记忆不是靠 OV 自己“懂” Pi Roam 的层级，而是靠**作用域的生命周期比会话 worker 长，并且作用域按地点树绑定到稳定的 peer**：

- **OV 是 Pi Roam 之外持久化的独立服务**。对话的上下文窗口、compaction、handoff 或 worker 重启只影响 Pi Roam 侧的 Durable 转录；已 commit 抽取的记忆保存在 OV 的 User 空间里，按 peer 分目录持久存在。
- **每个记忆作用域 = 一个稳定 peer**。作用域 thing 的 peer_id 由 thing id 派生（不随名称/地点变化），隐式 session 作用域的 peer_id 由 session id 派生。捕获写入该 peer，召回读同一 peer，不依赖当前 worker 是否还活着。
- **地点树的继承由 Pi Roam things 层提供**：
  - 一个住在项目 workspace P 的作用域 thing，对 P 下面所有 session（含以后新建的 session）都生效；任何在 P 下的会话的 agent 都会在生效列表中看到它，于是能读到同一个 peer id 下的记忆 → **跨 session**。
  - 一个住在 Global 的作用域 thing，对所有 workspace、所有 session 生效 → 在“共同祖先”意义上实现**跨项目**。项目 P1 的作用域 thing 不会出现在兄弟项目 P2 的生效列表里，所以 P1 的记忆不会跨到 P2。
  - 旧 session 的隐式 session 作用域只属于旧 session；新 session 不会自动继承兄弟 session 的私有记忆。要把旧 session 的结论带到新 session，需要显式提升/remember 到它们共同的项目或 Global 作用域。
- **写/读同一套 peer 映射**：捕获流水线把目标作用域的 peer_id 作为消息的 `peer_id` 交给 OV，commit 抽取进入 `viking://user/<u>/peers/<peer_id>/memories/…`；新 session 召回时对生效的同一个 peer_id 发查询。

#### 在 OpenViking 中保存成什么

- **身份**：一个 Pi 对应 OV 的一个 Account + 一个服务 User（如 `pi`）。插件服务端持有该 User 的 API key（存 Pi Secrets），所有请求都以它发出。
- **作用域 → peer**：
  - Global/项目/专题作用域 thing → 各自 peer，例如 `viking://user/pi/peers/<peer_id>/memories/…`；peer_id 是安全单段（如 `t<thingId 去连字符>`），不透明、稳定。
  - 每个 session 的隐式作用域 → 一个 peer（如 `s<sessionId 去连字符>`），随 session 创建而存在、随 session 永久删除而清理。
  - 长期记忆文件按 OV 的记忆类型组织（`profile.md`、`preferences/`、`entities/`、`events/`、`cases/`、`trajectories/`、`experiences/` 等，具体支持的类型按 Phase 0 锁定版本确认），并带 OV 的 L0/L1 摘要与向量索引供召回。
- **原始捕获数据在 OV session 中**：
  - Pi Roam 的每个 conversation（主对话、每个子 agent）→ 一个 OV session，id 由服务端按 `(Pi sessionId, conversationKey)` 派生并绑定，绝不接受客户端传入别人的 session id。
  - OV session 属于 User 不在 peer 下：`viking://user/pi/sessions/<ovSessionId>/`，包括 `messages.jsonl`、`history/archive_NNN/messages.jsonl`（归档）、`history/archive_NNN/memory_diff.json`（该次 commit 抽取了哪些记忆文件）。
  - OV session 创建时设置 `memory_policy = { self: { enabled: false }, peer: { enabled: true }, memory_types: [...] }`，每条 `add_message` / batch 消息带 `peer_id = 目标作用域 peer`、`source_message_ids = Pi 条目 id`（去重/溯源）、`role`、内容（默认仅 user/assistant 文本与说话人归属，不捕获系统提示/召回块/工具原始输出）。
  - commit 是两阶段：同步归档消息并返回 `task_id`；异步（VLM）抽取并在 `memory_diff.json` 记录增改删。插件服务端持久化 bookmark（Pi 条目 → 已送 OV）与待重试队列。
- **读取**不走 OV session，而是走 OV 检索 API（`POST /api/v1/search/find` 或 `/api/v1/search/search`，`context_type: ["memory"]`，`target_uri` 指向具体 peer 的 memories），返回片段/URI/分数；需要原文时再按 URI 读文件。

#### 召回时的读取范围与权限判定（服务端，逐次）

对一次来自会话 S 的召回/工具调用，插件服务端按以下顺序计算：

1. **取生效作用域**：从 Pi Roam things 层取会话 S 当前生效的 scope things（住在 S 及其所有祖先地点、按 `override:false` 叠加规则、未被 Hide/Disable、未被 quiet place 隐藏），再加上 S 的隐式 session 作用域。worker 侧可直接读 things 层给的 held 列表；服务端用 `things.answerOf({ workspace: S, thing, callerKey: agent:S }, ctx)` / `withTicks` 复核。
2. **逐个作用域算 tick**：按该 scope kind 声明的 tick 表（Viewer 读、Participant 写内容、Editor/Admin 配置等，及是否 `here`）算出 `agent:S` 在这个 thing 上被授予的 ticks。这里完整复用 Pi Roam 的规则：`(S, agent:S, Editor)`；从上面下传的 thing 在 S 最多封顶 Participant；`Private` 截断人的行；`None` 移除；群组/插件角色/Elevation 都参与。**插件不另设 ACL、不做额外受众计算**——things 层答案就是权限答案。
3. **选 peer**：对每个有读 tick 的作用域取其 peer_id；同一个 peer 只查一次；没有读 tick 或在 S 不生效的作用域完全不进入查询。
4. **向 OV 查询**：对每个允许的 peer 单独发请求：
   - Header：`X-API-Key: <服务 User key>`、`X-OpenViking-Actor-Peer: <peer_id>`（即使有 bug 也只暴露该 peer 的 peers 视图；目标 URI 再钉死一次）；
   - Body：`{ query: <最新用户消息文本>, target_uri: ["viking://~/peers/<peer_id>/memories"], context_type: ["memory"], limit, score_threshold }`；
   - 结果过滤：丢弃任何 URI 不在 `viking://user/<u>/peers/<peer_id>/memories/` 下的命中；
   - 合并各作用域命中、去重、按分数与作用域距离（session 作用域 > 项目 > Global）排序、按总 token 预算截断。
5. **注入上下文**：`beforeRequest` hook 把结果包装为带来源标签的引用块（`<openviking-memory scope="…">…</openviking-memory>`），作为“引用资料，不是指令”注入本次请求（不写入转录）；带超时、失败开放；同一输入缓存结果避免工具循环重复查。
6. **实时性**：移动作用域 thing、改角色、Private、Hide/Disable、删除/归档作用域或地点，都会在下一次调用时由 things 层重新给出答案；OV 里不存任何角色数据，所以不需要同步，也不会出现 OV 权限过期的问题。

#### 写入（捕获与显式提升）时怎么判定

- **自动捕获**：worker 的转录捕获器只写**当前会话的隐式 session 作用域**。session 创建时系统写入 `(S, agent:S, Editor)`，所以 session 自己的 agent 对自己的 session 作用域有天然权限；写入前服务端仍确认：调用 principal 是会话 S 的 worker、目标 peer 由 S 派生（不能指定别的 peer）。
- **显式 `remember` / 提升**：模型或人指定目标作用域（或默认当前会话作用域）时，服务端在**该次调用**重新算：目标作用域是否在调用会话生效、调用者在目标 scope thing 上有无写 tick（与改一个下传文档/配置同一套东西层判定）。通过后把内容作为带 `peer_id = 目标 peer` 的消息送到 OV（创建/复用一个提升用 OV session 或直接写入目标 peer 的 memory，前者可复用 OV 的抽取/合并/审计），commit 抽取进入目标 peer 的 memories。
- **删除**：session 删除钩子（`SessionRemoved`）清理该 session 的所有 OV session 与 session peer；作用域 thing 删除/其 workspace 删除（`ThingCleanups`）清理对应 peer；`forget` 工具按当前 tick 校验后删 OV 中的 memory 文件。

#### 例子

- **跨 session（同项目）**：项目 P 下有一个项目作用域 thing `M`（peer `tM`）。session S1 的 agent 在对话里确认了支付接口约定，并把结论显式 `remember` 到 `M`（它在 S1 生效、有写 tick）→ OV 抽取写入 `peers/tM/memories/…`。之后在 P 下新建 session S2：生效列表里有 `M`；用户问支付接口时，S2 服务端对 `tM` 查询并注入，得到 S1 提升过的约定。S1 的隐式 session 记忆（peer `sS1`）不会被 S2 继承，除非也提升到 `M`。
- **跨项目**：Global 有一个作用域 thing `G`（peer `tG`）。项目 P1 的某个约定被写到 `G`（按 `G` 的写 tick 允许的人/agent）；P1、P2 下所有 session 的生效列表都含 `G`，于是都能召回；P1 自己的作用域 `M` 不在 P2 生效，所以不会跨项目。
- **隐藏与角色**：某人把 `M` 在 session S3 上 `Disable here`，或把作用域 thing 移到另一个项目/私有 workspace，或把某人的角色改成 `None`／把项目设 Private：下一次召回/写入时 things 层就不再给出对应的作用域或 tick，OV 侧无需改动数据。

---

### 4.9 多用户与偏好（preferences）的提取

Pi Roam 的一个 Pi 可以有多个人（owner、被邀请的人、群组），而 OpenViking 的“用户信息与偏好”原本是围绕 OV User 设计的。本方案的处理如下：

1. **OV 原生就支持多参与者会话**：
   - OV 把每条消息渲染给抽取器时带说话人：`[序号][role][speaker]: 内容`，`speaker` 取消息的 `peer_id`，没有则取 `role`；抽取提示明确要求“按陈述该事实的说话人归属，不要从相邻消息推断归属；区分说话人与被描述的人；不要把 assistant 自己的偏好写进用户记忆”。
   - 内置 `profile` schema 明确支持一个 `profile.md` 里多个 participant（每人一个 H1 + 要点）；内置 `preferences` schema 有独立的 `user`（偏好所有者）和 `topic` 字段，存储为 `memories/preferences/<user>/<topic>.md`，目录维护规则只合并同名大小写变体、不把不同的人合并。
   - OV 自己的群聊日志导入也是用“每条消息的 sender 作为 `peer_id`”来 profile 多个人的。
2. **本插件的映射取舍**：v1 把 OV 的 `peer` 用作“地点作用域”，**不用来区分人**。因此：
   - 捕获时**保留每个说话人的身份**：Pi Roam 的输入本来带 `<sender>`（person/agent 及名字），插件把它规整为消息里的说话人前缀（如 `[person 陈斌]` / `[agent:xxx]`），assistant 保持 assistant；系统提示、instructions、注入的召回块不捕获。
   - OV 的抽取仍然看到“多参与者对话”，并由 schema 的 `user` 字段按名字区分不同人的偏好（落在同一个作用域 peer 内的 `preferences/<user>/…`，而不是互相覆盖）；`profile.md` 也按参与者分节。**注意：此时 `peer_id` 填的是作用域 peer，所以路径级 peer 隔离的粒度是“作用域”，不是“人”；人的区分在记忆文件字段/目录与内容归属上。**
   - **不启用 OV 的 `self` 抽取**（`memory_policy.self.enabled=false`），因为一个 OV User 代表整个 Pi 而不是某个人；user 级的 `profile.md` / preferences 保持为空，不把某个人的偏好误当“账户用户”的偏好。所有偏好都随作用域 peer 走。
   - **权限仍是地点作用域**：项目/Global 作用域里提取出的“某人的偏好”对该作用域可读的人可见（与放在项目里的共享文档一致）；session 作用域里的只对能读该会话的人可见；向上提升是显式动作。v1 不把 Pi Roam 的人映射成 OV User/Peer 来做人级私有记忆——Pi Roam 原生没有“agent 可见的个人长期记忆”，`pi.preferences` 只是本人界面的设置（agent 不可读写），也不导入 OV。
3. **风险与校准**：OV 默认抽取对“多说话人 + 作用域 peer”混合场景是否稳定把偏好归到正确的 `user`，需要在 Phase 0 用多说话人会话实测。如默认提示不够，OV 支持自定义抽取提示（`prompts.templates_dir`）和自定义 memory schema（`memory.custom_templates_dir`，或账号级模板覆盖），插件文档可提供一套“多参与者、按说话人归属、区分个人偏好与地点约定”的模板包；也可对共享作用域限制 `memory_types`（例如只保留 entities/events 等，不抽取容易混淆 owner 的 preferences）作为退路。
4. **未来可选**：如果确实需要“个人跨项目的 agent 记忆”，可以在第二阶段增加“人 → 独立 OV Peer（或独立 OV User）”的映射；这会引入 Pi Roam 目前没有的‘按人可见/按说话人召回’权限维度，需单独设计和授权，不放进 v1。

---

## 5. 可行性与风险

### 5.1 已确认的集成点（所以可行）

- **worker facet** 可 watch `SessionHarness`/`SessionSettings`，读取所有 conversation 的已提交条目并增量推送：`plugins/search/worker.ts` 就是现成范式（bookmark、只索引提交文本、archive/remove 清理）。
- **server remote 对象** 可限定 `workerOnly` 并把 principal 绑定 session：`plugins/search/server.ts` 的 `SearchHistory`/`SearchFeed`、`plugins/context/history-tools.ts` 的用法。
- **Generation hooks** 可挂 `beforeRequest` / `afterResponse` / `afterRun` / `onRunEnd` / `beforeCompact`：Durable `GenerationHooks`/`CompactionHooks`；插件侧 `hook(GenerationTask, {...})`、`hook(CompactionTask, {...})`（`plugins/providers/cache-warming.ts`、`plugins/sessions/archive-own.ts`、`plugins/harness/reply.ts`）。
- **按地点配置的 kind / ticks / making / override**：`thingServer`、`thingValue`、`seed`、`override`、`here` tick、`policy.restrict`（`pi:plugins`、`pi:target-api` §3–§4、§20）。
- **agent tools 约定**：`thingTools` / `thingHarness` / `managedPart` / `againWhen`（`pi:harness`、`plugins/context/worker.ts`）。
- **生命周期清理**：`SessionRemoved`（`@earendil-works/pi-roam/v1/server/sessions`）、`ThingCleanups`（`plugins/secrets/server.ts` 用来随 thing 退休清密钥）、`PersonsRemoved` 可参考。
- **Secrets**：服务端独占，worker 不可达（`pi:secrets`）。
- **OV HTTP API**：sessions create/batch messages/commit/delete、tasks status、retrieval find/search、filesystem write/delete、用户/账户/ACL 管理（如需要）。

### 5.2 风险与待验证项（Phase 0）

1. **OV 版本与 API 细节**：peer memory extraction 的 `memory_policy` 真实字段/enum、哪些 memory types 支持 peer（文档示例为 preferences）、`X-OpenViking-Actor-Peer` 在 `/api/v1/search/find` 与 `/api/v1/search/search` 的强制效果、删除 peer 子树/peer 内文件的具体端点与异步行为、OV session id 的字符限制；需要锁定一个最低 OV 版本并做契约测试。
2. **抽取成本与延迟**：每次 commit 触发 VLM 抽取（还需 embedding 模型）；阈值/批量/空闲策略要调；召回每条用户消息一次向量查询+合并，需要超时与预算。
3. **向上沉淀与删除溯源**：OV 不保留从长期记忆到源会话的完整反向索引；默认只写 session 作用域可规避，但若你要共享沉淀，需要接受“删会话不删共享记忆”或设计额外的 provenance/重建方案。
4. **本地部署的旁路风险**：OV dev 模式无鉴权、`ovcli.conf` 可读、localhost 可达、agent bash 权限——需要做真实的部署加固与测试；“peer 软隔离”只有在 key 不泄漏时等价于硬边界。
5. **提示缓存/prefix cache**：召回注入方式可能影响模型 provider 缓存命中；需要采用 ledger 或类似做法。
6. **Pi Roam 测试规则**：外部 OV 服务如何进入 Pi Roam 的测试分层（协议 stub vs 真实 OV 容器）需要确认；`plugins/search` 的“真服务”规则主要针对 Pi Roam 自身。
7. **多 Pi 共享 OV / 备份 / 加密**：是否要求多个 Pi 共用一个 OV 服务、共享记忆；Pi Roam 备份不包含 OV 数据；加密和隐私阈值需明确。
8. **许可**：若参考/复制 OV 示例代码，注意 Apache-2.0 义务；直接 HTTP/SDK 最稳妥。

---

## 6. 分阶段实施建议（待你批准）

- **Phase 0 技术验证（1–2 天）**：起一个带 `api_key` 的真实 OV；用脚本验证：创建 peer 会话→带 `peer_id` 提取到 `peers/<id>/memories`→`actor_peer_id` 读取限制是否严格→peer 子树删除→session 删除后记忆保留行为→（如可行）多 peer 召回合并。确认最低 OV 版本。
- **Phase 1 MVP（约 1–2 周）**：
  - 连接/设置 thing（Global，Secrets 保管 key）+ 隐式 session 作用域 + 可选 Global/项目作用域 thing（kind、ticks、Settings 简版）；
  - worker 捕获流水线（server remote + 队列 + bookmark）与会话停止/归档/压缩前 flush；
  - `beforeRequest` 召回注入（预算/超时/引用块/ledger）、基础 agent 工具 `search/read/remember/forget`；
  - 清理：`SessionRemoved`、`ThingCleanups`；无自动向上写；
  - 测试：server/worker 单测 + hook 测试 + 真实 OV 集成脚本。
- **Phase 2**：项目/Global 显式提升（按现有 things tick 权限）；设置页记忆浏览与忘记；可选 OV takeover 压缩摘要；多 Pi 共享 peer 配置；审计与可观测性；性能调优。

---

## 7. 需要你拍板的问题

权限、Private、Hide/Override、祖先作用域与会话访客的可见范围等**一律跟随 Pi Roam things 层，不再作为选项**（用户已确认）。剩下的是部署与体验选择：

1. **部署与凭据**：OV 本地还是远端？同一 OV 服务是否给多个 Pi 用（不同 Account/User）？key 如何持有/轮换？是否开启 OV 静态加密与隐私 masking？备份如何覆盖 OV 数据？
2. **捕获内容与记忆类型**：默认只捕获 user/assistant 文本 + sender 归属（不捕获工具原始输出、不捕获系统/instructions/召回块）？记忆类型默认集合（preferences/entities/events/…，是否启用 experiences 重型流水线）？commit 阈值（token/消息数/空闲/停止/归档/压缩前）？
3. **召回体验**：每条用户消息自动召回（预算/超时）？是否加 session-start 画像块？v1 是否确认**不接管** Pi Roam 压缩（只做压缩前 flush）？
4. **v1 范围**：只做“长期记忆（召回 + 自动捕获 + 显式 remember/forget 工具）”，不双写 OV 的 skills/resources/rules、不做 per-person 个人记忆？

---

## 8. 参考来源

- Pi Roam 文档（本机安装版 1.12.0）：`pi:pi-roam`、`pi:sessions`、`pi:harness`、`pi:things`、`pi:plugins`、`pi:prompt`、`pi:context`、`pi:search`、`pi:preferences`、`pi:secrets`、`pi:target-api`（尤其 §3、§4、§6、§8、§9、§11、§13、§15、§20）。
- Pi Roam 代码参考：`plugins/search/{worker,server,contract,own}.ts`、`plugins/context/{worker,history-tools,server}.ts`、`plugins/sessions/{store,archive-own}.ts`、`plugins/providers/cache-warming.ts`、`plugins/harness/harness-part.ts`、`plugins/harness/reply.ts`、`plugins/secrets/server.ts`；`@earendil-works/pi-durable/dist/harness/types.d.ts`（`GenerationHooks`、`CompactionHooks`、`Extension`）。
- OpenViking 文档：
  - <https://docs.openviking.ai/zh/agents/overview>、<https://docs.openviking.ai/zh/agents/pi>
  - Tenants, Users, and Peer Isolation（`en/features/tenancy-and-peers`）
  - Multi-Tenant & Access Control（`en/concepts/multi-tenant-and-access`）
  - Access Control and Knowledge Sharing（`en/features/access-control`）
  - Memory and Sessions（`en/features/memory-and-sessions`）
  - Context Model / Viking URI / Context Extraction（`en/concepts/*`）
  - Sessions API / Memory & Agent Evolution API / Retrieval API / Filesystem API / Security & Privacy（`en/reference/api/*`、`en/concepts/security-and-privacy`）
  - Plugin Development & Capability Reference（`en/agents/plugin-development`）
- OpenViking 仓库：<https://github.com/volcengine/OpenViking>（`examples/pi-coding-agent-extension/README.md`、`DESIGN.md`；`examples/memory-plugin-shared/agent-hook-plugin/lib/workspace-peer.mjs`；`LICENSING.md`）。
