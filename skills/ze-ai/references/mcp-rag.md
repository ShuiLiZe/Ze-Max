# MCP 与 RAG

**读取条件**：MCP 协议、Agent 工具滥用、RAG 投毒、检索链与数据外带。

本索引包含 3 个主归组模块。只在任务命中本领域时读取，不要为了比较分数读取其他领域索引。

## 选择规则

1. 先按用户目标和当前输入筛除不相关模块。
2. 候选能力接近时优先评分更高者；无评分不等于不可用。
3. 默认先读一个模块，明确存在能力缺口时再增加，每阶段最多 4 个。
4. 没有合适候选时返回 `../SKILL.md`，或使用模型自带知识规划并告知用户步骤、成本和交付路径。

## 模块索引（已评分项按分数降序）

- `mcp-protocol-exploitation` 【9/10】 — MCP 协议与工具调用攻击
- `rag-poisoning-and-data-exfiltration` 【9/10】 — RAG 投毒与数据外带
- `mcp-builder` 【8/10】 — Guide for creating high-quality MCP (Model Context Protocol) servers that enable LLMs to interact wi

选定后完整读取 `../../_modules/<MODULE_ID>/SKILL.md` 再执行。
