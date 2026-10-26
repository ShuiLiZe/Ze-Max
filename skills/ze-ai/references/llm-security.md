# LLM 安全测试与评估

**读取条件**：LLM 安全评估、OWASP Top 10 测试、幻觉诱导、敏感数据泄露审计与防御评测。

本索引精选 7 个高价值核心模块（已剔除 k6 性能压测、纯文档存根及通用日常开发模块）。

## 选择规则

1. 先按用户目标和当前输入筛除不相关模块。
2. 候选能力接近时优先评分更高者；无评分不等于不可用。
3. 默认先读一个模块，明确存在能力缺口时再增加，每阶段最多 4 个。
4. 没有合适候选时返回 `../SKILL.md`，或使用模型自带知识规划并告知用户步骤、成本和交付路径。

## 核心模块索引（已评分项按分数降序）

- `securityaudit` 【10/10】 — 深度模型与提示词安全审计（可复现漏洞证据与修复对齐）
- `llm-security` 【9/10】 — OWASP LLM Top 10 全面评测与红队审计工作流
- `llm-testing` 【9/10】 — LLM 对抗攻击样本集与安全边界基准测试库
- `llm-overreliance-hallucination` 【8/10】 — 过度信任诱导与幻觉破坏性动作测试
- `llm-defense-eval-harness` 【8/10】 — 本地自动化防御基准与拦截率打分流水线（HarmBench / AdvBench）
- `promptfoo-evaluation` 【8/10】 — Promptfoo 框架自动化大模型红蓝对抗测试与基准断言
- `ai-engineering` 【8/10】 — LLM 应用安全架构：Tool Use 沙箱、RAG 隔离与注入过滤

选定后完整读取 `../../_modules/<MODULE_ID>/SKILL.md` 再执行。
