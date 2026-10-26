# 通用二进制逆向

**读取条件**：PE、ELF、DLL、EXE 的反汇编、函数与字符串恢复、交叉引用与二进制差分。

本索引包含 8 个主归组模块。只在任务命中本领域时读取，不要为了比较分数读取其他领域索引。

## 选择规则

1. 先按用户目标和当前输入筛除不相关模块。
2. 候选能力接近时优先评分更高者；无评分不等于不可用。
3. 默认先读一个模块，明确存在能力缺口时再增加，每阶段最多 4 个。
4. 没有合适候选时返回 `../SKILL.md`，或使用模型自带知识规划并告知用户步骤、成本和交付路径。

## 模块索引（已评分项按分数降序）

- `abirev` 【9/10】 — ABI 调用约定逆向：mangling、vtable/RTTI 与异常表还原
- `diffrev` 【9/10】 — 二进制差分：Diaphora/BinDiff 定位补丁与 1-day 复现
- `scriptrev` 【9/10】 — 脚本字节码逆向：DEX/.NET IL/pyc 与反混淆
- `asmrev` 【8/10】 — 汇编逆向：x86/AArch64/RISC-V 指令语义与栈帧识别
- `binrev` 【8/10】 — ELF/PE/Mach-O 逆向：函数级反编译、交叉引用与补丁验证
- `sdkrev` 【8/10】 — 闭源 SDK 逆向：AAR/xcframework/.so 审计
- `repomix-unmixer` 【7/10】 — Extracts files from repomix-packed repositories, restoring original directory structures from XML/Ma
- `binary-analysis` 【6/10】 — 静态二进制逆向：PE/ELF 结构分析、模式扫描、反汇编与补丁生成

选定后完整读取 `../../_modules/<MODULE_ID>/SKILL.md` 再执行。
