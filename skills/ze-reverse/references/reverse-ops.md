# 逆向环境与交付

**读取条件**：实验室沙箱、环境隔离、报告与图示交付、文件备份。

本索引包含 7 个主归组模块。只在任务命中本领域时读取，不要为了比较分数读取其他领域索引。

## 选择规则

1. 先按用户目标和当前输入筛除不相关模块。
2. 候选能力接近时优先评分更高者；无评分不等于不可用。
3. 默认先读一个模块，明确存在能力缺口时再增加，每阶段最多 4 个。
4. 没有合适候选时返回 `../SKILL.md`，或使用模型自带知识规划并告知用户步骤、成本和交付路径。

## 模块索引（已评分项按分数降序）

- `rev-report` 【9/10】 — 逆向报告收口：报告骨架、IOC/STIX 输出与 ATT&CK
- `revlab` 【9/10】 — 逆向实验室：VM 编排、FLARE-VM 与网络隔离
- `eni-diagram` 【8/10】 — 从自然语言/代码/schema 生成、校验并渲染图表
- `re-env-sandbox` 【8/10】 — 逆向隔离环境（虚拟机/快照/断网）
- `cli-demo-generator` 【6/10】 — Generates professional animated CLI demos as GIFs using VHS terminal recordings. Handles tape file c
- `competitive-report-structure` 【6/10】 — >-

选定后完整读取 `../../_modules/<MODULE_ID>/SKILL.md` 再执行。
