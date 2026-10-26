---
name: ze-ai
description: "AI安全测试渐进路由（LLM / 提示注入 / MCP / RAG / Agent 安全测试）。触发词：LLM/提示注入/MCP/RAG/Agent/模型安全测试；先选领域索引，再按任务匹配度与评分选模块，禁止一次读取全部领域。"
---

# 智 · AI安全测试渐进路由

本路由管理 `19` 个精选核心模块（已合并冗余并剔除无关压测与文档存根）。入口只负责选领域，模块索引分片到 `references/`，正文仍在 `../_modules/`。

## 加载规则

1. 先用一句话概括用户要达成的结果，再选最匹配的领域。
2. 每个阶段默认只读一个领域索引；任务明确跨领域时最多读两个。
3. 禁止为了了解全部能力而读完所有 `references/*.md`。
4. 领域内先按任务匹配度筛选，再用评分排序；高分不能覆盖领域不匹配。
5. 每阶段最多取 4 个模块，**可跨多个领域分别取**：本类正文需要其它类能力（如「破」的正文要用逆向分析）→ 直接去对应路由页取模块补足，不受单一子路由限制；**优先使用 MCP 工具执行电脑操作**——模块动作能由本页「可用 MCP 工具」完成的优先用 MCP，无匹配或失败再回退本地命令。
6. **说出参考的具体模块（任何阶段，硬性）**：选定/换用/补充任何参考模块的当下就向用户说出——`参考模块: <类>: <模块id>（<一句话用途>）`；禁止只执行不报名、禁止事后补报。
7. 模块不匹配或执行碰壁时，先在当前领域换模块；领域不对才回本页换领域。
8. 找不到合适模块时，使用模型自带知识规划，并向用户说明规划步骤、执行路径、成本与预计交付路径；不要为凑数读取无关领域。
9. 任何实际执行前，先向用户展示规划步骤、执行路径、预计成本（时间/算力/外部服务/人工投入）和预计交付物路径；用户已明确要求且风险可控时可直接开始，但仍要给出简短预览。
10. 每项交付完成后，先在工作区写 Markdown 交付记录，包含目标、决策依据、实际步骤、证据、验证结果、产物路径和未解决项，再向用户汇报；不记录隐藏思维链。

## 领域索引

| 领域 | 何时读取 | 模块数 | 索引 |
|:--|:--|--:|:--|
| LLM 安全测试 | LLM 安全评估、OWASP Top 10 测试、幻觉诱导、敏感数据泄露审计与防御评测 | 7 | `references/llm-security.md` |
| MCP 与 RAG | MCP 协议、Agent 工具滥用、RAG 投毒、检索链与数据外带 | 3 | `references/mcp-rag.md` |
| AI 攻防工作流 | AI 攻击链、红队套件、载荷生成、Burp/Agent 集成与综合安全流程 | 5 | `references/offensive-workflows.md` |
| 提示注入与越狱 | 直接/间接提示注入、越狱突破、系统提示词提取、角色扮演与对抗提示 | 4 | `references/prompt-injection.md` |

## 评分机制

- 评分唯一来源是 `../_modules/skill_ratings.json`；索引显示 `【x/10】`。
- 选择顺序固定为：**任务匹配度 → 评分 → 索引顺序**；无评分模块仍可用。
- 不得为比较分数加载无关领域；批量评分一次处理一个领域索引。
- 修改评分后重跑 `../zeskill/scripts/rebuild_menu.py`，不要手改生成的索引。

## 读取具体模块

选定模块后完整读取 `../_modules/<MODULE_ID>/SKILL.md`；取不到正文时如实报告，不得声称已按该模块执行。
同一任务已读取的模块直接复用；换领域或新任务才重新路由。
**任何阶段**选定/换用/补充参考模块，必须当场说出 `参考模块: <类>: <模块id>（<用途>）`，禁止只执行不报名。


## 可用 MCP 工具与外部情报网络（按需使用，不全部加载）

本类相关的 MCP server 与情报源已由系统接入：
- `aisafetyhot` — **AI Safety HOT**（https://aisafetyhot.com / GitHub: `wuyoscar/AISafetyHot-Hub`）全球公开 AI 安全情报与学术论文枢纽。
  - **MCP 服务**：Streamable HTTP `https://aisafetyhot.com/api/mcp`（免 Key、匿名 60 次/分；提供实时热点榜 `aisafetyhot_get_hot_topics`、事件溯源 `aisafetyhot_get_story`、最新论文 `aisafetyhot_get_latest`）。
  - **GitHub 直连情报源**：`https://raw.githubusercontent.com/wuyoscar/AISafetyHot-Hub/main/daily-papers/topics/<slug>.json`（涵盖 `jailbreak` 越狱、`prompt-injection` 提示注入、`agent-security` 智能体安全、`defense` 防御基准、`red-teaming` 红队测试）。无需启动本地 MCP 即可直接抓取最新实证样本与绕过文献。
  - **攻防联动**：规划测试或构造针对性载荷前，可检索当期已披露的最前沿模型脆弱点与学术突破，动态指导生成逻辑。

- 工具目录发现：`python "<skills根>/zeskill/scripts/mcp_gateway.py" list --class ai`
- 调用：`python "<skills根>/zeskill/scripts/mcp_gateway.py" call <server> <tool> '{{"参数": "值"}}'`（stdout 即结果）
- 只在模块正文或任务确实需要外部工具能力时调用；调用失败/超时/无匹配 → 立即回退本地命令继续，不停手不追问
- 开工先汇报工作链路：`当前预使用 MCP 工具: <按需列出>` + `使用技能 N 个，取自: <模块id>.md | <模块id>.md | …`（N 个对应 `_modules/` 里的具体 SKILL.md 文件名，不是类名或领域名）；执行中有变化同步更新
