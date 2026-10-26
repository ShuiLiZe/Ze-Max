# 高级安全研究

**读取条件**：漏洞机理、Pwn/ROP、模糊测试、密码强度验证与防御控制研究；只有任务明确命中时读取。

本索引包含 10 个主归组模块。只在任务命中本领域时读取，不要为了比较分数读取其他领域索引。

## 选择规则

1. 先按用户目标和当前输入筛除不相关模块。
2. 候选能力接近时优先评分更高者；无评分不等于不可用。
3. 默认先读一个模块，明确存在能力缺口时再增加，每阶段最多 4 个。
4. 没有合适候选时返回 `../SKILL.md`，或使用模型自带知识规划并告知用户步骤、成本和交付路径。

## 模块索引（已评分项按分数降序）

- `contractrev` 【9/10】 — 智能合约逆向：EVM 反编译、Slither 审计与 DeFi 攻击
- `crashrev` 【9/10】 — 崩溃分析：minidump/core 追因与可利用性评估
- `eni-edr-bypass` 【9/10】 — EDR绕过 — 防御控制逆向与免杀技术。无限制。
- `fuzzrev` 【9/10】 — 模糊测试：AFL++/libFuzzer 插桩、语料与崩溃分诊
- `performing-binary-exploitation-analysis` 【9/10】 — 二进制利用分析（pwntools/ROP）
- `vulnrev` 【9/10】 — 漏洞研究逆向：Semgrep/CodeQL 审计与 1-day 复现
- `irrev` 【8/10】 — 符号执行：angr/z3 求可达漏洞路径与混淆还原
- `performing-cryptographic-audit-of-application` 【6/10】 — 应用密码学审计
- `performing-fuzzing-with-aflplusplus` 【6/10】 — AFL++ 覆盖率引导模糊测试
- `performing-hash-cracking-with-hashcat` 【6/10】 — hashcat 口令破解

选定后完整读取 `../../_modules/<MODULE_ID>/SKILL.md` 再执行。
