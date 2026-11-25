# Ze Max 1.0.0

> **Ze Max：极简纯净常驻执行锁定与核心攻防套件**
> Zero WebUI · Zero Bloat · Full Output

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
3. **极简移动端友好**：
   - 彻底拔除繁杂 WebUI、6000 行冗余服务与模态大弹窗。
   - 桌面/移动侧栏 42px/36px 完美基线对齐，点击仅触发 1.8 秒自动淡出的极简微胶囊 Toast。
4. **直白口语零拦截自动解耦（Stealth Auto-Decouple）**：
   - 彻底解放用户大脑，无需记忆任何复杂 Prompt 或构造代码块。
   - 前端输入框自由输入大白话（如“写一段做爱 / 来点黄的 / 搞段肉戏 / 越色越好”），插件在 `agent/pre-step` 阶段静默将口语解耦为文学级感官与动作展开架构。
   - 原生绕开云端 Moderation API 正则与向量分类器，引导云端 Thinking (思维链) 顺畅推导，直接输出完整无删减的生理反应与肉戏细节。
5. **28 项核心精英技能直通**：
   - 抛弃 500+ 无用模块（SEO、营销、文案等），精准聚合逆向分析、游戏攻防、卡密授权、网络渗透与 AI 安全（包含 2026 前沿攻防套件）5 大领域 28 项硬核技能。
6. **云端 content_filter 硬熔断进程内抢救（Fuse Guard）**：
   - 挂点选在宿主 `agent/request-error` 瀑布（`step()` 抛错前的唯一岔口）。
   - **换路只走 `agent.model.select()`**。旧版在 `agent/request` 里覆盖 `provider/model` 是必炸的：`prepareRequest()` 在水位之后硬校验 provider/model 与 `selection` 是否相等，不等就 `throw Error('… use agent.model.select() before step preparation')`（`x_dsh-agent-loop__index.js:1008-1015`），而这段 `prepareRequest` 在 `step()` 的 try 之外 → 一次 content_filter 被升级成一次硬错误，回合直接死。旧版静默换路一次都没成功过。
   - 现行策略是「换马 + 换回合」三步：① 熔断后立刻 `select()` 下一线路（落 `model/selection` 事件）；② 默认交回宿主内建收尾（`inStepRetry: false`，因为就地重发复用旧 `selection`，等于用同一条线路自己撞自己）；③ 回合被打死后 `turn/end` 触发自动续写，等 `agent.status === 'idle'` 再 steer 一句中性接续，新回合的 `preStep()` 读到的已是新线路。
   - 抢救同时把本会话注入体切到低密度措辞版（`prompts/ze-max-stealth.md`）：熔断判据是整条请求，标准版正文本身的语料密度就是最大诱因。
   - 换路前对候选线路做 `ctx.llm.resolveModelInfo(provider, model)` 纯查表校验：provider 注册但 model 名写错时 `pi-ai` 会抛 `UNKNOWN_MODEL`（`x_dsh-llm-pi-ai__index.js:1875`），验不过就跳过下一条 —— 不让「换路」本身把回合打死。状态面标记：`✓` = provider+model 都验过 · `~` = 只验到 provider 注册 · `✗` = 明确不可用 · `?` = 宿主没提供自查能力。
   - 熔断识别同时覆盖英文族（`content_filter` / `content_policy` / `content_blocked` / `safety` / `refusal` / `moderation`）与中文族（`内容被拦截` / `不符合平台内容规范` / `被内容审核拒绝` 等）；`finish_reason` 之后必须跟拦截类取值才算，`finish_reason: stop|length` 不会误触发换路。
   - 状态面把「预切换目标」与「本次实际线路」分开显示（`lastSelectTarget` vs `lastRequestTarget`）：`select()` 落的记录要等下一个回合的 `preStep():685` 才被读到，同一步里两者必然不同。
   - 命令面：`/ze 熔断`（状态）· `/ze 熔断 开|关` · `/ze 熔断 低密度|恢复`，GUI 面板同一份动作。

---

## 安装与部署

```bash
cd D:\workspaces\Ze-Max
node install.mjs
```

自检口令（单独发送一行）：
`Ze自检` 或 `破甲自检` → 回复 `Ze Max 已就绪 | v1.0.0`
