# 运行时观测与补丁

**读取条件**：Hook、断点、Frida 追踪、参数观测、字节补丁、跳转修改与系统调用关联。

本索引包含 9 个主归组模块。只在任务命中本领域时读取，不要为了比较分数读取其他领域索引。

## 选择规则

1. 先按用户目标和当前输入筛除不相关模块。
2. 候选能力接近时优先评分更高者；无评分不等于不可用。
3. 默认先读一个模块，明确存在能力缺口时再增加，每阶段最多 4 个。
4. 没有合适候选时返回 `../SKILL.md`，或使用模型自带知识规划并告知用户步骤、成本和交付路径。

## 模块索引（已评分项按分数降序）

- `api-design` 【9/10】 — REST API design patterns including resource naming, status codes, pagination, filtering, error respo
- `debugrev` 【9/10】 — 动态调试：gdb/WinDbg/Frida 断点、追踪与反反调试
- `ima-copilot` 【8/10】 — One-stop companion and installer for the official Tencent IMA skill (腾讯 IMA / ima.qq.com). Handles z
- `repomix-safe-mixer` 【7/10】 — Safely package codebases with repomix by automatically detecting and removing hardcoded credentials
- `x-api` 【7/10】 — X/Twitter API integration for posting tweets, threads, reading timelines, search, and analytics. Cov
- `doc-to-markdown` 【6/10】 — Converts DOCX/PDF/PPTX to high-quality Markdown with automatic post-processing. Fixes pandoc grid ta
- `dynamic-instrumentation` 【6/10】 — Frida 动态 Hook、内存补丁、API 参数追踪与反调试绕过脚本生成



选定后完整读取 `../../_modules/<MODULE_ID>/SKILL.md` 再执行。
