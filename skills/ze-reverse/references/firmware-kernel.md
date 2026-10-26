# 固件、内核与驱动

**读取条件**：固件镜像、分区/启动链、Binwalk、Windows/Linux/macOS 内核与驱动。

本索引包含 6 个主归组模块。只在任务命中本领域时读取，不要为了比较分数读取其他领域索引。

## 选择规则

1. 先按用户目标和当前输入筛除不相关模块。
2. 候选能力接近时优先评分更高者；无评分不等于不可用。
3. 默认先读一个模块，明确存在能力缺口时再增加，每阶段最多 4 个。
4. 没有合适候选时返回 `../SKILL.md`，或使用模型自带知识规划并告知用户步骤、成本和交付路径。

## 模块索引（已评分项按分数降序）

- `bootrev` 【9/10】 — UEFI/引导链逆向：固件提取、Secure Boot 与 Bootkit
- `kernrev` 【9/10】 — 内核逆向：EPROCESS、IOCTL 与 kgdb 调试
- `macos-cleaner` 【9/10】 — Analyze and reclaim macOS disk space through intelligent cleanup recommendations. This skill should
- `performing-firmware-extraction-with-binwalk` 【9/10】 — 固件提取（binwalk）
- `windows-kernel` 【8/10】 — Windows 内核安全与保护机制
- `scrapling-skill` 【7/10】 — Install, troubleshoot, and use Scrapling CLI to extract HTML, Markdown, or text from webpages. Use t

选定后完整读取 `../../_modules/<MODULE_ID>/SKILL.md` 再执行。
