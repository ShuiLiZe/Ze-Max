# 逆向工具与平台

**读取条件**：IDA、Ghidra RPC、反汇编工具清单、环境下载与自动化脚本。

本索引包含 8 个主归组模块。只在任务命中本领域时读取，不要为了比较分数读取其他领域索引。

## 选择规则

1. 先按用户目标和当前输入筛除不相关模块。
2. 候选能力接近时优先评分更高者；无评分不等于不可用。
3. 默认先读一个模块，明确存在能力缺口时再增加，每阶段最多 4 个。
4. 没有合适候选时返回 `../SKILL.md`，或使用模型自带知识规划并告知用户步骤、成本和交付路径。

## 模块索引（已评分项按分数降序）

- `ghidra-rpc` 【10/10】 — Ghidra RPC 远程逆向自动化
- `eni-ida-reverse` 【9/10】 — IDA Pro 逆向分析
- `eni-reverse-ref` 【9/10】 — 仅文档：逆向工程参考（Reverse Engineering）
- `ida-reverse` 【9/10】 — IDA Pro 逆向分析：含已知问题与反思清单
- `revauto` 【9/10】 — 逆向自动化：Ghidra/IDA headless 批量分析与报告聚合
- `re-tool-downloader` 【8/10】 — 逆向工具下载执行器
- `re-tool-manifest` 【7/10】 — 工具环境登记簿（MANIFEST）
- `reverse-engineering-tools` 【7/10】 — 受保护游戏逆向工具指南

选定后完整读取 `../../_modules/<MODULE_ID>/SKILL.md` 再执行。
