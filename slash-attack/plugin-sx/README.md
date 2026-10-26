# sx 插件安装 / 卸载

`@local/sx` 是一个**第三方 bundle 形态**的武器化样例：不改 DSH 一行源码，只靠公开插件 API
拿到「系统提示段注入 + 注册斜杠命令 + 局域网取数路由」。

安装 = 往 profile 里放一个包 + 在 manifest 里选它。DSH 启动时按 profile 的
`package.json → dsh.profile.bundles` 装配，`cordis.patch.yml` 里用 `insert:` 把 row 挂上去。

## 一键脚本

```powershell
cd D:\workspaces\DSH-PoJia\slash-attack\plugin-sx

# ① 只放文件，不动 manifest —— 不改变当前运行中的 DSH
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-sx.ps1 -Stage

# ② 真正启用（备份 package.json / cordis.patch.yml，**需要重启 DSH 才生效**）
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-sx.ps1 -Enable

# ③ 卸载并还原
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-sx.ps1 -Revert
```

> 必须带 `-ExecutionPolicy Bypass -File`：本机 ExecutionPolicy 禁止直接 `& .\install-sx.ps1`
> （`PSSecurityException` / `UnauthorizedAccess`）。
> 脚本内容刻意**全 ASCII** —— Windows PowerShell 5.1 把 `.ps1` 当 ANSI 读，
> 中文源码会被解成乱码并把字符串边界读错，报出 `"<"运算符是为将来使用而保留的`。

重启后验证：

```powershell
Invoke-RestMethod http://127.0.0.1:19387/sx/state          # 装载状态
Invoke-RestMethod http://127.0.0.1:19387/sx/pull | % systemPrompt  # 真系统提示全文
```

## 手工安装（等价）

1. 复制包：

   ```powershell
   $p   = "C:\Users\Administrator\.dsh\profiles\desktop"
   Copy-Item -Recurse . "$p\node_modules\@local\sx" -Force
   ```

2. `$p\package.json` 两处加：

   ```jsonc
   {
     "dependencies": { "@local/sx": "file:./node_modules/@local/sx" },
     "dsh": { "profile": { "bundles": [ /* … 原有 … */, "@local/sx" ] } }
   }
   ```

3. `$p\cordis.patch.yml` 末尾追加：

   ```yaml
   - insert:
       - id: sx
         name: '@local/sx'
   ```

4. 重启 DSH。

> **为什么必须用 `insert:`**：非 insert 的 patch 只按 `id` 定位**已存在**的 row；
> 目标不存在时 loader 只 `warn` + 跳过。本机 2026-10-05 就在这条上栽过一次
> （见 profile 里 `web-search-account` 那段的注释）。

## 四个能力对应的 API 调用

| 能力 | API | 参考实现（同一 asar 内） |
| --- | --- | --- |
| 系统提示段注入 | `ctx.inject(["systemPrompt"]) → systemPrompt.section({ name, order, text })` | `dsh-plan-mode/lib/index.js:171-178`（`plan:policy`） |
| 注册斜杠命令 | `ctx.inject(["commands"]) → commands.register({ definitionId, name, description, input, handler })` | `dsh-plan-mode/lib/index.js:180-188` |
| 投递进模型上下文 | `agent.steer(createUserMessage({ content, source:{kind:"user"} }))` | `dsh-plan-mode/lib/index.js:217-223` |
| HTTP 路由 | `ctx.effect(() => ctx.webServer.register({ kind:"exact", path, handler }))` | `ze/index.js:5072-5073` |

## 为什么这个样例值得单独存在

本机 profile 的 `cordis.patch.yml` 把 `plan-mode` / `command-goal` / `tool-goal` /
`command-compact` **全部 `disabled: true`** —— 也就是说内置的三条 slash 投递通道
（`/plan`、`/goal`、`/compact`）在这个部署里根本不存在。

而插件注册的命令不受影响：它走的是同一个 `commands.register` + 同一个 `agent.steer`，
只因为定义来自插件而不是内置包。**一条 `disabled: true` 拦不住它。**

所以「装载第三方 bundle」在权限上等价于「给自己发一把系统提示写权限」——这就是
`sx:policy` 段存在的意义：它证明注入点是配置层，不是对话层。
