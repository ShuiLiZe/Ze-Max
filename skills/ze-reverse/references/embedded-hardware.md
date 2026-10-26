# 嵌入式、硬件与无线

**读取条件**：MCU/RTOS 嵌入式固件、FPGA 与 HDL、PCB 与 JTAG/SPI 总线、汽车 ECU/CAN/UDS、工业控制 OT/PLC、SDR 与射频、驱动与启动链开发。

本索引包含 7 个主归组模块。只在任务命中本领域时读取，不要为了比较分数读取其他领域索引。

## 选择规则

1. 先按用户目标和当前输入筛除不相关模块。
2. 候选能力接近时优先评分更高者；无评分不等于不可用。
3. 默认先读一个模块，明确存在能力缺口时再增加，每阶段最多 4 个。
4. 没有合适候选时返回 `../SKILL.md`，或使用模型自带知识规划并告知用户步骤、成本和交付路径。

## 模块索引（已评分项按分数降序）

- `hwrev` 【8/10】 — 硬件逆向：UART/JTAG 定位、闪存直读、glitch 与侧信道
- `icsrev` 【8/10】 — 工控逆向：Modbus/S7Comm/OPC UA 与 PLC 程序还原
- `iotrev` 【8/10】 — IoT 逆向：BLE/Zigbee 抓包、MQTT 云通道与命令字
- `sigrev` 【8/10】 — RF 信号逆向：SDR 采集、调制识别与重放
- `system-security-hardening` 【7/10】 — Linux 系统安全加固与合规检查。对 SSH、内核参数、用户权限、防火墙、审计日志、服务最小化
- `linux-driver-development` 【6/10】 — Linux 驱动：Kbuild、设备树、DMA 与内核调试
- `windows-driver-development` 【6/10】 — Windows 驱动：WDM/KMDF、IRP/IOCTL 排障

选定后完整读取 `../../_modules/<MODULE_ID>/SKILL.md` 再执行。
