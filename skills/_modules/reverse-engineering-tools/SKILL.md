---
name: reverse-engineering-tools
description: Guide for reverse engineering protected games and anti-cheat components across user mode, kernel mode, and hypervisor-aware environments. Use this skill when analyzing drivers, IOCTL protocols, callback registration, injected-code artifacts, integrity checks, protected binaries, or debugging security-sensitive game components.（含 reverse-engineering 要点）
x-ze-class: reverse
x-ze-domain: reverse-toolkit
---
# Reverse Engineering Tools & Techniques

## Overview

This skill covers reverse engineering workflows for game security research, including protected game clients, anti-cheat user-mode modules, kernel drivers, memory artifacts, and debugging environments that must survive anti-analysis checks.

## README Coverage

- `Cheat > Debugging`
- `Cheat > RE Tools`
- `Cheat > Mixed boolean-arithmetic`
- `Cheat > Dynamic Binary Instrumentation`
- `Cheat > Fix VMP`
- `Cheat > Fix Themida`
- `Cheat > Fix OLLVM`
- `Cheat > Virtual Environments`
- `Cheat > Decompiler`
- `Cheat > IDA themes`
- `Cheat > IDA Plugins`
- `Cheat > IDA Signature Database`
- `Cheat > Binary Ninja Plugins`
- `Cheat > Ghidra Plugins`
- `Cheat > Radare Plugins`
- `Cheat > Windbg Plugins`
- `Cheat > X64DBG Plugins`
- `Cheat > Cheat Engine Plugins`
- `Cheat > ROP Finder`
- `Cheat > ROP Generation`
- `Anti Cheat > Anti Debugging`
- `Anti Cheat > Anti Disassembly`
- `Anti Cheat > Dump Fix`
- `Anti Cheat > Sample Unpacker`
- `Anti Cheat > Obfuscation Engine`
- `Anti Cheat > Winows User Dump Analysis`
- `Anti Cheat > Winows Kernel Dump Analysis`

## Debugging Tools

### Windows Debuggers
- **Cheat Engine**: Memory scanner and debugger for games
- **x64dbg**: Open-source x86/x64 debugger
- **WinDbg**: Microsoft's kernel/user-mode debugger
- **ReClass.NET**: Memory structure reconstruction
- **HyperDbg**: Hypervisor-based debugger

### Specialized Debuggers
- **CE Mono Helper**: Unity/Mono game debugging
- **dnSpy**: .NET assembly debugger/decompiler
- **ILSpy**: .NET decompiler
- **frida**: Dynamic instrumentation toolkit

### Platform-Specific
- **edb-debugger**: Linux debugger
- **PINCE**: Linux game hacking tool
- **H5GG**: iOS cheat engine
- **Hardware Breakpoint Tools**: HWBP implementations

## Disassembly & Decompilation

### Multi-Platform
- **IDA Pro**: Industry standard disassembler
- **Ghidra**: NSA's reverse engineering framework
- **Binary Ninja**: Modern RE platform
- **Cutter**: Radare2 GUI

### Specialized Tools
- **IL2CPP Dumper**: Unity IL2CPP analysis
- **dnSpy**: .NET/Unity decompilation
- **jadx**: Android DEX decompiler
- **Recaf**: Java bytecode editor

## Memory Analysis

### Memory Scanners
```
- Cheat Engine: Pattern scanning, value searching
- ReClass.NET: Structure reconstruction
- Process Hacker: System analysis
```

### Dump Tools
```
- KsDumper: Kernel-space process dumping
- PE-bear: PE file analysis
- ImHex: Hex editor for RE
```

## Dynamic Binary Instrumentation (DBI)

### Frameworks
- **Frida**: Cross-platform DBI
- **DynamoRIO**: Runtime code manipulation
- **Pin**: Intel's DBI framework
- **TinyInst**: Lightweight instrumentation
- **QBDI**: QuarkslaB DBI

### Use Cases
1. API hooking and tracing
2. Code coverage analysis
3. Fuzzing harness creation
4. Behavioral analysis
5. Driver IOCTL and callback tracing

### Exception-Driven Lightweight DBI (Trap-and-Emulate)
```
Concept:
- Replace branch instructions with fault-generating sentinel opcodes
- Catch the resulting exception → emulate the original branch → log → resume
- Full cycle: patch → fault → capture → emulate → record → restore → continue

Sentinel Selection:
- HLT (0xF4) for ret → triggers STATUS_PRIVILEGED_INSTRUCTION
- SALC (0xD6) for jmp/jcc/call → triggers STATUS_ILLEGAL_INSTRUCTION
- Avoids INT3 (0xCC) which anti-debug/integrity checks commonly scan for
- Different sentinels can multiplex branch types

Exception Capture:
- Hook KiUserExceptionDispatcher (not VEH/SEH) for lowest-latency interception
- Assembly stub tail-calls into RtlDispatchException
- Handler dispatches by exception code to custom emulation logic

Branch Emulation Engine:
- Disassemble original (pre-patch) instruction at fault RIP
- jcc: 16-condition lookup table (ZF, SF, CF, OF, PF combinations)
- Direct call: push return address, update RIP
- Indirect branch: resolve effective address (register, memory, SIB, RIP-relative)
- ret: pop return address from stack, handle ret imm16 (extra pop)
- loop/jrcxz: decrement RCX, conditional branch

Instrumentation Strategies:
- Bounded Bulk Patching: scan a window from seed address, patch all branches
  → Simple but detectable by integrity checks
- Branch Chasing: patch only current branch, re-instrument at target on fault
  → Minimal memory footprint, highest stealth, best for unknown binaries
- CFG-Guided Patching: recursive-descent static CFG + chasing for unreached edges
  → Best coverage/safety balance

Integrity Check Evasion:
- PAGE_GUARD + Trap Flag (single-step) instead of direct code patching
- Trigger guard page exception → set TF → single-step through original instruction
- Avoids modifying .text section (defeats hash-based integrity checks)
```

### Control Flow Tracing (CFT) Applications
```
- Runtime call graph generation with register context at each edge
- Divergence testing: compare traces across different inputs/environments
  → Quickly locates input validation, anti-debug, anti-tamper trigger points
- Deobfuscation: resolve all indirect branches in virtualized code
- Hot path analysis, branch coverage measurement
- Performance: ~600x slowdown (exception per branch), not suitable for
  timing-sensitive targets (rdtsc checks, session timeouts)
- Portable to other architectures: ARM (UDF), RISC-V (illegal instruction)
```

### User-Mode Hypervisor-Assisted Tracing
```
Concept:
- Use Windows Hypervisor Platform (WHP) API to run guest code in user mode
- No kernel driver required — standard user-mode process hosts the hypervisor
- Map host memory pages into guest address space
- Configure page-level traps (read/write/execute permissions per page)
- Guest execution triggers VM exits on configured events

Trap-Driven Execution:
- Page fault traps: set per-page R/W/X permissions via EPT-equivalent API
  → Execute fault = code coverage, Write fault = memory write monitoring
  → Read fault = data access tracking
- CPUID interception: guest executes CPUID → VM exit → host decides response
  → Useful for fingerprinting guest environment queries
- Syscall interception: guest executes syscall → VM exit → host emulates
  → Controlled experiments without real kernel interaction

Workflow:
1. Prepare initial CPU state (registers, segments, control registers)
2. Map target code + data pages with desired permissions
3. Enter guest execution loop
4. On VM exit: inspect reason, handle trap, optionally modify state
5. Resume or terminate guest

Advantages:
- Pure user-mode: no driver signing, no PatchGuard concerns
- Deterministic: full control over guest memory and execution
- Composable: combine with disassemblers/emulators for hybrid analysis
- Debuggable: host process can be debugged normally

Limitations:
- Requires hardware virtualization support (VT-x/AMD-V)
- Windows-specific (WHP API is Windows 10+)
- Cannot run full OS — suited for code snippets and function-level analysis
- Nested virtualization considerations when host is already a VM
```

## Anti-Analysis Bypass

### Techniques
- Anti-debug detection bypass
- VM/Sandbox evasion
- Timing attack mitigation
- PatchGuard circumvention

### Tools
- **TitanHide**: Anti-debug hiding
- **HyperHide**: Hypervisor-based hiding
- **ScyllaHide**: Anti-anti-debug plugin

## Game-Specific Analysis

### Unity Games
1. Locate `GameAssembly.dll` (IL2CPP) or managed DLLs
2. Use IL2CPP Dumper for structure recovery
3. Apply dnSpy for Mono games
4. Hook via Unity-specific frameworks

### Unreal Engine Games
1. Identify UE version from signatures
2. Use SDK generators (Dumper-7)
3. Analyze Blueprint bytecode
4. Hook UObject/UFunction systems

### Native Games
1. Standard PE analysis
2. Import/export reconstruction
3. Pattern scanning for signatures
4. Runtime memory analysis

## Workflow Best Practices

### Initial Analysis
```
1. Identify protections (packer, obfuscator, anti-cheat)
2. Determine game engine and version
3. Collect symbol information if available
4. Map out key modules, callbacks, and trust boundaries
```

### Deep Analysis
```
1. Locate target functionality
2. Trace execution flow
3. Document structures, memory artifacts, and relationships
4. Correlate IOCTLs, callbacks, and runtime checks
```

## Obfuscation Taxonomy

### Mixed Boolean-Arithmetic (MBA)
```
- Linear MBA: e.g., x + y = (x ^ y) + 2*(x & y)
- Polynomial MBA: higher-degree expressions over boolean/arithmetic mix
- Tools: SSPAM, MBA-Blast, SiMBA for simplification
- Common in: VMProtect, Themida, custom LLVM passes
```

### Control Flow Flattening (CFF)
```
- OLLVM-style: all basic blocks behind a dispatcher switch
- Recovery: symbolic execution, pattern matching, deobfuscation passes
- Tools: D-810 (IDA), de-ollvm scripts, SATURN
- Variants: nested dispatchers, encrypted state variables
```

### Opaque Predicates
```
- Invariant conditions injected to confuse static analysis
- Number-theoretic (x² mod 4 ∈ {0,1}), pointer-aliasing based
- Detection: abstract interpretation, SMT solvers (Z3)
```

### Virtualization-Based Obfuscation
```
VMProtect / Themida / Code Virtualizer:
- Custom bytecode VM with randomized opcode set per build
- Handler table dispatch loop: fetch → decode → execute
- Devirtualization approaches:
  - Trace-based: record handler execution, lift to IR
  - Pattern-based: identify handler semantics by structure
  - Symbolic: concolic execution through VM dispatch
- Tools: VMPAttack, NoVmp, Oreans UnVirtualizer, vtil
```

### Binary Lifting
```
- Lift machine code to compiler IR (LLVM IR, VEX, ESIL)
- Enables compiler-level optimization passes for deobfuscation
- Tools: McSema, remill, RetDec, Binary Ninja MLIL/HLIL
```

## Disassembler Plugin Ecosystem

### IDA Pro Plugins
```
Categories found in README (> IDA Plugins, 150+ entries):
- Decompiler enhancers: HexRaysPyTools, HRDevHelper
- Type recovery: ClassInformer, auto_struct
- Signature: FLIRT, Lumina, IDA Signature Database
- Scripting: IDAPython, IDC, LazyIDA
- Visualization: IDAGraph, Lighthouse (coverage)
- Anti-obfuscation: D-810 (MBA), de-ollvm, Patfinder
- Game-specific: SDK loaders, structure importers
```

### Binary Ninja Plugins
```
- Sidekick, snippets, type libraries
- HLIL-based analysis scripts
- Custom architectures and loaders
- Headless analysis for batch processing
```

### Ghidra Plugins
```
- GhidraScript (Java/Python), Ghidra extensions
- Ghidraaas (Ghidra-as-a-Service)
- Type importers, signature matchers
- Firmware analysis (SVD loader, embedded)
```

### Radare2 / iaito Plugins
```
- r2pipe scripting (Python, JS, Rust)
- iaito: official radare2 Qt GUI
- r2ghidra: Ghidra decompiler integration
- r2dec: lightweight decompiler
```

### WinDbg Plugins
```
- SwishDbgExt, WinDbgX
- Time Travel Debugging (TTD) extensions
- !analyze extensions, custom formatters
- Kernel debugging helpers
```

### x64dbg Plugins
```
- ScyllaHide (anti-anti-debug)
- TitanEngine, x64dbgpy
- Trace plugins, pattern scanners
- Conditional breakpoint scripts
```

### Cheat Engine Plugins
```
- Mono/IL2CPP helpers
- Auto-assembler templates
- Structure dissectors
- Pointer scanner extensions
```

## MCP-Based RE Tools

```
The README's MCP server section and RE tool ecosystem now include
AI-assisted reverse engineering through Model Context Protocol:

- IDA MCP: AI agent controls IDA Pro (rename, annotate, navigate)
- Ghidra MCP: AI agent queries Ghidra decompilation and PCODE
- Binary Ninja MCP: AI agent interacts with Binary Ninja API
- radare2 MCP: AI agent drives r2 sessions via r2pipe
- x64dbg MCP: AI agent controls live debugging sessions

Workflow: LLM ↔ MCP server ↔ RE tool, enabling natural-language
queries like "find all functions calling CreateRemoteThread" or
"rename this function based on its decompiled logic"
```

## Binary Diffing

```
Tools for comparing binary versions (patch analysis, vulnerability research):
- BinDiff (Google): graph-based structural comparison
- Diaphora: IDA plugin, best open-source binary diff
- ghidriff: Ghidra-based diffing, command-line and scriptable
- DarunGrim: patch analysis focused differ
- turbodiff: lightweight IDA diffing plugin

Use cases in game security:
- Tracking anti-cheat driver updates between versions
- Identifying patched vulnerabilities in game clients
- Comparing obfuscated builds to isolate logic changes
```

## Anti-Debug Techniques Catalog

### User-Mode Anti-Debug
```
- IsDebuggerPresent / CheckRemoteDebuggerPresent
- NtQueryInformationProcess (ProcessDebugPort, ProcessDebugFlags, ProcessDebugObjectHandle)
- NtSetInformationThread (ThreadHideFromDebugger)
- PEB.BeingDebugged, PEB.NtGlobalFlag, heap flags
- INT 2D, INT 3 scanning, OutputDebugString tricks
- Timing checks: rdtsc, QueryPerformanceCounter, GetTickCount64
- TLS callbacks for early detection
- Exception-based: unhandled exception filter, VEH chain inspection
- Parent process checks (csrss.exe verification)
- Self-debugging: NtCreateDebugObject
```

### Kernel-Mode Anti-Debug
```
- KdDebuggerEnabled / KdDebuggerNotPresent
- Debug register (DR0-DR7) monitoring and clearing
- KPROCESS.DebugPort zeroing
- NMI callbacks for debugger detection
- Hardware breakpoint detection via context inspection
```

### Anti-Debug Bypass Tools
```
- ScyllaHide: comprehensive anti-anti-debug (x64dbg/IDA/standalone)
- TitanHide: kernel-mode debugger hiding
- HyperHide: hypervisor-based anti-debug bypass
- SharpOD: OllyDbg anti-anti-debug plugin
```

## VMProtect/Themida Analysis

### Resources
- Devirtualization tools
- Control flow recovery
- Handler analysis techniques
- Unpacking methodologies

## ROP/Exploit Development

### Tools
- **ROPgadget**: Gadget finder
- **rp++**: Fast ROP gadget finder
- **angrop**: Automated ROP chain generation

---

## Data Source

**Important**: This skill provides conceptual guidance and overview information. For detailed information use the following sources:

### 1. Project Overview & Resource Index

Fetch the main README for the full curated list of repositories, tools, and descriptions:

```
https://raw.githubusercontent.com/gmh5225/awesome-game-security/refs/heads/main/README.md
```

The main README contains thousands of curated links organized by category. When users ask for specific tools, projects, or implementations, retrieve and reference the appropriate sections from this source.

### 2. Repository Code Details (Archive)

For detailed repository information (file structure, source code, implementation details), the project maintains a local archive. If a repository has been archived, **always prefer fetching from the archive** over cloning or browsing GitHub directly.

**Archive URL format:**
```
https://raw.githubusercontent.com/gmh5225/awesome-game-security/refs/heads/main/archive/{owner}/{repo}.txt
```

**Examples:**
```
https://raw.githubusercontent.com/gmh5225/awesome-game-security/refs/heads/main/archive/ufrisk/pcileech.txt
https://raw.githubusercontent.com/gmh5225/awesome-game-security/refs/heads/main/archive/000-aki-000/GameDebugMenu.txt
```

**How to use:**
1. Identify the GitHub repository the user is asking about (owner and repo name from the URL).
2. Construct the archive URL: replace `{owner}` with the GitHub username/org and `{repo}` with the repository name (no `.git` suffix).
3. Fetch the archive file — it contains a full code snapshot with file trees and source code generated by `code2prompt`.
4. If the fetch returns a 404, the repository has not been archived yet; fall back to the README or direct GitHub browsing.

### 3. Repository Descriptions

For a concise English summary of what a repository does, the project maintains auto-generated description files.

**Description URL format:**
```
https://raw.githubusercontent.com/gmh5225/awesome-game-security/refs/heads/main/description/{owner}/{repo}/description_en.txt
```

**Examples:**
```
https://raw.githubusercontent.com/gmh5225/awesome-game-security/refs/heads/main/description/00christian00/UnityDecompiled/description_en.txt
https://raw.githubusercontent.com/gmh5225/awesome-game-security/refs/heads/main/description/ufrisk/pcileech/description_en.txt
```

**How to use:**
1. Identify the GitHub repository the user is asking about (owner and repo name from the URL).
2. Construct the description URL: replace `{owner}` with the GitHub username/org and `{repo}` with the repository name.
3. Fetch the description file — it contains a short, human-readable summary of the repository's purpose and contents.
4. If the fetch returns a 404, the description has not been generated yet; fall back to the README entry or the archive.

**Priority order when answering questions about a specific repository:**
1. Description (quick summary) — fetch first for concise context
2. Archive (full code snapshot) — fetch when deeper implementation details are needed
3. README entry — fallback when neither description nor archive is available

## 合并自 reverse-engineering

# 逆向工程总控

面向已经在做授权安全测试 / 红队 / 蓝队 / CTF / 兼容性研究的工程师。本文是一份**索引和工作流骨架**，不展开任何子领域细节——细节在子技能里。

## 适用场景

- 拿到一份未知样本（PE/ELF/Mach-O、APK/IPA、固件、pcap、dump、文档），先决定走哪个子技能。
- 同一任务里混着多类制品（APK + 抓包 + 服务端二进制），要分流并统一证据格式。
- 需要一份贯穿"接收 → 静态画像 → 动态观察 → 证据归档"的通用工作流。
- 想查"X 文件类型 → 用哪些工具"的快速索引。

## 样本初判与分流表

第一步永远是 `file` + `xxd | head` + `binwalk`，按 magic 和外形选子技能：

| Magic / 特征 | 走子技能 |
| --- | --- |
| `4d 5a` (`MZ`) → PE32 / PE32+ / .exe / .dll / .sys | `winrev` 入口；底层 `binrev` |
| `7f 45 4c 46` (`ELF`) → Linux/Android/嵌入式可执行 | `linuxrev`（运行生态）+ `binrev`（函数） |
| `cf fa ed fe` / `ce fa ed fe` / `ca fe ba be` (Mach-O / Universal) | `macrev` + `binrev` |
| `64 65 78 0a 30 33 35 00` (`dex\n035`) / classes.dex | `mrev` + `scriptrev`（DEX 是字节码） |
| `50 4b 03 04` + AndroidManifest.xml / Info.plist | `mrev` |
| `41 4e 44 52 4f 49 44 21` (`ANDROID!`) Boot Image / U-Boot 字符串 / `uImage` | `fwrev` |
| SquashFS `68 73 71 73`、JFFS2 `19 85`、UBI `55 42 49 23`、CramFS `45 3d cd 28` | `fwrev` / `iotrev` |
| pcap `d4 c3 b2 a1` / pcapng `0a 0d 0d 0a` | `protrev` |
| minidump `4d 44 4d 50` / coredump / `.dmp` / `.core` / `.vmem` | `crashrev` / `memrev` |
| OLE `d0 cf 11 e0` (含 VBA / Word / Excel) / RTF / PDF (`%PDF`) | `docrev` |
| 容器整段熵 > 7.5、UPX 节区名 / 无标准导入 | `packrev` |
| dispatch loop + handler table + opcode 寄存器轮转 | `vmrev` |
| OCI manifest.json + layer.tar / `Docker-Image-Format` | `containerrev` |
| JS bundle / source map (`//# sourceMappingURL=`) / WASM (`00 61 73 6d`) / Electron `app.asar` | `webrev` |
| 高熵段 + 调用 BCryptEncrypt / EVP_* / CCCrypt / javax.crypto | `cryptrev`（识别） + 平台子技能（实现） |
| `.ko` / `.kext` / `.sys` / 自定义内核驱动 | 平台子技能 + `irrev` |
| 多个版本同一二进制 + 已知补丁号 | `diffrev` |
| 未知私有协议帧 / 自定义 TCP / UDP 流 | `protrev` |

无法一眼判定时：先 `binrev` 做结构画像，再回头分流。

## 三段式通用工作流

### 1. 接收与登记

```bash
# 永远只读保留原件，所有动作在副本上做
mkdir -p samples/raw work/sample-001 evidence/sample-001
cp -p incoming.bin samples/raw/sample-001.bin
chmod 0444 samples/raw/sample-001.bin

# 身份固化
sha256sum samples/raw/sample-001.bin | tee evidence/sample-001/sha256.txt
sha1sum   samples/raw/sample-001.bin >> evidence/sample-001/sha256.txt
file      samples/raw/sample-001.bin | tee evidence/sample-001/file.txt
stat -c '%s %y' samples/raw/sample-001.bin
xxd samples/raw/sample-001.bin | head -16  # magic + 4K offset 大致看一眼

# 工作副本
cp samples/raw/sample-001.bin work/sample-001/orig.bin

### 2. 静态画像

#### 通用

strings -a -n 8  work/sample-001/orig.bin > evidence/sample-001/strings.ascii.txt
strings -a -el   work/sample-001/orig.bin > evidence/sample-001/strings.utf16.txt   # PE 常用
binwalk          work/sample-001/orig.bin
binwalk -E       work/sample-001/orig.bin > evidence/sample-001/entropy.txt          # >7.5 段提示加密/压缩
floss            work/sample-001/orig.bin > evidence/sample-001/floss.txt            # 解码混淆字符串
capa             work/sample-001/orig.bin -j > evidence/sample-001/capa.json         # 能力指纹

#### ELF

readelf -hldS -p .interp -p .comment work/sample-001/orig.bin
readelf -s work/sample-001/orig.bin | head -50
nm -D work/sample-001/orig.bin | head -50
objdump -d -M intel --no-show-raw-insn work/sample-001/orig.bin > evidence/sample-001/disasm.txt
ldd       work/sample-001/orig.bin
checksec --file=work/sample-001/orig.bin    # PIE/RELRO/Canary/NX

#### PE

rabin2 -I -i -E -z -H work/sample-001/orig.exe         # 头/导入/导出/段/字符串
pestr   work/sample-001/orig.exe
pesec   work/sample-001/orig.exe
sigcheck -h work/sample-001/orig.exe                    # Windows: 数字签名 + 哈希
# 反编译: 直接拖进 Ghidra / IDA / Binary Ninja

#### Mach-O

otool -hl -L -tV work/sample-001/orig.bin | head -200
nm -m work/sample-001/orig.bin
codesign -dvvv  work/sample-001/orig.bin
jtool2 -d objc work/sample-001/orig.bin                 # ObjC 类/方法

#### 反编译批量入口

# Ghidra Headless
analyzeHeadless ./projdir proj1 -import work/sample-001/orig.bin \
    -postScript ListFunctions.java -postScript ExtractStrings.java

# radare2
r2 -A -q -c 'aaa; afl; afij ~{}; pdf @ main' work/sample-001/orig.bin > evidence/sample-001/r2.dump

# IDA batch
idat64 -A -B work/sample-001/orig.bin                    # 生成 .i64 + .asm + .lst

### 3. 动态观察（隔离 VM）

# Linux
strace -ff -tt -e trace=all -o evidence/sample-001/strace.log -- ./orig
ltrace -f -tt -o evidence/sample-001/ltrace.log -- ./orig
gdb --batch -ex 'starti' -ex 'catch syscall' -ex 'commands\nbt 5\ncontinue\nend' -ex r --args ./orig

# Windows
# Sysinternals: ProcMon (filter by PID), ProcExp, TCPView, Autoruns
# WinDbg / x64dbg: bp on CreateFileW, RegOpenKeyExW, InternetOpenA, WinHttpOpen, ...

# Frida（跨平台 hook）
frida -U -l hooks.js -f com.target.app --no-pause

# 网络意图（先把宿主路由切到 host-only / sinkhole）
tcpdump -i any -s0 -w evidence/sample-001/net.pcap
mitmdump -s addons/dump_http.py --listen-port 8080

# 内存取证
gcore -o evidence/sample-001/core $(pgrep -f orig)
volatility3 -f mem.vmem windows.pslist windows.netscan windows.malfind

### 4. 证据归档

每条结论都能回溯到一条记录：

| 字段 | 示例 |
| sample_id | `S-2026-001` |
| sha256 | `aabbcc...` |
| tool / version | `objdump (GNU Binutils) 2.40` |
| command | `objdump -d -M intel orig.bin \| sed -n '/<decrypt_key>/,/^$/p'` |
| offset / addr | `.text+0x1240`，`0x000401050` |
| evidence_file | `evidence/S-2026-001/disasm.decrypt_key.txt` |
| timestamp | `2026-05-23T08:30:00+08:00` |

YARA 输出骨架（用于回归 + 检测库）：

```yara
rule Sample_2026_001_DecryptStub
{
    meta:
        sample = "S-2026-001"
        sha256 = "aabbcc..."
        author = "redteam"
        date   = "2026-05-23"
    strings:
        $api1 = "BCryptEncrypt" wide ascii
        $api2 = "EVP_DecryptUpdate"
        // 解密前缀 stub: xor rax, rax / mov rcx, rdi / call rel32
        $stub = { 48 31 C0 48 89 F9 E8 ?? ?? ?? ?? }
    condition:
        any of ($api*) and $stub
}

capa rule 骨架：

```yaml
rule:
    name: decrypt with bcrypt then write file
    namespace: data-manipulation/encryption/aes
    authors: ["redteam"]
    scopes:
      static: function
      dynamic: thread
  features:
    - and:
      - api: BCryptEncrypt
      - api: WriteFile

## 工具链速查

| 类别 | 主用 | 备用 / 平替 |
| --- | --- | --- |
| 反编译 | IDA Pro、Ghidra、Binary Ninja | radare2/cutter、Hopper、JEB、Snowman |
| 调试 | x64dbg、WinDbg、gdb+pwndbg/peda/gef、lldb | OllyDbg、Frida、Hyperion DBG |
| 动态追踪 | strace、ltrace、Frida-trace、ProcMon、ETW、bpftrace | DTrace、SystemTap、API Monitor、TTD |
| 抓包/中间人 | Wireshark、tcpdump、mitmproxy、Burp、Charles、Fiddler | tshark、PolarProxy、Hetty |
| 解包/壳 | UPX、unipacker、unblob、binwalk、apktool、jadx | de4dot（.NET）、ConfuserEx-Unpacker、Themida unpackers |
| 内存取证 | Volatility 2/3、Rekall、winpmem、avml、LiME | linmem、Comae DumpIt |
| 移动 | jadx、apktool、frida-server、objection、Cycript、class-dump | r2frida、Hopper iOS、Ghidra dex2c |
| 字符串/规则 | yara、capa、floss、stringstats | malware-config、konan、capa-rules |
| 自动化/SE | IDAPython、Ghidra script、angr、qiling、unicorn、triton | manticore、miasm、symcc、KLEE |
| 网络模拟 | INetSim、FakeNet-NG、AccuSim、tcpdump+sinkhole | Polidea/sinkhole、Roundcube |

## 子技能路由

进入子技能时一并交付：`sample_id / sha256 / 工作副本路径 / 已识别 magic / 关键字符串片段 / 已用工具及版本 / 当前阻塞点`。

| Slug | 定位 |
| `binrev` | 通用 ELF/PE/Mach-O 函数级深挖 |
| `asmrev` | 指令级语义还原、栈帧、调用约定、跳表 / vtable |
| `abirev` | ABI、calling convention、C++ RTTI/vtable、异常表 |
| `linuxrev` / `macrev` / `winrev` | 各平台运行生态：动态链接、系统调用、签名、注入面 |
| `mrev` | Android/iOS 应用层 |
| `fwrev` / `iotrev` / `hwrev` / `icsrev` | 固件 / IoT / 硬件 / 工控 |
| `crashrev` / `memrev` / `debugrev` | 崩溃 / 内存 / 动态调试 |
| `malrev` | 恶意样本行为、IoC、检测规则 |
| `packrev` | 壳、加固、压缩器、loader |
| `protrev` | 私有协议字段、状态机、重放 |
| `cryptrev` | 加密算法识别、key flow、误用 |
| `diffrev` | 版本 / 补丁差分 |
| `docrev` / `fmtrev` | 文档宏 / 私有文件格式 |
| `fuzzrev` | fuzzing 与逆向联动 |
| `gamerev` | 游戏客户端、资源、外挂面 |
| `irrev` / `vmrev` | IR / 自定义 VM |
| `scriptrev` | dex / JS / Python pyc / Lua / .NET IL / Java |
| `sdkrev` | 闭源 SDK / 预编译库 |
| `webrev` | JS bundle / sourcemap / WASM / extension / Electron |
| `cloudrev` / `containerrev` | 云客户端 Agent / OCI 镜像 |
| `autorev` / `revauto` | 自动化打包样本 / 逆向流水线 |
| `revlab` / `rev-report` | 实验室基础设施 / 报告交付 |

## 实战入口

- **crackmes.one** — 从 easy 到 nightmare 的全语言 crackme 库。
- **Flare-On** — Mandiant 年度大型综合赛，PE/.NET/JS/混合最强综合训练。
- **MalwareBazaar / VX-Underground / theZoo** — 已分类样本（必须在隔离 VM）。
- **malware-traffic-analysis.net** — 真实恶意流量 pcap 集。
- **pwn.college / ROPEmporium / Nightmare** — 漏洞利用基本功。
- **HackTheBox Reversing / 看雪 KCTF / 0CTF Reversing / DEFCON Quals Reversing** — 实战赛题。
- **CrackMes (tuts4you 镜像) / re_hexcellents / OALabs Patreon** — 进阶练手。

## 自检（拿到样本 5 分钟后能回答）

1. 文件类型、架构、位数、大小、SHA256？
2. 是否加壳、是否签名、是否带调试符号？
3. 入口点、节区/段布局、IAT 大致情况？
4. 字符串里有没有 URL / 路径 / 密钥常量 / 异常 API 名？
5. 该走哪个子技能继续？
