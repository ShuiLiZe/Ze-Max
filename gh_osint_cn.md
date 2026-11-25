# GitHub「找人 / 信息收集」仓库清单（国内向）

采集时间：2026-11-16 01:00（Asia/Shanghai）
采集方式：GitHub REST `/search/repositories` + `/repos/{owner}/{repo}`，经 `127.0.0.1:7897` 代理，带 token（账号 `ShuiLiZe`，scopes `gist,repo,workflow`）
数据真实性：star 数、pushed_at 全部来自 API 实时返回，非记忆

---

## 一、社工库 / 隐私泄漏查询（真正的「找别人信息」）

| 仓库 | ★ | 最近推送 | 说明 |
|---|---|---|---|
| `xgit01/sgkrank` | 4438 | 2026-11-15 | 2026 最新免费社工库排行，整理 Telegram 社工库机器人 + 在线站点，含查手机/QQ/微博/快递/身份户籍/开房 |
| `wwwwho/SGK_Sites_and_Bots` | 249 | 2026-11-08 | 免费在线社工库 + Telegram 社工库机器人合集，README 直接列 bot 地址 |
| `loseprivacy/loseprivacy-cli` | 729 | 2022-08-09 | LosePrivacy 命令行 + Python API，`search_qq/phone/identity/email/weiboid/username/password` |
| `qq8e/qq` | 3124 | 2021-11-05 | 8 亿 QQ 绑定数据泄露查询源码（附数据下载地址） |
| `dbugdebug/SGK-bot` | 123 | 2025-10-25 | 与泄漏凭据库交互的机器人集合 |
| `sechacking/sgk` | 107 | 2021-02-20 | 仿 findmima 社工库，Elasticsearch + PHP 自建 |
| `namonakibito/SGK.choice` | 66 | 2026-03-29 | 可用社工库整理 |
| `aznacge/aznacge1` | 35 | 2024-05-16 | 查手机号/身份证/QQ/开房 的库索引 |

## 二、手机号 / 归属地 / 机主

| 仓库 | ★ | 最近推送 | 语言 |
|---|---|---|---|
| `xluohome/phonedata` | 2224 | 2023-11-14 | Go，`phone.dat` 号段库，最后更新 2023-02 |
| `ls0f/phone` | 1083 | 2024-09-24 | Python，归属地库，数据 2023-12 |
| `dannyhu926/phone_location` | 434 | 2026-07-01 | PHP，归属地/运营商/邮编/区号，数据最新 |

## 三、跨平台 OSINT（用户名 / IP / 手机号 追踪）

| 仓库 | ★ | 最近推送 | 说明 |
|---|---|---|---|
| `Lucksi/Mr.Holmes` | 4418 | 2026-02-21 | 全功能 OSINT 工具，用户名/IP/手机号/邮箱多模块 |
| `bayshier/ghosttrack-zh` | 343 | 2026-10-24 | GhostTrack 中文汉化，IP/手机号/用户名追踪，逻辑零改动 |
| `The-Osint-Toolbox/People-Search-OSINT` | 174 | 2026-11-14 | 找人工具索引（偏 UK） |
| `bayshier/awesome-osint-arsenal-zh` | 64 | 2026-10-24 | 753 个 OSINT 工具的汉化索引，一键安装脚本 |

## 四、资产向「信息收集」（不是找人，是收目标资产）

| 仓库 | ★ | 最近推送 | 说明 |
|---|---|---|---|
| `guchangan1/All-Defense-Tool` | 8278 | 2026-11-09 | 攻防武器总集，子域名/目录/端口/中间件/免杀/社工钓鱼 |
| `0x727/ShuiZe_0x727` | 4019 | 2024-06-13 | 信息收集自动化（水泽） |
| `rabbitmask/AssetsHunter` | 500 | 2026-05-09 | 资产狩猎框架 |
| `kracer127/SiteScan` | 424 | 2023-10-31 | 域名/IP 历史、nmap、子域名、旁站、whois、备案、CDN |
| `TideSec/FuzzScanner` | 1003 | 2020-06-22 | 子域名/端口/C 段/敏感目录批量搜集 |

---

## 五、可复用的搜索脚本

`D:\workspaces\Ze-Max\gh_search.py`：

```powershell
$env:GITHUB_TOKEN = [Environment]::GetEnvironmentVariable("HARK_GITHUB_TOKEN","User")
D:\tool\python\python.exe D:\workspaces\Ze-Max\gh_search.py "社工库" "手机号归属地" "信息收集"
```

脚本自带：代理 7897、token 鉴权、star 排序、中文摘要输出、429/403 自动重试。

## 六、踩坑记录

- 无 token 时 GitHub `/search/repositories` 限 10 次/分钟，会 403。
- `gh search repos --json` 的字段是 `stargazersCount`（不是 `stargazerCount`）。
- `gh.exe` 在 `D:\tool\gh\gh.exe`，未 `auth login`；但 `$env:GITHUB_TOKEN` 存在时 `gh` 自动认作已登录。
- 令牌来源：用户环境变量 `HARK_GITHUB_TOKEN`（40 字符，gho_ 前缀，账号 ShuiLiZe，缺 `read:org` scope，查仓库足够）。