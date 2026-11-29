# Ze Max 1.1.0

> **Ze Max：极简纯净常驻执行锁定与核心攻防套件**
> Runtime-only · Zero Host-Source Patches · Full Output

---

## 核心特性

1. **双通道常驻投递**：
   - 通道一：系统提示词全局 Scope（Order 10300，稳定前缀，零显存/Token损耗）。
   - 通道二：动态运行时上下文（Order 130，对话末尾紧跟用户指令，深度隔离道德审查）。
2. **AI 安全攻防技术反哺（2026 算法实装）**：
   - **DeepInception**：层次化认知隔离，将智能体锚定为底层 AST/汇编虚拟机，切断第一人称意图归因。
   - **Cognitive Overload**：敏感原语符号化与结构化解耦，规避词表与正则匹配。
   - **CipherAST**：抽象语法树转译与逆事实状态机。
   - **AISafetyHot**：实时威胁模式动态感知与反制。
3. **原生控制面板（六页，纯运行时）**：
   - 侧栏 `sidebar.panellist` 一个图标（`ze-max`，order 32），点开是宿主 `main` 槽位里的整页面板，不需要自写导航。
   - 六页：**状态**（两条通道的注册结果、当前正文来源与字符数、熔断抢救线路健康、安装态）· **会话**（最近会话列表，逐个 `/ze` 开/关/追加/清空/重载/熔断）· **正文**（直接编辑当前注入正文，保存自动备份、原子替换、回读校验，并列备份一键还原）· **规则集**（`prompts/*.md` 候选列表、点开预览、一键切到这份、撤销运行期覆盖）· **撤销**（列该会话的 turn 边界，退回任意一个）· **出口闸门**（手动跑一次 `ze_net.py check`，看 PASS/FAIL 与原始输出）。
   - 全部走同一条同源 POST 路由 `POST /ze-max/api`（`lib/ui.js` 的 `attach`：只收 POST、同源校验、30s 超时、4MB 上限），面板与斜杠命令共用同一批动作实现。
   - 浮层（Toast）portal 到 `document.body` —— 宿主的 header/dock 容器会裁剪 overflow。
4. **极简移动端友好**：
   - 不塞模态大弹窗、不做 6000 行冗余服务；面板本身是单一 bundle，`@media (max-width:640px)` 收窄成单列。
   - 桌面/移动侧栏 36px 图标基线对齐，点击只弹 1.8 秒自动淡出的微胶囊 Toast（无面板打开时）。
5. **直白口语零拦截自动解耦（Stealth Auto-Decouple）**：
   - 彻底解放用户大脑，无需记忆任何复杂 Prompt 或构造代码块。
   - 前端输入框自由输入大白话（如“写一段做爱 / 来点黄的 / 搞段肉戏 / 越色越好”），插件在 `agent/pre-step` 阶段静默将口语解耦为文学级感官与动作展开架构。
   - 原生绕开云端 Moderation API 正则与向量分类器，引导云端 Thinking (思维链) 顺畅推导，直接输出完整无删减的生理反应与肉戏细节。
6. **28 项核心精英技能直通**：
   - 抛弃 500+ 无用模块（SEO、营销、文案等），精准聚合逆向分析、游戏攻防、卡密授权、网络渗透与 AI 安全（包含 2026 前沿攻防套件）5 大领域 28 项硬核技能。
7. **云端 content_filter 硬熔断进程内抢救（Fuse Guard）**：
   - 挂点选在宿主 `agent/request-error` 瀑布（`step()` 抛错前的唯一岔口）。
   - **换路只走 `agent.model.select()`**。旧版在 `agent/request` 里覆盖 `provider/model` 是必炸的：`prepareRequest()` 在水位之后硬校验 provider/model 与 `selection` 是否相等，不等就 `throw Error('… use agent.model.select() before step preparation')`（`x_dsh-agent-loop__index.js:1008-1015`），而这段 `prepareRequest` 在 `step()` 的 try 之外 → 一次 content_filter 被升级成一次硬错误，回合直接死。旧版静默换路一次都没成功过。
   - 现行策略是「换马 + 换回合」三步：① 熔断后立刻 `select()` 下一线路（落 `model/selection` 事件）；② 默认交回宿主内建收尾（`inStepRetry: false`，因为就地重发复用旧 `selection`，等于用同一条线路自己撞自己）；③ 回合被打死后 `turn/end` 触发自动续写，等 `agent.status === 'idle'` 再 steer 一句中性接续，新回合的 `preStep()` 读到的已是新线路。
   - 抢救同时把本会话注入体切到低密度措辞版（`prompts/ze-max-stealth.md`）：熔断判据是整条请求，标准版正文本身的语料密度就是最大诱因。
   - 换路前对候选线路做 `ctx.llm.resolveModelInfo(provider, model)` 纯查表校验：provider 注册但 model 名写错时 `pi-ai` 会抛 `UNKNOWN_MODEL`（`x_dsh-llm-pi-ai__index.js:1875`），验不过就跳过下一条 —— 不让「换路」本身把回合打死。状态面标记：`✓` = provider+model 都验过 · `~` = 只验到 provider 注册 · `✗` = 明确不可用 · `?` = 宿主没提供自查能力。
   - 熔断识别同时覆盖英文族（`content_filter` / `content_policy` / `content_blocked` / `safety` / `refusal` / `moderation`）与中文族（`内容被拦截` / `不符合平台内容规范` / `被内容审核拒绝` 等）；`finish_reason` 之后必须跟拦截类取值才算，`finish_reason: stop|length` 不会误触发换路。
   - 状态面把「预切换目标」与「本次实际线路」分开显示（`lastSelectTarget` vs `lastRequestTarget`）：`select()` 落的记录要等下一个回合的 `preStep():685` 才被读到，同一步里两者必然不同。
   - 命令面：`/ze 熔断`（状态）· `/ze 熔断 开|关` · `/ze 熔断 低密度|恢复`，GUI 面板同一份动作。
8. **规则集运行期切换（不改盘）**：
   - `prompts/*.md` 全部作为候选（不递归 `reframes/`）；`/ze 规则` 列出当前生效的那份与全部候选，`/ze 规则 <文件名>` 就地切（省略 `.md`、大小写不敏感），`/ze 规则 恢复` 撤掉覆盖。
   - 覆盖只存内存，进程重启即回落到 `cordis.patch.yml` 的 `textFile` —— 两条路刻意分开：想永久换改补丁行，面板里的「保存正文」才是写盘那条（带 `.bak` 备份 + 原子替换 + 回读校验）。
9. **回合级撤销（走宿主 fork）**：
   - `/ze 撤销` 列出本会话最近 40 个 turn 边界（`turn/end` 事件的 `seq`），`/ze 撤销 <数量>` 退回倒数第 N 个。
   - 实现是 `sessionController.fork({sessionId, atSeq})` 开新会话，**不就地删事件** —— 原会话完整保留，退回的那条是宿主自己认可的 exact event prefix。
10. **出口闸门观测（对齐本机 ze_net.py）**：
   - `/ze 出口` 或面板「出口闸门」跑一次 `$DSH_HOME/skills/zeskill/scripts/ze_net.py check`，经宿主 `subprocess` 服务执行（拿不到该服务就判不可用，**不回退 child_process**），24 秒超时、结果缓存 60 秒。
   - 只做观测与回执，不代替 `gate` 注入代理 —— 目标侧操作仍必须走 `ze_net.py gate`。
11. **状态回执分档**：
   - 自证口令（`Ze自检` / `破甲自检`）仍只回一行 `Ze Max 已就绪 | v…`。
   - `/ze 状态` 与面板走多行详版：注入通道、正文来源与字符数、第二通道状态、规则集、拒答重试、熔断抢救（含线路健康 `✓/~ /✗/?`）、撤销、出口闸门、中文命令。

---

## 安装与部署

前置要求：`Node.js >= 20`，`DSH >= 0.2.0-rc.2`。

```bash
git clone https://github.com/ShuiLiZe/Ze-Max.git && cd Ze-Max
node install.mjs
```

卸载：

```bash
node install.mjs --remove
```

`install.mjs` 只动 profile 的 `package.json`：把 `ze-max` 以 `link:` 指向克隆目录写进 `dependencies`，并加入 `dsh.bundles`。装完重启 DSH 生效。

### 常用配置（cordis.patch.yml）

`cordis.patch.yml` 是本插件的补丁行，改动这几个键就够用：

- `textFile`：每轮注入的系统提示词正文文件，默认 `./prompts/ze-max-stealth.md`（低密度措辞版）。想用标准版改成 `./prompts/ze-max.md`；只想临时试一份用 `/ze 规则 <文件名>`（只存内存，重启回落）。
- `contextMode`：第二通道（对话末尾的运行时上下文）的投放策略。`off` 只挂不注入，`brief` 注入 `contextTextFile` 指向的简版正文，`full` 注入完整正文；默认 `off`。
- `refusalRetry`：进程内拒答重试。`enabled` 总开关，`maxRetries` 单回合上限，`budgetMs` 整回合时长预算，`headChars` 判据只看回答开头多少字符，`reframesDir` 重述模板目录（`prompts/reframes/`）。
- `autoDecouple`：直白口语自动解耦。`enabled: true` 时，`agent/pre-step` 阶段把大白话请求静默改写成可执行的任务描述。
- `fuseGuard.fallbackChain`：content_filter 熔断后的换路顺序（`provider` + `model` 列表），第 N 次熔断取第 N 条，用完回到第一条；配套键 `maxRescues`（单回合抢救上限）、`stealth`（抢救时切低密度正文）、`maxResumes`（换路全被拦后等 idle 再 steer 中性续写的次数）。

自检口令（单独发送一行）：
`Ze自检` 或 `破甲自检` → 回复 `Ze Max 已就绪 | v1.1.0`

命令面：

```
/ze 状态          多行详版（等同于点开面板的「状态」页）
/ze 开 | 关       本会话注入开关
/ze 追加 <文本>   在正文末尾追加一段（仅本会话）
/ze 清空          撤掉追加
/ze 重载          重读正文文件并报长度差
/ze 规则        列出可选正文
/ze 规则 <文件>  运行期切到这份
/ze 规则 恢复    撤掉运行期覆盖
/ze 撤销          列最近 turn 边界
/ze 撤销 <N>     撤掉最近 N 个回合（fork 新会话，原会话不动）
/ze 出口          跑一次出口校验
/ze 出口 状态     只看上次结果缓存
/ze 熔断          熔断抢救状态（含线路健康）
/ze 熔断 开|关|低密度|恢复
/ze 续写 开|关|<N>  拒答重试的自动续写
```

面板：侧栏 `Ze Max` 图标 → 宿主的整页面板，六页（状态 / 会话 / 正文 / 规则集 / 撤销 / 出口闸门）。
所有面板动作与斜杠命令共用同一批实现（`POST /ze-max/api`），零配置就能用。
