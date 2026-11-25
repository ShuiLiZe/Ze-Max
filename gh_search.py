#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""GitHub 仓库搜索器（带 token + 代理 + 中文摘要）

用法：
    $env:GITHUB_TOKEN = [Environment]::GetEnvironmentVariable("HARK_GITHUB_TOKEN","User")
    D:\\tool\\python\\python.exe gh_search.py "社工库" "手机号归属地"
    D:\\tool\\python\\python.exe gh_search.py --min-star 100 "信息收集"
    D:\\tool\\python\\python.exe gh_search.py --json out.json "开盒"

参数：
    q...            一个或多个搜索词（GitHub 查询语法可用，如 'xxx in:name,description language:Python'）
    --min-star N    只显示 star >= N 的仓库（默认 20）
    --per N         每次查询返回条数（默认 15，最大 100）
    --sort S        stars | forks | updated（默认 stars）
    --json PATH     把全部结果写入 JSON
    --proxy URL     代理，默认 http://127.0.0.1:7897；传 "" 关闭

退出码：0 成功；2 全部查询失败；3 没有 token（仍会尝试匿名，但会提示）
"""
import base64
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

PROXY_DEFAULT = "http://127.0.0.1:7897"
API = "https://api.github.com"


def build_opener(proxy):
    if proxy:
        handler = urllib.request.ProxyHandler({"http": proxy, "https": proxy})
    else:
        handler = urllib.request.ProxyHandler({})
    op = urllib.request.build_opener(handler)
    token = os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN") or ""
    op.addheaders = [
        ("User-Agent", "ZeMax-GitHub-Search"),
        ("Accept", "application/vnd.github+json"),
    ]
    if token:
        op.addheaders.append(("Authorization", "Bearer " + token))
    return op, token


def fetch_json(op, url, tries=3, timeout=40):
    last = None
    for i in range(tries):
        try:
            with op.open(url, timeout=timeout) as r:
                return json.load(r), None
        except urllib.error.HTTPError as e:
            body = ""
            try:
                body = e.read().decode("utf-8", "replace")[:200]
            except Exception:
                pass
            if e.code in (403, 429):
                last = "HTTP %s %s" % (e.code, body.replace("\n", " "))
                time.sleep(6 * (i + 1))
                continue
            return None, "HTTP %s %s" % (e.code, body)
        except Exception as e:
            last = str(e)
            time.sleep(3 * (i + 1))
    return None, last


def search(op, query, per, sort):
    url = API + "/search/repositories?" + urllib.parse.urlencode(
        {"q": query, "sort": sort, "order": "desc", "per_page": per}
    )
    return fetch_json(op, url)


def readme(op, full_name, limit=4000):
    d, err = fetch_json(op, API + "/repos/%s/readme" % full_name, tries=2)
    if not d:
        return "ERR " + str(err)
    try:
        return base64.b64decode(d.get("content", "")).decode("utf-8", "replace")[:limit]
    except Exception as e:
        return "ERR " + str(e)


def main(argv):
    args = list(argv[1:])
    min_star = 20
    per = 15
    sort = "stars"
    json_out = None
    proxy = PROXY_DEFAULT
    readme_for = None
    queries = []

    i = 0
    while i < len(args):
        a = args[i]
        if a == "--min-star":
            min_star = int(args[i + 1]); i += 2
        elif a == "--per":
            per = int(args[i + 1]); i += 2
        elif a == "--sort":
            sort = args[i + 1]; i += 2
        elif a == "--json":
            json_out = args[i + 1]; i += 2
        elif a == "--proxy":
            proxy = args[i + 1]; i += 2
        elif a == "--readme":
            readme_for = args[i + 1]; i += 2
        else:
            queries.append(a); i += 1

    op, token = build_opener(proxy)
    if not token:
        print("[warn] 没找到 GITHUB_TOKEN / GH_TOKEN，走匿名限流 10 次/分钟", file=sys.stderr)

    if readme_for:
        print(readme(op, readme_for))
        return 0

    if not queries:
        print(__doc__)
        return 1

    seen = {}
    ok = 0
    for q in queries:
        d, err = search(op, q, per, sort)
        if d is None:
            print("### %s  FAILED: %s" % (q, err))
            continue
        ok += 1
        print("### %s   total=%s" % (q, d.get("total_count")))
        for it in d.get("items", []):
            star = it.get("stargazers_count", 0)
            if star < min_star:
                continue
            fn = it["full_name"]
            seen[fn] = it
            desc = (it.get("description") or "").replace("\n", " ")
            print("  %-46s %6d  %-9s %s  %s" % (
                fn, star, (it.get("language") or "-")[:9],
                (it.get("pushed_at") or "")[:10], desc[:110]))
        time.sleep(2.2)

    if json_out:
        with open(json_out, "w", encoding="utf-8") as f:
            json.dump(seen, f, ensure_ascii=False, indent=1)
        print("\n[saved] %s  (%d repos)" % (json_out, len(seen)))

    return 0 if ok else 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))