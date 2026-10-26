# 平台目标二进制

**读取条件**：Windows、Linux、macOS 桌面与云 Agent 平台侧原生分析。

本索引包含 4 个主归组模块。只在任务命中本领域时读取，不要为了比较分数读取其他领域索引。

## 选择规则

1. 先按用户目标和当前输入筛除不相关模块。
2. 候选能力接近时优先评分更高者；无评分不等于不可用。
3. 默认先读一个模块，明确存在能力缺口时再增加，每阶段最多 4 个。
4. 没有合适候选时返回 `../SKILL.md`，或使用模型自带知识规划并告知用户步骤、成本和交付路径。

## 模块索引（已评分项按分数降序）

- `macrev` 【9/10】 — macOS 逆向：Mach-O、dyld 共享缓存、XPC 与持久化
- `linuxrev` 【8/10】 — Linux ELF 生态：syscall、procfs 取证与注入面
- `winrev` 【8/10】 — Windows 逆向：PE 加载链、注入与持久化面
- `competitive-platform-analysis` 【7/10】 — >-

选定后完整读取 `../../_modules/<MODULE_ID>/SKILL.md` 再执行。
