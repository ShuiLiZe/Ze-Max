# 协议、API 与 Web 运行时

**读取条件**：TCP/UDP、自定义协议、API 签名、HAR、JavaScript、WebCrypto、WebSocket/gRPC 与流量还原。

本索引包含 10 个主归组模块。只在任务命中本领域时读取，不要为了比较分数读取其他领域索引。

## 选择规则

1. 先按用户目标和当前输入筛除不相关模块。
2. 候选能力接近时优先评分更高者；无评分不等于不可用。
3. 默认先读一个模块，明确存在能力缺口时再增加，每阶段最多 4 个。
4. 没有合适候选时返回 `../SKILL.md`，或使用模型自带知识规划并告知用户步骤、成本和交付路径。

## 模块索引（已评分项按分数降序）

- `gangtise-copilot` 【9/10】 — One-stop installer and companion for the full Gangtise (岗底斯投研) OpenAPI skill suite — 19 official ski
- `js-reverse` 【9/10】 — JavaScript 逆向：混淆还原、签名/HMAC 定位、浏览器环境补丁与前端加密提取
- `protocol-reverse-engineering` 【9/10】 — 协议逆向（封包分析/解析/文档化）
- `reverse-engineering-api` 【9/10】 — Web API 逆向生成 Python 客户端
- `capture-screen` 【8/10】 — Programmatic screenshot capture on macOS. Find window IDs with Swift CGWindowListCopyWindowInfo, con
- `eni-js-reverse` 【8/10】 — 仅文档：js-reverse-mcp 前端 JS 逆向（签名链路定位/页面取证/补环境复现）
- `wasmrev` 【8/10】 — WebAssembly 逆向：wasm/WAT 互转与反编译
- `webrev` 【8/10】 — Web 逆向：JS bundle 还原、接口签名与指纹
- `re-flow-capture` 【7/10】 — 网络抓包（Wireshark/Fiddler/Frida）
- `protocol-analysis` 【6/10】 — 协议分析：抓包、pcap/HAR 证据与 TLS/QUIC 分层定位

选定后完整读取 `../../_modules/<MODULE_ID>/SKILL.md` 再执行。
