# dsh-az8 设计文档（SDD）

> 参考 dsh-comfyui（fandc520，181★）的展示层设计，为 AZ8 Studio（studio.az8.art）构建的
> DeepSeek Harness 原生插件。本文档是唯一权威设计源：先数据结构、数据流、控制流与全流程
> DAG，再按拓扑序开发模块。实现与本文冲突时，先改本文再改代码。

## 0. 目标 / 非目标

**目标**
1. 对话内直接生成图片/视频并展示：agent 调一个工具完成「选题型 → 报价 → 生成 → 下载 →
   对话出图」全链路。
2. 右侧停靠面板三页签（参考 dsh-comfyui 的 工作流/资产/队列）：运行 / 资产 / 设置。
3. 严格遵守 az8 CLI 契约：一次一个操作、等终态 Receipt、写失败绝不自动重试、watch 不套循环。
4. 花钱有闸门：plan 报价超过阈值必须停下等用户确认。
5. 技能包体系（从 dsh-comfyui 移植）：三级披露、运行前必读、agent 可写回经验。

**非目标（v1 不做）**
- 不做画布编辑器可视化（AZ8 网页版已有；未来可做 iframe 面板）。
- 不做面板内发起生成（面板 v1 只读 + 设置；生成走对话）。
- 不绕过 az8 CLI 直连 HTTP——CLI 是唯一云端写入通道。
- 不做多 Workspaces 切换管理（只消费 `az8 credits` 的返回，不做 UI）。

## 1. 架构总览

```
┌────────────────────────── DeepSeek Harness Host ──────────────────────────┐
│  dsh-az8 (host plugin)                                                    │
│  ┌──────────┐   ┌──────────────┐   ┌────────────┐   ┌──────────────────┐  │
│  │ tools.js │──▶│orchestrator.js│──▶│  cli.js    │──▶│ az8 CLI 子进程    │  │
│  │ 6 工具    │   │ 生成状态机     │   │ spawn 封装  │   │ (session daemon) │  │
│  └──────────┘   └──────┬───────┘   └────────────┘   └────────┬─────────┘  │
│                        │                                      │            │
│                   ┌────▼─────┐                        ┌───────▼────────┐   │
│                   │ store.js │                        │ studio.az8.art │   │
│                   │ state.json│                       │  (云端画布)     │   │
│                   └────┬─────┘                        └────────────────┘   │
│                        │                                                   │
│  ┌─────────────┐  ┌────▼──────────┐   webServer 路由                       │
│  │  client.js  │◀─│ panel.js      │  /_dsh/dsh-az8/{state,credits,media}  │
│  │ 右侧三页签   │  │ 面板 API+媒体  │                                       │
│  └─────────────┘  └───────────────┘                                       │
└───────────────────────────────────────────────────────────────────────────┘
        ▲ markdown 相对 URL：/_dsh/dsh-az8/media?id=a3（对话内出图同一条路由）
```

关键原则：
- **az8 CLI 是唯一云通道**。凭证由 CLI 自管，插件进程绝不读取/转发/记录 token。
- **对话出图复用面板媒体路由**（相对 URL，同源，无 CORS，dsh-comfyui 已验证该模式）。
- **journal 优先**：所有运行/资产先落 state.json 再返回工具结果；面板与对话读同一份。

## 2. 数据结构

### 2.1 state.json（$DSH_HOME/integrations/dsh-az8/state.json，0600，原子写）

```jsonc
{
  "schemaVersion": 1,
  "settings": {
    "defaultProjectId": "",        // 空 = 每次必须显式给 projectId
    "maxAutoCredits": 30,          // plan 报价 ≤ 此值才自动开跑；超过 → awaiting_confirm
    "waitTimeoutMs": 180000,       // sync 模式单次观察窗口
    "panelPollMs": 5000            // 面板轮询间隔
  },
  "projectsCache": [               // az8 projects list 的缓存（面板顶部选择器用）
    { "id": "e2c9…", "name": "Blank Reel", "role": "owner", "updatedAt": "…" }
  ],
  "runs": [                        // 运行日志，append-only，上限 200 条（超出裁最老）
    {
      "id": "r17",                 // 本地 id（水位线分配，见 meta.idSeq）
      "projectId": "e2c9…", "projectName": "Blank Reel",
      "target": "image",           // image|video|audio|text
      "prompt": "…（截断 500 字）",
      "definitionId": "…", "definitionName": "GPT-Image-2 …",  // 可空=默认 Draft
      "status": "succeeded",       // 见 §6 状态机
      "viewNodeId": "…",           // 生成目标 View Node
      "workflowRunId": "…",        // az8 侧 Run id
      "creditsEstimated": 8, "creditsActual": 8,
      "assets": ["a9"],            // 产物 asset id 列表
      "startedAt": "…", "endedAt": "…",
      "error": null,               // { code, message, classification }
      "confirm": null,             // awaiting_confirm 时挂 { estimate, canAfford, maxCredits, planOps }
      "detail": null,              // v0.2.1 plan 时落盘：{ definition, config, configFields }（§4.3）
      "facts": null,               // v0.2.3 终态 Run 事实瘦身快照（scrub：去 URL/凭证键/长串），详情页免打 CLI
      "timeline": {},              // v0.2.3 阶段时间 ISO：{ targetAt, plannedAt, submittedAt }
      "references": [],            // v0.2.3 plan 时解析好的引用 [{ viewNodeId, slotName? }]（血缘上游）
      "enriched": false            // v0.2.3 老 run 是否已从画布 history 回填过（一次性）
    }
  ],
  "assets": [                      // 下载到本地的产物索引
    {
      "id": "a9",
      "runId": "r17", "projectId": "e2c9…",
      "kind": "image",             // image|video|audio|other（按 MIME）
      "filename": "r17-a9.png",    // 落盘名：{runId}-{assetId}.{ext}
      "bytes": 1234567, "mime": "image/png", "sha256": "…",
      "viewNodeId": "…", "coreNodeId": "…",
      "downloadedAt": "…"
    }
  ],
  "meta": { "idSeq": { "r": 16, "a": 8 }, "updatedAt": "…" }
}
```

### 2.2 skills 目录（默认 $DSH_HOME/integrations/dsh-az8/skills/，可指到同步盘）

```
skills/<slug>/            // slug = 定义名/场景的 kebab-case，如 gpt-image-2-人像
  SKILL.md                // 主文档：适用场景 / 关键参数 / 踩坑记录
  references/*.md         // 参考文档（正文点名才读）
  assets/                 // 参考图（面板可预览）
```
- 三级披露：`az8_skill list` 一行摘要 → `read` 取 SKILL.md → 点名 references 才读那篇。
- `mustRead: true` 标记（SKILL.md front-matter）：勾选后同会话未读就 generate 会被拒。
  v1 用 SKILL.md 首行注释 `<!-- must-read -->` 判定，不做 front-matter 解析器。

### 2.3 会话内内存态（不落盘）

- `sessionRef: { projectId, openedAt }` —— orchestrator 持有；`az8 session open` 幂等
  （已开且同 project 则复用，跨 project 先 close 再 open）。
- `capabilitiesCache: { loadedAt, ops: Set<string> }` —— capabilities.summary 缓存 10 分钟，
  用于操作名存在性预检（缺失时给出可读错误，而不是 CLI 原样 400）。

## 3. 外部接口（az8 CLI 命令面）

| 用途 | 命令 | 类别 |
|---|---|---|
| 身份/余额 | `az8 whoami` / `az8 credits` | 读 |
| 项目 | `az8 projects list --scope owned` / `get <id>` | 读 |
| 会话 | `az8 session open <pid>` / `current` / `close` / `resynchronize` | 载体 |
| 目录 | `az8 canvas query <pid> workflowDefinitions.summary --workflow-target T --workflow-capability C --workflow-search S --page-size N`（follow `pagination.nextCursor`；条目 `{id,name,capability,target,group,version}`，`--workflow-search <definitionId>` 可反查名字） | 读 |
| 画布读 | session query `canvas.detail --view-node-id V`（**只返回 V 这一个节点**，含 `resolvedCoreNodeId` 与 `history[]`）/ `canvas.summary`（全画布节点清单，与单次 run 无血缘）/ `capabilities.summary` | 读 |
| 生成操作链 | session operation `createGenerationTarget` → `planGeneration`(detail) → plan.operations(`addReference`/`removeReference`/`insertPromptReference` 按 plan 原样) → `startGeneration` | 写(除 plan) |
| 运行 | session query `getWorkflowRun --workflow-run-id` / operation `waitWorkflowRun`（单窗口） | 读/等 |
| 媒体 | `az8 canvas download <pid> --view-node-id V --output F` / `az8 canvas upload <pid> --file F --idempotency-key K --position-x/y` | 下载/上传 |

CLI 语义（契约，全部透传到工具层错误分类）：
- 退出码 `0` 成功 / `1` 确定性失败 / `2` 不确定（indeterminate）→ orchestrator 立即停链。
- stderr `az8.operation-progress.v1` 行是临时进度，只有终态 Receipt 算数；v1 不解析（工具结果
  只在最终块给阶段摘要），留 hook。
- 读类失败仅在 `error.retryable` 时由 cli.js 有限重试（≤3，同 deadline）；写类零重试。
- 每个写操作 `--request-id` 用 `az8-{runId}-{step}-{nanoid8}`，可追溯且不撞。

## 4. 数据流

### 4.1 对话生成流（主链路）
```
用户消息 → agent 调 az8_generate
  → orchestrator.generate(args)
     1. resolveProject（args > settings > 报错要求给 projectId）
     2. ensureSession（open/current，macOS daemon）
     3. [如指定模型] definitions 查询 → definitionId（0 或 >1 命中都停下返回候选）
     4. createGenerationTarget(op) ──Receipt──▶ viewNodeId        ─┐ journal: planning
     5. planGeneration(op, detail) ──▶ estimate + plan.operations  ─┤ journal: planning
     6. 闸门: estimate ≤ maxAutoCredits ?                          │
          否 → journal: awaiting_confirm，返回报价（STOP，用户确认后 resume） ◀─ 用户
          是 ↓                                                      │
     7. 逐个执行 plan.operations（每个等终态 Receipt）              ├─ journal: starting
     8. startGeneration(op) ──▶ workflowRunId                      │ journal: running
     9. sync: waitWorkflowRun(单窗口) / async: 后台 job 包同一个等待  │
    10. 终态 succeeded → canvas.detail(target) → 输出 coreNode       │
        → canvas download → assets 落盘 → journal: succeeded       ─┘
  → 工具结果：状态 + credits + 媒体 markdown 行（`![AZ8 image](/_dsh/dsh-az8/media?id=a9)`）
  → agent 把 markdown 行贴进回复 → 对话内出图（同源路由）
```

### 4.2 面板流（右侧停靠三页签）
```
client.js 轮询(pollMs) ──GET /state──▶ panel.js ──▶ store 只读快照
  运行页签: runs[] 状态徽章/credits/耗时 + 手动刷新按钮（顺带触发 credits 活查）
  资产页签: assets[] 网格（<img src=media?id> / <video controls>）+ 点击放大
  设置页签: 表单 ──POST set-settings──▶ store.mutate（校验后原子写）
credits 徽标: GET /credits → cli.js `az8 credits`（5 分钟缓存 + whoami 10 分钟缓存，见 §13b-5）
 媒体: GET /media?id=a9 → assets 索引定位绝对路径 → 本地文件流（Range 206，视频可拖）
 运行详情: GET /detail?run=r17 → orchestrator.runDetail（§4.3）；GET /cache?node=&ext= → 中间产物预览缓存
```

### 4.3 运行详情流（面板点开一条 run）

```
GET /detail?run=r17
  ① facts    journal.facts（终态已落盘）‖ getWorkflowRun（老 run 活查一次后回填）
  ② history  老 run 且缺 detail/timeline 时：canvas.detail(viewNodeId)
              → history[] 中 runtime.instanceIds 含本次 workflowRunId 的那条（严格按 id 匹配，匹配不上不猜）
              → inputs.slots.{prompt,config}[].content 是生成时的字面量 → 回填 detail.config / timeline
              新 run 在生成时已落 detail/timeline/references/facts → 这一步零 CLI
  ③ name     definitionName 为空且 definitionId 已知 → workflowDefinitions.summary --workflow-search <id>
              精确命中后回填一次（进程内再缓存 30 分钟）
  ④ build    纯函数 buildRunDetail：workflow / steps / assets / inputs / outputs / intermediates / notes
  ⑤ preview  intermediates 非空才按 coreNodeId 下载到 cache（≤3 个；磁盘已有则复用，不重复下载）
```

**中间产物的定义（按血缘，不按画布邻近）**：`facts.outputs[]` 里 `coreNodeId` 不在本 run
资产索引中的条目。依据 §13b-6/7：`canvas.detail` 只给目标节点本身，`canvas.summary` 的其余
节点是用户画布内容、与本次 run 无血缘，不得冒充中间产物。单步工作流（如文生图）outputs
只有最终产物 → `intermediates = []`，面板明示"单步工作流没有中间产物"。

**流程步骤（steps，全部由真实时间戳推导，缺时间的步骤不显示时间）**

| key | 到达条件 | at | 附带 |
|---|---|---|---|
| target | `viewNodeId ≠ ''` | timeline.targetAt | 节点短 id |
| plan | 已报价 / 已确认 / 已有 workflowRunId | timeline.plannedAt | 报价、实耗 credits |
| submit | `workflowRunId ≠ ''` | timeline.submittedAt | Run 短 id |
| run | facts 终态成功 | facts.startedAt | 耗时、progress |
| assets | `assets.length > 0` | 最晚 downloadedAt | 个数、总字节 |

状态着色：`done` 绿 / `active` 蓝（当前所处阶段）/ `wait` 橙（awaiting_confirm、needs-choice）/
`failed` 红（第一个未满足的步骤，附 error.message）/ `unknown` 橙（indeterminate）/ `skipped` 空心。
非终态 run 不落 facts，每次详情都活查（indeterminate 的活查结果就是 reconcile 证据）。

### 4.4 引用图流（img2img / 首末帧）
```
args.references[] 三种来源统一折算成 viewNodeId：
  source=file(path)   → canvas upload（幂等键=文件 sha256 前 16）→ Receipt 取 viewNodeId
  source=asset(assetId)→ 索引查 viewNodeId（已在画布上，直接用）
  source=viewNode(id)  → 原样透传
→ 交给 planGeneration 的 references（slotName 可选，意图明确时才给）
```

### 4.5 左栏入口流（主面板页，v0.2.4）

宿主事实（已读安装包源码：`dsh-client-ui-sidebar/src/client/contract/slots.ts`、`dsh-client-ui-layout/src/client/{index,service}.ts`）：
一个「全局面板」= 两条注册、同一个 id：

```
① sidebar.panellist（list, root）  { id:"dsh-az8", order:20, label } + 图标组件(props:{size,active})
      → 左栏一行（展开 32px / 收起 36px），标签即可见文字 + 无障碍名 + 收起态 tooltip
② main（keyed, root）              { name:"main", key:"dsh-az8" } + 页面组件
      → 中栏整页；`ctx.layout.selectPanel("dsh-az8")` 选中，`selectPanel(null)` 回到对话
```

```
左栏点击 ──▶ layout store selectPanel("dsh-az8") ──▶ 中栏渲染 Az8Panel(variant:"page")
                                                   └─ 右栏（会话作用域）此时 mounted=undefined
Az8Panel 两个实例（右栏页签 / 主面板页）各自持状态、各自轮询同一组路由：
  state 是磁盘只读快照（便宜）；credits 路由服务端 5 分钟缓存 → 不会多 spawn az8
```

控制流要点：
- 图标只收 `{size, active}`，不碰宿主 DOM；自绘 SVG（不 require 宿主 primitives 包，DSH 规则）。
- `order`: 插件 0 / 自动化任务 10（已发布的两个），AZ8 取 20，排在它们之后。
- 主面板页要在 macOS 上避开红绿灯：页头 `padding-top` 加 `var(--dsh-frame-top-clearance, 0px)`（照已发布页面的做法）。
- **不从主面板页直接打开右栏页签**：右栏按会话停靠，全局面板在屏时 `ctx.sidebarRight.mounted` 为 undefined，
  `openTab` 会抛错；要"贴着对话看"就回对话（`selectPanel(null)`）再用原有的右栏入口。不给会抛错的按钮。
- 两个入口共用一份 UI：`Az8Panel` 加 `variant`（`"dock"` 默认 / `"page"`），只差外层布局（页宽上限、资产网格列数自适应），
  不复制组件、不复制样式表（CSS 仍只在 `<style>` 里注入一次，类名前缀 `az8-`）。
- 可卸载性：两条注册都走 `ctx.slots.inject` + `ctx.effect` 语义（`inject` 的回调在声明消失时自动注销）。

## 5. 控制流：生成状态机

状态枚举（journal.status）与转移：

```
            ┌────────────┐
            │  resolving │ resolveProject / ensureSession / definition 匹配
            └─────┬──────┘
        确定性失败 ▼
            ┌────────────┐
            │  planning  │ createTarget + plan
            └─────┬──────┘
      estimate>阈值│estimate≤阈值
   ┌──────────────▼──────────────┐
   │  awaiting_confirm ──resume─▶│（confirmed:true 重新进入 starting）
   └──────────────┬──────────────┘
                  ▼
            ┌────────────┐  plan.operations 逐个执行 + startGeneration
            │  starting  │
            └─────┬──────┘
                  ▼
            ┌────────────┐  waitWorkflowRun 单窗口结束仍未终态 → 保持 running，
            │  running   │  返回 runId 给 agent（az8_runs 再等）；不定结果→indeterminate
            └─────┬──────┘
        终态 succeeded / failed
                  ▼
            ┌────────────┐  canvas.detail → download → asset 落盘
            │downloading │
            └─────┬──────┘
                  ▼
       ┌────────────────────┐
       │succeeded │ failed  │ failed 只描述确定性失败；不确定一律 indeterminate
       └────────────────────┘
任意状态遇 exit 2 / 不确定 Receipt → indeterminate，停链，journal 记恢复指引
（reconnect + inspect + reconcileGenerationStart，绝不自动重试）。
```

守卫与不变量：
- I1 写操作串行：同一时刻至多一个 in-flight 写（orchestrator 内部队列锁）。
- I2 每个 request-id 全局唯一且含 runId，可审计。
- I3 下载产物先写 tmp 再 rename 入 assets 目录，索引条目与文件原子性以索引为准（孤儿文件
  下次启动清扫）。
- I4 报价闸门只在 plan → start 之间判定一次；resume 不重新判定（用户已确认）。
- I5 工具结果里的媒体 URL 是最终答案，提示 agent 直接贴、不要回查（抄 dsh-comfyui 话术）。

## 6. 全流程 DAG

### 6.1 模块依赖 DAG（= 开发拓扑序）
```
cli.js ──────────────┐
store.js ────────────┤
   │                │
   ▼                ▼
skills.js      orchestrator.js ──▶ panel.js ──▶ client.js(面板 UI)
   │                │
   └──────┬─────────┘
          ▼
      tools.js ──▶ index.js ──▶ locale/icon/docs ──▶ install_bundle
          │
          ▼
   test/(store 单测 + cli mock 的 orchestrator 状态机测试) ──▶ 真机冒烟
```

### 6.2 运行时 DAG（节点=动作，边=依赖）
```
login态(已配) ─ session ─ definitions ─ target ─ plan ─ ─gate─ operations ─ start ─ wait ─ detail ─ download ─ media路由
                   │        (可选)                                        │                      │
                   │                                                        ▼                      ▼
                   └── credits(徽标)                          journal(每步快照) ──▶ 面板轮询 / 对话 markdown
```

## 7. 模块清单与接口

| 模块 | 导出 | 职责 |
|---|---|---|
| cli.js | `run(args,{timeoutMs,parseJson})`, `runJson` | spawn az8；退出码分类 `{ok, definitive, indeterminate}`；读类有限重试；日志走 ctx.logger，永不打印 env/token |
| store.js | `loadState/saveState/mutate/nextId/settings` | state.json 读写（0600 原子）、水位线 id、journal 追加与裁剪 |
| orchestrator.js | `generate/resolve/runs/media` 高层 API | §5 状态机、session 生命周期、闸门、下载落盘、capabilities 预检 |
| skills.js | `list/read/write/append/mustReadGate` | §2.2 技能包 |
| panel.js | `installPanelWeb(ctx, deps)` | webServer 路由：GET state/credits/media，POST set-settings；localhost-only + Origin 校验（照搬 dsh-myinfo 语义） |
| tools.js | `buildTools()` → 6 个定义 | §8 工具契约；render 给可读 markdown；presentationMeta 标 sync/background |
| index.js | `apply/inject/Config` | 装配 + `inject:['tools']`；Config=schemastery（defaultProjectId 等） |
| client.js | `__ModuleLoader__.load` 工厂 | 左栏入口 `sidebar.panellist` + 主面板页 `main[key=dsh-az8]`（§4.5，v0.2.4）；右侧 dock 三页签 + settings.section；React=h；locale 服务可选 |

## 8. 工具契约（agent-facing）

1. `az8_status`：projects + credits + whoami 摘要 + settings + 当前 session。读。
2. `az8_definitions`：`{target, capability?, search?, pageSize?}` → 定义列表（跟随 cursor）。
3. `az8_generate`：`{prompt, target, definition?(名/模糊), references?[], projectId?, mode?, maxCredits?, confirmed?, resumeRunId?}` → journal 快照 + 媒体 markdown。sync/async（async 用 ctx.get('jobs')，缺失则降级 sync 并说明）。
4. `az8_runs`：`{action: list|get|wait, runId?, timeoutMs?}`。
5. `az8_media`：`{action: download|upload, ...}`（下载补挂资产 / 上传参考图）。
6. `az8_skill`：`{action: list|read|write|append, slug?, content?}`。

命名与描述遵守 agent-experience 原则：动作枚举进 description，返回块自带"下一步话术"。

## 9. 错误分类与恢复

| 分类 | 来源 | 处理 |
|---|---|---|
| 确定性失败 | exit 1 / Receipt error / 0 命中模型 | journal failed + 可读原因；agent 修正后**新** request-id 重试 |
| 不确定 | exit 2 / 超时丢回包 | journal indeterminate + 恢复指引（resync/reconcile）；绝不自动重试 |
| 读失败 | query 报错 | error.retryable 才重试 ≤3；否则上抛 |
| 等待窗口到点 | Run 仍 running | 普通 read 结果；返回 runId，不算失败 |

## 10. 安全

- 面板/媒体路由：仅回环、Host 白名单、POST JSON+Origin 校验（复用 dsh-myinfo panel.js 语义）。
- 媒体按 assetId 索引寻址（文件名仅展示），天然无路径穿越；Range 支持 206。
- state.json 0600；不存任何 az8 凭证；不 `cat/grep` CLI 凭证文件。
- 工具描述明示"报价超阈值必须停下问用户"，把闸门写进 agent 行为。

## 11. 测试计划

1. `test/store.test.mjs`：水位线、裁剪、原子写、settings 校验。
   `test/panel.test.mjs`（v0.2.3）：真 HTTP server 跑真 panel.js——detail 404/400/500 分级、
   state / credits 缓存 / media 200·206·416·404 / cache key 清洗 / Host 与跨站校验，且无异常漏到宿主。
2. `test/orchestrator.test.mjs`：注入 fake cli（脚本桩），覆盖状态机全转移 + 闸门 + exit2 停链。
3. 真机冒烟（手动，一次）：definitions → generate(image, 最便宜) → 面板资产页出现 → 对话内出图。
4. `test/orchestrator.test.mjs` 详情用例（v0.2.3，第 8–12 组）：中间产物按血缘且排除最终产物、
   老 run 从 history 回填 config/时间线（多代 history 严格按 workflowRunId 选）、facts 落盘后
   详情零 CLI、多输出工作流的中间产物按 coreNodeId 预览且不重复下载、步骤着色、余额不足提示。
4b. `client.js` 结构自检（`node --check` 之外的轻量断言，`npm test` 里跑）：apply 里两条注册同名 id、
    图标组件是纯函数（只读 props.size/active）、页面组件复用 Az8Panel、CSS 花括号配对、不 require 宿主包。
5. UI 验收只认**已安装插件的真实页面**（DSH 官方指引：mock 页截图不算验证）。安装前可以用
   "真 journal 副本 + 真机抓包回放给新代码"挡明显错误，但那只是自检，不是验收（§13b-9/11）。

## 12. 开发顺序（按 §6.1 拓扑）

cli → store → skills → orchestrator → panel → tools → index → client → locale/icon/docs
→ 单测 → install_bundle → 冒烟 → 交付报告

## 13. 真机校准记录（2026-11-09 冒烟后回写）

实现期用 fake-CLI 单测跑通状态机后，真机冒烟校准了四处 Receipt 真实形态：

1. **planGeneration 返回嵌套**：`result.plan.{definition, draft, estimate.credits.{total,canAfford},
   issues[], operations[], ready, configFields[]}`；`result.alternatives[]` 在默认 Draft 不可用时
   给候选定义。适配层 `inner = result.plan ?? result`。
2. **默认 Draft 可能带脏 config**（config-field-unknown，ready:false）：planGeneration 是
   bounded-read，允许用 `configFields` 重建干净 config 重 plan 一次（orchestrator 自动做）。
3. **产物挂点是 coreNodeId**：`workflowRun.outputs[] = {coreNodeId, role, slotName}`；
   `az8 canvas download --core-node-id` 直取。下载 Receipt（az8.canvas.media-download.v1）
   的元数据在 `file.{bytes, contentType, detectedExtension, path, checksum.hex}`。
4. **getWorkflowRun 是 operation 不是 query flag**：`session operation getWorkflowRun
   --input-json {"workflowRunId"}`；`waitWorkflowRun` 同为 operation，单窗口等待已验证。
   实耗 credits 在 `workflowRun.usage.credits.actual`（首单实测 estimate 6 / actual 0）。
5. **Desktop GUI 进程 PATH 缺 npm 全局 bin**：cli.js 做 PATH 增广 + 裸名解析绝对路径，
   否则宿主侧 az8_status/credits 会 502。

冒烟结果：r4（GPT-Image-2 文生图，报价 6）全链路 succeeded → 产物 a1（85,667 B PNG）
经 `/_dsh/dsh-az8/media?id=a1` 出图（200/206 Range 均通过）。

### 13b. 复盘校准记录（2026-11-25，v0.2.3）

5. **reauthentication-required 的根因是进程并发**：11-11 / 11-21 / 11-25 三次吊销都发生在
   多个 az8 进程同时跑（Promise.all + 60s 轮询）时——refresh token 轮换被服务端判重用。
   修法：cli.js 进程内全局串行 + credits 5 分钟缓存 + whoami 10 分钟缓存。串行后连续观察
   30+ 分钟、详情/余额路由多次调用未再吊销。手动 `az8` 命令与插件是两个进程、不共享这把锁，
   所以手动查询前先打一次 `/credits` 刷新 TTL，腾出 5 分钟安静窗口，且只做串行的只读查询。
6. **`canvas.detail --view-node-id` 只返回该节点**（r4 实测 `viewNodes ×1`），不是"附近节点"：
   ```
   viewNodes[0] = { id, type:"resource", contentType:"image", source:"generated",
     createdAt, updatedAt, position, resolvedCoreNodeId, draft(null), data:{prompt},
     history:[{ id:"generation_draft_…", definitionId, createdAt, updatedAt,
       inputs:{ slots:{ prompt:[{kind:"literal",assetType:"text",content}],
                       config:[{kind:"literal",assetType:"json",content:"<json 串>"}] } },
       runtime:{ expectedCost, expectedDefinitionVersion, instanceIds:[workflowRunId],
                 materializedInputs:{…coreNodeIds}, submittedAt } }] }
   ```
   v0.2.1 的"中间产物"扫这份 payload 再按 coreNodeId 排除，而节点 id 是 viewNodeId，
   永远排除不掉 → r4 的"中间产物"就是最终产物本身（sha256 一致）。
7. **`canvas.summary` 与单次 run 无血缘**：Blank Reel 有 34 个节点（分镜组 22 + 5 + 散点），
   都是用户内容，不能当中间产物。中间产物只能按 outputs 血缘取（§4.3）。
8. **定义目录条目**：`{id,name,capability,target,group,version}`，按 definitionId 子串搜索
   精确命中（`11265c29…` → GPT-Image-2 / text-to-image / gpt_lmage_2 / v38）；目录共 196 个
   （image 44 / video 124 / audio 8 / text 12 / world 8）。`getWorkflowRun` capability：
   `effect:"read"`、`retry:"bounded-read"`、入参仅 `{workflowRunId}`；outputs 的 `role`
   真机为空串，多步工作流的取值待校准。
9. **预览服务器造过假数据**：v0.2.1 的预览把最终产物塞进 intermediates、手写了 detail，
   截图"看起来对"但线上 r4 实际是 `def: None / config: None`。规则改为：UI 验收只认已安装
   插件的真实页面；回放（真数据喂新代码）只能自检，不能当验收（§11-5）。
10. **账号订阅 pro → free，`az8 credits` 的 availableCredits = 0**。闸门提示要区分
    "超闸门"与"余额不足"（canAfford=false 时让用户确认没有意义）。
11. **回放自检挡掉的一个真 bug**：详情里的产物条目键是 `id`，路由补 URL 时却只认 `assetId`，
    缩略图全空。修法：路由对 assets 按 `id`、对 inputs 按 `assetId` 补 URL，client 再兜底一层。
12. **面板配色改接宿主主题 token**（DSH 规则：容器与控件继承宿主主题，字面色只许用在图标/作品上）。
    `Theme.listTokens` 给出 13 个 `--dsw-alias-*`（背景三层、边框两层、品牌色、两级文字色、四个状态色）。
    面板内部变量名（`--text/--surface/--fill…`）不变、约 90 条引用规则不动，只在定义处改写为
    `var(--dsw-alias-…, 私有兜底)`：token 改名只掉外观、不破渲染。
    明暗判定不再猜 body 底色：优先读面板根节点处的 `--dsw-alias-bg-base` 实际值，读不到才退回 body。
    `data-theme` 只保留 token 表达不了的差异（弱化文字档位、阴影强度）；灯箱遮罩刻意压暗，不跟主题。
    `theme` 服务只有 `getTheme()` 没有 subscribe，ThemeSnapshot 形态拿不到（inspect 不接受 input），
    所以不依赖它的结构。
13. **左栏入口的两个尺寸与可取消固定**（读 `dsh-client-ui-sidebar/src/client/SidebarRoot.tsx`，2026-11-26）：
    图标按行宽收到 `size`：展开 16px、收起栏 18px；行自己有 `aria-hidden` 的字形跨度和标签，图标里再加
    `aria-hidden` 是对的（否则读屏读两遍）。用户可以在行的 More 菜单里「取消固定」这个入口，之后从 More 菜单打开——
    这是宿主行为，插件不参与。label 支持 `string | (() => string)`，`locale` 字段是给绑定了 ctx.locale 命名空间的
    插件用的，本面板用自己的 `t()`，不传。
14. **r1–r3 的失败形态**（11-09 冒烟）：三条都停在 plan（`plan-empty`），目标节点是
    `data.creationIntent:"blank"` 的空白生成目标，`history` 为空、没有 `resolvedCoreNodeId`。
    回填对它们无事可做（只补 targetAt），步骤显示「规划报价」红色 + 其后空心。这三个空白
    节点还留在 Blank Reel 画布上（y=2600 一排），是用户画布上的调试残留，清理由用户决定。
---

## 14. 0.3.0：更名 az8 / 资产血缘 / 画板集成

> 本节是 0.3.0 的唯一权威设计。与前文冲突处以本节为准。
> 2026-11-13 实测背景：token 竞态事故（插件轮询与外部 CLI 并发 → refresh token 轮转
> 错乱 → 服务端吊销整个 token 家族）——本版必须修复。

### 14.0 范围

| 项 | 决定 |
|---|---|
| UI 更名 | 「AZ8 生成」→「**az8**」（dock 标题 / nav / 设置区块 / locale zh+en） |
| 血缘 | 每个 asset 记录 `refs`（输入引用）；「被谁派生」读时反查；UI 展示 `参考 → 本产物 → 派生` 链 |
| 画板集成 | 面板新增「画板」页签：项目选择 → 节点列表（列表式，非图形）；节点/资产可 deep link 到 studio 网页 |
| Agent 工具 | 新增 `az8_canvas`（浏览+整理+上传+下载全操作面，含 delete/undo）；**移除 `az8_media`**（其 upload/download 并入） |
| 宿主 | dsh 0.2.2-rc.3；动工前先验证注册面（sidebarRightTabs/slots/settings.section）与 rc.3 asar 一致 |
| 竞态修复 | host 侧单飞队列 + 轮询缓存 TTL；README 记录外部并发风险 |

> 2026-11-13 注册面验证（Task 1）：对 dsh 0.2.2-rc.3 asar 计数，`sidebarRightTabs`×88、`sidebar.right.pane.tab`×206、`settings.section`×96，三个键均存在，与 client.js 注入点（L501/L508/L518）一致——**注册面兼容，无需适配**。

### 14.1 数据模型（state.json schemaVersion 2）

```jsonc
{
  "schemaVersion": 2,
  "settings": { ..., "creditsTtlMs": 60000 },          // 新增
  "canvasCache": {                                       // 新增
    "<projectId>": { "nodes": [...], "groups": {...}, "fetchedAt": "…" }
  },
  "runs": [ { ..., "refs": [ {"assetId":"a3","role":"reference"} ] } ],   // 新增
  "assets": [ { ...,                                      // 新增字段：
    "contentId": "…",        // 画板 displayContentRef.contentId；本地导入资产可空
    "groupId": "…", "groupName": "…",                     // 画板分组（写入时解析）
    "source": "imported|generated" } ]
}
```

- 血缘只在**写入时记录**：generate 用的引用 → `run.refs` + 各产物的 `asset.refs`。
  派生关系不落盘，读时 `assets.filter(a => a.refs?.includes(id))`。
- 迁移 v1→v2：字段缺省补默认，`refs: []`、`source` 按有无 runId 推断，canvasCache 置空。
  不伪造历史血缘。迁移幂等（重复跑无害），迁移前整文件备份 `state.json.v1.bak`。

### 14.2 模块改动

| 模块 | 改动 |
|---|---|
| orchestrator.js | ① 单飞队列 `cliQueue`（串行所有 CLI 调用）② credits/status 结果带 TTL 缓存 ③ generate 记录 refs ④ `session` 生命周期不变 |
| tools.js | 新增 `az8_canvas`；删 `az8_media`；`az8_generate` 返回值附 refs 摘要 |
| panel.js | 新增 `/_dsh/dsh-az8/canvas` 路由（项目快照，读 canvasCache+按需刷新）；媒体路由不变 |
| client.js | 四页签：画板/资产/运行/设置；血缘抽屉；deep link |
| store.js | schema v2 迁移；血缘反查辅助 `lineageOf(assetId)` |

### 14.3 `az8_canvas` 工具契约

| 动作 | CLI 映射（macOS daemon） | 说明 |
|---|---|---|
| `nodes {projectId, search?}` | canvasCache（TTL 5min）/ `canvas inspect` | 列表+搜索，分组结构 |
| `detail {projectId, viewNodeId}` | `session query canvas.detail --view-node-id` | 单节点详情 |
| `createNote {projectId, name, content, position}` | `session operation createNote` | 写，等终态 Receipt |
| `renameNode {projectId, viewNodeId, label}` | `session operation renameNode`（以 capabilities 实名为准） | 写 |
| `moveNode {projectId, viewNodeId, position}` | `session operation moveNode` | 写 |
| `group {projectId, viewNodeIds, name?}` / `ungroup` | `session operation …` | 写 |
| `deleteNode {projectId, viewNodeId, confirm}` | `session operation deleteNode` | **写+破坏性**：`confirm !== true` 工具层直接拒绝，不发 CLI |
| `undo {projectId}` | `session operation undo` | 写 |
| `upload {projectId, file, role}` | `canvas upload` | 引用/首末帧；返回新 assetId 并落 journal（source=imported） |
| `download {projectId, viewNodeId, dest?}` | `canvas download` | 原 az8_media.download |

- 操作名以运行时 `capabilities.summary` 实名为准（存在性预检已由 capabilitiesCache 做）；
  上表名称是 v0.7.2 契约快照，实现时对不上要用 capabilities 校正并回写本表。
- 一次一个写操作；Receipt 未到 `waitTimeoutMs` → 状态 `indeterminate`，**不自动重试**。
- Windows 分支：无 daemon，全部改走 `az8 canvas operation`（process-independent）。本机
  macOS，分支仅保留代码路径。

### 14.4 面板

- **画板页**：项目选择器（projectsCache，打开时刷新）→ 节点列表：group 作小节标题（嵌套
  group 展平为「组A / 组B」路径），节点行 = 缩略图（本地有 asset 走媒体路由，否则类型图标）
  + label + contentType 徽章 + source 徽章（参考/生成/笔记）。点行 → 浮层：大图预览 +
  血缘链（参考→本节点→派生，缩略图串联，断链显示占位）+ 相关 run + 「在 studio 打开」。
- **资产页**：卡片加归属 chip（项目名 · 组名 · 来源 run #）；点卡片 → 血缘抽屉（同上）。
- **运行页**：详情新增两栏「消耗的参考」「产出的资产」（缩略图 + 跳资产页）。
- **deep link**：优先节点级 URL；实现期在 studio 实测真实格式。取不到节点级 → 退项目级
  `https://studio.az8.art/projects/<id>`。决策结果回写本节。

### 14.5 边界情况（设计内闭环，测试先行）

**鉴权 / 竞态**
| 情况 | 行为 |
|---|---|
| 未登录 / refresh token 失效（错误串 "can no longer be used safely"） | 归类 `auth-expired`；所有工具返回该码 + 一句指引；面板顶部黄条「az8 需要重新登录：退出 dsh 后运行 az8 login」。**绝不自动调 login** |
| 外部进程并发使用 az8 CLI（竞态残留） | 插件单飞队列只保证自身串行；检测到 auth-expired 即停所有 CLI 调用直到下次成功 whoami |
| login 进行中 | 面板轮询只读缓存（TTL），不触发 CLI |
| 长等待期间切项目（`waitWorkflowRun` 飞行中另一个 generate/waitRun 要开别的 project） | 长等待不占单飞队列（否则面板轮询被饿死，v0.2.2 保证）。会话级互斥锁 `withSession`（独立于 `cliQueue`）把「ensureSession → 后续 session operation」整体串行：持锁序列 generate / waitRun / runDetail / definitions / closeSession 之间不会互相切会话；异步 job 的观察窗不持锁（否则异步无意义），但起飞前在锁内预热 `caps()`/`opDetail('waitWorkflowRun')`，让 done 一启动就登记长等待（不留预飞间隙），飞行中由 `awaitLongWaits` 挡住要切会话的序列，落地后的收尾再持锁。面板轮询（whoami/credits/projects）不需要会话，不受锁影响。不走 session 的长调用（canvas upload/download）不计入 |

**画板数据**
| 情况 | 行为 |
|---|---|
| 快照超大（实测 34 节点；按 500+ 设计） | 列表按 group 折叠渲染；缓存 5min；`nodes` 工具带 `search` 过滤，不整页灌上下文 |
| 空 project / 无节点 | 空态文案 + 「去 studio 创建」链接 |
| group 嵌套 / parentId 指向不存在 group / 节点无 parentId | 统一展平为路径；孤儿与无父节点归「未分组」 |
| contentBindingStatus ≠ ready / displayContentRef 缺失 | 缩略图占位（「绑定中」/「绑定失败」badge） |
| contentType 未知新类型 | 类型图标兜底，字符串原样展示 |
| 快照拉取失败 | 画板页错误态 + 手动重试按钮（不自动重试）；保留上次缓存展示并标注过期时间 |

**血缘**
| 情况 | 行为 |
|---|---|
| 引用资产本地文件被删 | 链上占位「已删除」，lineage 反查不依赖文件存在 |
| 参考图节点已在画板删除（本地 journal 仍在） | 正常显示，徽章「画板已移除」 |
| 一图多 run / 一 run 多图 | refs 天然多对多；链 UI 按时间排序 |
| run 失败但有部分产物 | 产物照常入 journal；run.status=failed 不影响血缘 |
| v1 旧数据 | refs 空 → 链显示「—」，不推断 |
| 手动 upload（无 run） | runId=null、refs=[]，链只有自身 |

**写操作 / CLI**
| 情况 | 行为 |
|---|---|
| deleteNode 未带 confirm:true | 工具层拒绝（错误码 `confirm-required`），零 CLI 调用 |
| 目标节点不存在 / undo 队列空 | CLI 错误透传，按 exit code 分类（沿用 §9） |
| Receipt 超时 | `indeterminate`：提示用户到 studio 人工核对，不重试 |
| `resync-required` | 读路径：`session resynchronize` 后重试一次；写路径：中止并报告 |
| 网页端并发改画板导致操作冲突 | Receipt 错误透传 + 刷新 canvasCache 提示 |
| 两个 dsh 会话同时 az8_canvas | host 单进程内单飞队列天然串行；sessionRef 同 project 复用 |
| upload 文件不存在 / 超 az8 限制 | 上传前本地 stat 预检给出可读错误；远端错误透传 |

**面板 / 媒体**
| 情况 | 行为 |
|---|---|
| 本地媒体文件缺失（缩略图 404） | 占位图标 + 「download 补挂」入口 |
| 项目列表拉取失败 | 选择器显示上次缓存 + 错误标记 |
| deep link 打开失败 | dsh 内置浏览器兜底显示项目级 URL |

### 14.6 测试计划（先于实现写完）

**单测（fixture 驱动，零真实 API）**
- store：v1→v2 迁移（干净/脏数据/重复迁移幂等/备份生成）；lineageOf 反查（多代链/断链/多对多）
- 画板数据整理：嵌套 group 展平 / 孤儿归未分组 / binding 非 ready / 未知 contentType / 500 节点大 fixture 性能
- 错误分类：auth-expired 串识别；CLI exit code → 分类映射
- az8_canvas 契约：每动作 → 期望 CLI 命令行（字符串断言）；confirm 缺失拦截；Receipt 超时→indeterminate
- 缓存：TTL 过期刷新 / 未过期读缓存 / 并发读单飞（同一 TTL 窗口只触发一次 CLI）

**真机冒烟（登录态，人工清单）**
1. 退出 dsh → az8 login → 启动 dsh → 面板无 auth-expired
2. 画板页：项目切换 / 分组渲染 / 节点详情 / deep link 落点正确
3. 生成链路：引用图上传 → generate → 血缘链两端可见（画板浮层 + 资产抽屉 + 运行详情）
4. az8_canvas：createNote/rename/group 在 studio 网页可见；deleteNode 无 confirm 被拒、有 confirm 生效且可 undo
5. 竞态回归：dsh 运行中连续手动 az8 projects list ×10 → 插件功能不崩（允许外部报错）
6. v1 状态文件启动 → 迁移成功且旧资产/运行全在

### 14.7 实现顺序

1. store v2 + 迁移 + 单测 → 2. orchestrator 单飞队列/TTL + 单测 → 3. az8_canvas 工具 + 契约测
→ 4. panel canvas 路由 + client 四页签/血缘 UI → 5. 更名 + locale → 6. 真机冒烟全清单 →
7. 回写 §14.3 操作名与 §14.4 deep link 实测结论 → 8. 发版 0.3.0（minor bump）
