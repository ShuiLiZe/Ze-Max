# 取证与内存分析

**读取条件**：内存镜像、容器取证、隐写检测、时间线与固件取证。

本索引包含 7 个主归组模块。只在任务命中本领域时读取，不要为了比较分数读取其他领域索引。

## 选择规则

1. 先按用户目标和当前输入筛除不相关模块。
2. 候选能力接近时优先评分更高者；无评分不等于不可用。
3. 默认先读一个模块，明确存在能力缺口时再增加，每阶段最多 4 个。
4. 没有合适候选时返回 `../SKILL.md`，或使用模型自带知识规划并告知用户步骤、成本和交付路径。

## 模块索引（已评分项按分数降序）

- `memrev` 【9/10】 — 内存取证：winpmem/LiME 采集、Volatility 与凭据提取
- `performing-firmware-malware-analysis` 【9/10】 — 固件恶意样本分析
- `performing-static-malware-analysis-with-pe-studio` 【9/10】 — PE 静态恶意样本分析
- `performing-steganography-detection` 【9/10】 — 隐写检测与提取
- `kdev-memory` 【8/10】 — 为长周期工程项目建立持久工程记忆机制。每步完成、踩坑、决策、评分实时落盘到
- `eni-memory-forensics` 【6/10】 — 跨平台进程内存与取证：dump/堆/指针链/签名/结构分析
- `unified-memory` 【6/10】 — Share durable, inspectable context and handoffs between Claude, Codex, Hermes, Cursor, OpenCode, and

选定后完整读取 `../../_modules/<MODULE_ID>/SKILL.md` 再执行。
