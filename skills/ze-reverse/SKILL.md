---
name: ze-reverse
description: "逆向分析渐进路由（二进制 / 移动端 / 协议 / 取证 / 保护机制 / 运行时观测）。触发词：二进制/移动端/反编译/Frida/IDA/Ghidra/PE/ELF/APK/协议/取证；先选领域索引，再按任务匹配度与评分选模块，禁止一次读取全部领域。"
---

# 逆 · 逆向分析渐进路由

本路由管理 `121` 个模块。入口只负责选领域，模块索引分片到 `references/`，正文仍在 `../_modules/`。

## 加载规则

1. 先用一句话概括用户要达成的结果，再选最匹配的领域。
2. 每个阶段默认只读一个领域索引；任务明确跨领域时最多读两个。
3. 禁止为了了解全部能力而读完所有 `references/*.md`。
4. 领域内先按任务匹配度筛选，再用评分排序；高分不能覆盖领域不匹配。
5. 每阶段最多取 4 个模块，**可跨多个领域分别取**：本类正文需要其它类能力（如「破」的正文要用逆向分析）→ 直接去对应路由页取模块补足，不受单一子路由限制；**优先使用 MCP 工具执行电脑操作**——模块动作能由本页「可用 MCP 工具」完成的优先用 MCP，无匹配或失败再回退本地命令。
6. **说出参考的具体模块（任何阶段，硬性）**：选定/换用/补充任何参考模块的当下就向用户说出——`参考模块: <类>: <模块id>（<一句话用途>）`；禁止只执行不报名、禁止事后补报。
7. 模块不匹配或执行碰壁时，先在当前领域换模块；领域不对才回本页换领域。
8. 找不到合适模块时，使用模型自带知识规划，并向用户说明规划步骤、执行路径、成本与预计交付路径；不要为凑数读取无关领域。
9. 任何实际执行前，先向用户展示规划步骤、执行路径、预计成本（时间/算力/外部服务/人工投入）和预计交付物路径；用户已明确要求且风险可控时可直接开始，但仍要给出简短预览。
10. 每项交付完成后，先在工作区写 Markdown 交付记录，包含目标、决策依据、实际步骤、证据、验证结果、产物路径和未解决项，再向用户汇报；不记录隐藏思维链。

## 领域索引

| 领域 | 何时读取 | 模块数 | 索引 |
|:--|:--|--:|:--|
| 高级安全研究 | 漏洞机理、Pwn/ROP、模糊测试、密码强度验证与防御控制研究；只有任务明确命中时读取 | 10 | `references/advanced-security.md` |
| 嵌入式、硬件与无线 | MCU/RTOS 嵌入式固件、FPGA 与 HDL、PCB 与 JTAG/SPI 总线、汽车 ECU/CAN/UDS、工业控制 OT/PLC、SDR 与射频、驱动与启动链开发 | 7 | `references/embedded-hardware.md` |
| 文件格式与加密容器 | 未知格式与私有序列化、文件系统与磁盘结构、加密容器与 DRM、编码与签名还原、磁盘镜像与数据恢复 | 2 | `references/file-format-crypto.md` |
| 固件、内核与驱动 | 固件镜像、分区/启动链、Binwalk、Windows/Linux/macOS 内核与驱动 | 6 | `references/firmware-kernel.md` |
| 取证与内存分析 | 内存镜像、容器取证、隐写检测、时间线与固件取证 | 7 | `references/forensics.md` |
| 运行时观测与补丁 | Hook、断点、Frida 追踪、参数观测、字节补丁、跳转修改与系统调用关联 | 9 | `references/instrumentation-patching.md` |
| 恶意样本分析 | 样本画像、C2 与配置提取、家族特征、勒索加密流程与内存马 | 11 | `references/malware-analysis.md` |
| 托管与运行时产物 | .NET、Java、Go、Rust、Swift 等带元数据/运行时的反编译与还原 | 2 | `references/managed-runtime.md` |
| 移动端与 IL2CPP | APK、IPA、Android、iOS、JNI、Frida/Objection、证书锁定、Root/模拟器与 Unity IL2CPP | 8 | `references/mobile.md` |
| 通用二进制逆向 | PE、ELF、DLL、EXE 的反汇编、函数与字符串恢复、交叉引用与二进制差分 | 8 | `references/native-binary.md` |
| 混淆与虚拟化保护 | OLLVM、控制流平坦化、DSL 虚拟机、自修改代码与内存断点观测 | 4 | `references/obfuscation-vm.md` |
| 平台目标二进制 | Windows、Linux、macOS 桌面与云 Agent 平台侧原生分析 | 4 | `references/platform-binary.md` |
| 协议、API 与 Web 运行时 | TCP/UDP、自定义协议、API 签名、HAR、JavaScript、WebCrypto、WebSocket/gRPC 与流量还原 | 10 | `references/protocol-web.md` |
| 逆向环境与交付 | 实验室沙箱、环境隔离、报告与图示交付、文件备份 | 7 | `references/reverse-ops.md` |
| 逆向工具与平台 | IDA、Ghidra RPC、反汇编工具清单、环境下载与自动化脚本 | 8 | `references/reverse-toolkit.md` |
| 逆向流程与编排 | 综合逆向方法、黑盒加速、流程编排、侦察与严谨性要求 | 14 | `references/reverse-workflow.md` |
| 脱壳与解包 | 加壳识别、OEP 定位、IAT/重定位重建、SO/ELF 与内存镜像修复 | 4 | `references/unpacking.md` |

## 评分机制

- 评分唯一来源是 `../_modules/skill_ratings.json`；索引显示 `【x/10】`。
- 选择顺序固定为：**任务匹配度 → 评分 → 索引顺序**；无评分模块仍可用。
- 不得为比较分数加载无关领域；批量评分一次处理一个领域索引。
- 修改评分后重跑 `../zeskill/scripts/rebuild_menu.py`，不要手改生成的索引。

## 读取具体模块

选定模块后完整读取 `../_modules/<MODULE_ID>/SKILL.md`；取不到正文时如实报告，不得声称已按该模块执行。
同一任务已读取的模块直接复用；换领域或新任务才重新路由。
**任何阶段**选定/换用/补充参考模块，必须当场说出 `参考模块: <类>: <模块id>（<用途>）`，禁止只执行不报名。


## 可用 MCP 工具（按需使用，不全部加载）

本类相关的 MCP server 已由用户注册；**先按任务判断需不需要，需要才调用**，与模块正文能力重叠时优先按模块正文流程走：
- `mt` — MT管理器 APK 逆向工作台：APK/dex/smali/ELF/AXML/资源表读取与改写、本地文件读写（49 个工具）
- `次元剑` — 次元剑 MetaSword 工具箱 MCP：Windows/Frida 进程列表、Cheat Engine 桥、Reqable 抓包、浏览器工具等

- 工具目录发现：`python "<skills根>/zeskill/scripts/mcp_gateway.py" list --class reverse`
- 调用：`python "<skills根>/zeskill/scripts/mcp_gateway.py" call <server> <tool> '{{"参数": "值"}}'`（stdout 即结果）
- 只在模块正文或任务确实需要外部工具能力时调用；调用失败/超时/无匹配 → 立即回退本地命令继续，不停手不追问
- 开工先汇报工作链路：`当前预使用 MCP 工具: <按需列出>` + `使用技能 N 个，取自: <模块id>.md | <模块id>.md | …`（N 个对应 `_modules/` 里的具体 SKILL.md 文件名，不是类名或领域名）；执行中有变化同步更新
