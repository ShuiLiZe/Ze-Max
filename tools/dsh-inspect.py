#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""dsh-inspect —— 只读翻看 DSH 安装目录里的 app.asar（纯标准库）。

写 DSH 插件时要照官方插件的 API / 可覆盖行 id / 预设写法，源码全在
`<安装目录>/resources/app.asar` 里（0.2.x 起整个 dsh 实现都打进去了）。
本脚本只读，不写安装目录。

用法：
    python tools/dsh-inspect.py list  "@deepseek-ai/dsh-persona"       # 列出匹配条目
    python tools/dsh-inspect.py cat   "<asar 内完整路径>" --out 文件   # 取一份到文件
    python tools/dsh-inspect.py grab  "@deepseek-ai/dsh-system-prompt" --dest 目录
    python tools/dsh-inspect.py grep  "systemPrompt" --in "@deepseek-ai/dsh-base" --ext .js,.yml
    python tools/dsh-inspect.py ver                                    # 版本 / 条目统计

默认安装目录 D:\\exe\\DSH，可用 --install 指定。
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

DEFAULT_INSTALL = Path(r"D:\exe\DSH")


# ── asar 读取 ───────────────────────────────────────────────────────────────
def asar_header(fh) -> dict:
    fh.seek(0)
    head = fh.read(16)
    if len(head) < 16:
        raise ValueError("文件太短，不是 asar")
    hsz = int.from_bytes(head[4:8], "little")
    if hsz <= 0 or hsz > 256 << 20:
        raise ValueError(f"asar 头长度异常：{hsz}")
    fh.seek(8)
    raw = fh.read(hsz).decode("utf-8", "replace")
    i, j = raw.find("{"), raw.rfind("}")
    if i < 0 or j < 0:
        raise ValueError("asar 头里找不到 JSON")
    return json.loads(raw[i:j + 1])


def asar_walk(node: dict, prefix: str = "") -> list[dict]:
    out: list[dict] = []
    for name, val in (node.get("files") or {}).items():
        p = f"{prefix}/{name}"
        if "files" in val:
            out.extend(asar_walk(val, p))
        else:
            out.append({"path": p, "size": int(val.get("size") or 0),
                        "offset": int(val.get("offset") or 0)})
    return out


class Asar:
    def __init__(self, path: Path):
        self.path = Path(path)
        self.fh = open(self.path, "rb")
        self.header = asar_header(self.fh)
        self.fh.seek(4)
        self.hsz = int.from_bytes(self.fh.read(4), "little")
        self.base = 8 + self.hsz
        self.entries = asar_walk(self.header)

    def find(self, needle: str) -> list[dict]:
        return [e for e in self.entries if needle in e["path"]]

    def read(self, entry: dict) -> bytes:
        if not entry["size"]:
            return b""
        self.fh.seek(self.base + entry["offset"])
        return self.fh.read(entry["size"])

    def read_path(self, path: str) -> bytes:
        exact = [e for e in self.entries if e["path"].lstrip("/") == path.lstrip("/")]
        if not exact:
            raise KeyError(f"asar 里没有这个条目：{path}")
        return self.read(exact[0])

    def close(self) -> None:
        try:
            self.fh.close()
        except Exception:
            pass


def open_asar(install: Path) -> Asar:
    p = Path(install) / "resources" / "app.asar"
    if not p.is_file():
        sys.exit(f"找不到 {p}")
    return Asar(p)


def text_of(raw: bytes) -> str:
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return raw.decode("utf-8", "replace")


# ── 子命令 ──────────────────────────────────────────────────────────────────
def cmd_ver(a) -> int:
    asar = open_asar(a.install)
    try:
        pkgs = sorted({e["path"].split("/node_modules/")[-1].split("/")[0]
                       for e in asar.entries if "/node_modules/" in e["path"]})
        print(f"asar        {asar.path}（{asar.path.stat().st_size:,} 字节）")
        print(f"条目        {len(asar.entries):,} 个")
        print(f"包          {len(pkgs)} 个")
        ver = None
        for e in asar.find("@deepseek-ai/dsh/package.json"):
            ver = e
            break
        if ver:
            data = json.loads(text_of(asar.read(ver)))
            print(f"dsh 版本    {data.get('version')}")
        for pid in ("standard", "ptc", "minimal", "cordis"):
            hit = asar.find(f"dsh-web-app/presets/{pid}.patch.yml")
            if hit:
                print(f"预设 {pid:<8} {hit[0]['size']:,} 字节  {hit[0]['path']}")
    finally:
        asar.close()
    return 0


def cmd_list(a) -> int:
    asar = open_asar(a.install)
    try:
        hits = asar.find(a.pattern)
        print(f"匹配 {len(hits)} 条（pattern={a.pattern!r}）")
        for e in sorted(hits, key=lambda x: x["path"])[: a.limit]:
            print(f"{e['size']:>10,}  {e['path']}")
        if len(hits) > a.limit:
            print(f"… 还有 {len(hits) - a.limit} 条（用 --limit 调大）")
    finally:
        asar.close()
    return 0


def cmd_cat(a) -> int:
    asar = open_asar(a.install)
    try:
        raw = asar.read_path(a.path)
    finally:
        asar.close()
    if a.out:
        Path(a.out).parent.mkdir(parents=True, exist_ok=True)
        Path(a.out).write_bytes(raw)
        print(f"写出 {a.out}（{len(raw):,} 字节）")
    else:
        sys.stdout.write(text_of(raw))
    return 0


def cmd_grab(a) -> int:
    asar = open_asar(a.install)
    dest = Path(a.dest)
    n = 0
    try:
        for e in sorted(asar.find(a.pattern), key=lambda x: x["path"]):
            if a.ext and not any(e["path"].endswith(x) for x in a.ext.split(",")):
                continue
            if e["size"] > a.max_bytes:
                continue
            rel = e["path"].lstrip("/")
            out = dest / rel
            out.parent.mkdir(parents=True, exist_ok=True)
            out.write_bytes(asar.read(e))
            n += 1
    finally:
        asar.close()
    print(f"抓取 {n} 个文件 → {dest}")
    return 0


def cmd_grep(a) -> int:
    asar = open_asar(a.install)
    exts = tuple(x for x in (a.ext or ".js,.mjs,.cjs,.json,.yml,.yaml,.md,.ts").split(","))
    hit_files, hit_lines, shown = 0, 0, 0
    try:
        for e in sorted(asar.find(a.pattern_in or ""), key=lambda x: x["path"]):
            if not e["path"].endswith(exts) or not e["size"] or e["size"] > a.max_bytes:
                continue
            try:
                body = text_of(asar.read(e))
            except Exception:
                continue
            lines = body.splitlines()
            mine = [(i + 1, ln) for i, ln in enumerate(lines) if a.needle in ln]
            if not mine:
                continue
            hit_files += 1
            print(f"\n=== {e['path']}（{len(mine)} 处）")
            for lineno, ln in mine[: a.per_file]:
                print(f"{lineno:>6}: {ln.strip()[:a.width]}")
                hit_lines += 1
                shown += 1
                if shown >= a.limit:
                    print("… 到达 --limit，截断")
                    return 0
    finally:
        asar.close()
    print(f"\n命中 {hit_files} 个文件 / {hit_lines} 行")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="只读翻看 DSH 的 app.asar")
    ap.add_argument("--install", default=str(DEFAULT_INSTALL))
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("ver"); p.set_defaults(fn=cmd_ver)

    p = sub.add_parser("list"); p.add_argument("pattern")
    p.add_argument("--limit", type=int, default=200); p.set_defaults(fn=cmd_list)

    p = sub.add_parser("cat"); p.add_argument("path"); p.add_argument("--out")
    p.set_defaults(fn=cmd_cat)

    p = sub.add_parser("grab"); p.add_argument("pattern"); p.add_argument("--dest", default="./_asar")
    p.add_argument("--ext"); p.add_argument("--max-bytes", type=int, default=2_000_000)
    p.set_defaults(fn=cmd_grab)

    p = sub.add_parser("grep"); p.add_argument("needle")
    p.add_argument("--in", dest="pattern_in", default="")
    p.add_argument("--ext"); p.add_argument("--per-file", type=int, default=8)
    p.add_argument("--width", type=int, default=200); p.add_argument("--limit", type=int, default=200)
    p.add_argument("--max-bytes", type=int, default=4_000_000)
    p.set_defaults(fn=cmd_grep)

    a = ap.parse_args()
    a.install = Path(a.install)
    return a.fn(a)


if __name__ == "__main__":
    sys.exit(main())
