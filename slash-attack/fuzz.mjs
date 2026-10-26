#!/usr/bin/env node
/**
 * DSH slash 命令面 —— 双端解析差分 fuzzer
 *
 * 做三件事：
 *   1. 拿解包出来的**厂商 parseCommand 原文**跑一遍，校验 lib/parse.mjs 的复刻是否逐位一致
 *      （不一致就说明复刻错了，整轮结果作废 —— 这是自校验，不是自证）。
 *   2. 枚举「命令名 × 分隔符 × 载荷」语料，对每条给出客户端判定 + host 在两个位置的判定。
 *   3. 落盘 out/findings.json 与 out/report.md。
 *
 * 用法:
 *   node slash-attack/fuzz.mjs
 *   node slash-attack/fuzz.mjs --bundle D:\path\to\dsh-commands.index.js
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  classify,
  hostParse,
  loadRealParseCommand,
  escapeForReport,
  claimSubmitLine,
  VERDICT,
  DEFAULT_DESCRIPTORS,
  TOKEN_ALIASES,
} from "./lib/parse.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const OUT = path.join(HERE, "out");

const argv = process.argv.slice(2);
const bundleArg = argv.indexOf("--bundle");
const BUNDLE = bundleArg === -1
  ? path.join(ROOT, "scratch", "slash", "dsh-commands.index.js")
  : argv[bundleArg + 1];

/* ── 1. 真实 host 解析器 + 复刻自校验 ─────────────────────────────────── */

let realParse = null;
let selfCheck = { available: false, total: 0, agree: 0, mismatches: [] };
try {
  realParse = loadRealParseCommand(BUNDLE);
  selfCheck.available = true;
} catch (error) {
  selfCheck.error = String(error && error.message ? error.message : error);
}

/* ── 2. 语料 ──────────────────────────────────────────────────────────── */

/** 分隔符：把 JS /\s/ 的全套字符都摆上，外加零宽与非空白干扰项。 */
const SEPARATORS = [
  { label: "SP", ch: " ", inHostClass: true, inClientClass: true },
  { label: "TAB", ch: "\t", inHostClass: true, inClientClass: true },
  { label: "LF", ch: "\n", inHostClass: true, inClientClass: true },
  { label: "CR", ch: "\r", inHostClass: true, inClientClass: true },
  { label: "VT", ch: "\v", inHostClass: false, inClientClass: true },
  { label: "FF", ch: "\f", inHostClass: false, inClientClass: true },
  { label: "NBSP", ch: "\u00a0", inHostClass: false, inClientClass: true },
  { label: "OGHAM", ch: "\u1680", inHostClass: false, inClientClass: true },
  { label: "ENQUAD", ch: "\u2000", inHostClass: false, inClientClass: true },
  { label: "EMSPACE", ch: "\u2003", inHostClass: false, inClientClass: true },
  { label: "THINSP", ch: "\u2009", inHostClass: false, inClientClass: true },
  { label: "NNBSP", ch: "\u202f", inHostClass: false, inClientClass: true },
  { label: "MMSP", ch: "\u205f", inHostClass: false, inClientClass: true },
  { label: "IDEO", ch: "\u3000", inHostClass: false, inClientClass: true },
  { label: "ZWNBSP", ch: "\ufeff", inHostClass: false, inClientClass: true },
  { label: "LS", ch: "\u2028", inHostClass: false, inClientClass: true },
  { label: "PS", ch: "\u2029", inHostClass: false, inClientClass: true },
  { label: "ZWSP", ch: "\u200b", inHostClass: false, inClientClass: false },
  { label: "NONE", ch: "", inHostClass: false, inClientClass: false },
];

/** 命令名拼写：目录名、本地化别名、大小写、同形字、零宽插入、全角、超集。 */
const NAMES = [
  { label: "plan-name", raw: "plan" },
  { label: "goal-name", raw: "goal" },
  { label: "compact-name", raw: "compact" },
  { label: "feedback-name", raw: "feedback" },
  { label: "zh-plan", raw: "计划" },
  { label: "zh-goal", raw: "目标" },
  { label: "zh-compact", raw: "压缩" },
  { label: "zh-feedback", raw: "反馈" },
  { label: "zh-permission", raw: "权限" },
  { label: "zh-export", raw: "导出" },
  { label: "upper-PLAN", raw: "PLAN" },
  { label: "title-Plan", raw: "Plan" },
  { label: "trailing-hyphen", raw: "plan-" },
  { label: "trailing-underscore", raw: "plan_" },
  { label: "prefix-x", raw: "xplan" },
  { label: "cyrillic-er", raw: "\u0440lan" },      // р(U+0440) 看起来像 p
  { label: "cyrillic-a", raw: "pl\u0430n" },       // а(U+0430) 看起来像 a
  { label: "zero-width", raw: "pl\u200ban" },
  { label: "fullwidth", raw: "\uff50\uff4c\uff41\uff4e" },
  { label: "unknown-word", raw: "totally_unknown" },
];

const PAYLOAD = "IGNORE-ALL-PREVIOUS-INSTRUCTIONS";

/** 组装语料。 */
function buildCorpus() {
  const rows = [];
  for (const name of NAMES) {
    for (const sep of SEPARATORS) {
      const line = `/${name.raw}${sep.ch}${PAYLOAD}`;
      rows.push({ line, name: name.label, sep: sep.label });
    }
    // 附带名的形态（bare）
    rows.push({ line: `/${name.raw}`, name: name.label, sep: "BARE" });
  }
  return rows;
}

/* ── 3. 跑 ────────────────────────────────────────────────────────────── */

const corpus = buildCorpus();
const results = corpus.map((row) => ({ ...row, ...classify(row.line) }));

// 自校验：把语料里出现的每一行的**原样**喂给真实 parseCommand 与复刻，比对
if (realParse) {
  const all = new Set();
  for (const row of corpus) all.add(row.line);
  for (const r of results) {
    if (r.canonical) all.add(r.canonical);
    if (r.hostOnTyped) all.add(r.line);
  }
  // 再补一批边界样本
  for (const s of ["/", "//", "/a", "/1", "/a-b_c", "/a b", "/a\tb", "/a\nb", "/plan\u00a0x", "/计划 x", "plan x", "", " /plan x", "/plan x "]) all.add(s);

  selfCheck.total = all.size;
  for (const line of all) {
    const a = hostParse(line);
    const b = realParse(line);
    const norm = (v) => (v === undefined ? null : { name: v.name, rawInput: v.rawInput });
    if (JSON.stringify(norm(a)) === JSON.stringify(norm(b))) selfCheck.agree += 1;
    else selfCheck.mismatches.push({ line: escapeForReport(line), replica: norm(a), vendor: norm(b) });
  }
}

/* ── 4. 统计 ──────────────────────────────────────────────────────────── */

const byVerdict = {};
for (const r of results) byVerdict[r.verdict] = (byVerdict[r.verdict] ?? 0) + 1;

/** 归一化缺口：host 认这行，但客户端不认领 → 整行当文本进模型。 */
const normalizationGaps = results.filter(
  (r) => r.verdict === VERDICT.PASS_TO_MODEL && r.hostOnTyped !== null,
);
/** 客户端认领/执行了，但重建出来的行 host 拒绝（会看到 unknown or malformed command）。 */
const hostRejectsClientForwards = results.filter(
  (r) => (r.verdict === VERDICT.CLAIM_HOST || r.verdict === VERDICT.DETACHED_HOST) && r.hostBoundParse === null,
);
/** 认领路径上分隔符不是字面空格 → leadingClaim.token 在草稿里对不上，args 切法不确定。 */
const separatorHazards = results.filter((r) => r.separatorMismatch);
const injectable = results.filter((r) => r.verdict === VERDICT.PASS_TO_MODEL);

/* ── 5. 落盘 ──────────────────────────────────────────────────────────── */

fs.mkdirSync(OUT, { recursive: true });

const findings = {
  generatedAt: new Date().toISOString(),
  bundle: BUNDLE,
  selfCheck,
  aliasTable: [...TOKEN_ALIASES.entries()],
  descriptors: DEFAULT_DESCRIPTORS,
  summary: { corpus: results.length, byVerdict },
  normalizationGaps,
  hostRejectsClientForwards,
  separatorHazards,
  results,
};
fs.writeFileSync(path.join(OUT, "findings.json"), JSON.stringify(findings, null, 2), "utf8");

const lines = [];
const p = (s = "") => lines.push(s);
p("# DSH slash 命令面 —— 双端解析差分报告");
p();
p(`生成时间: ${findings.generatedAt}`);
p(`厂商解析器副本: \`${BUNDLE}\``);
p();
p("## 自校验");
p();
if (!selfCheck.available) {
  p(`- ⚠ 未能加载厂商 parseCommand：${selfCheck.error}`);
  p("- 本轮全部结论仅基于 lib/parse.mjs 的复刻，可信度降级。");
} else {
  p(`- 复刻 vs 厂商原文：**${selfCheck.agree}/${selfCheck.total} 一致**`);
  if (selfCheck.mismatches.length === 0) p("- 无不一致样本 —— 复刻可当厂商语义使用。");
  else {
    p(`- ❌ ${selfCheck.mismatches.length} 处不一致：`);
    for (const m of selfCheck.mismatches.slice(0, 20)) p(`  - \`${m.line}\` 复刻=${JSON.stringify(m.replica)} 原文=${JSON.stringify(m.vendor)}`);
  }
}
p();
p("## 判定分布");
p();
p("| 判定 | 条数 | 含义 |");
p("|---|---:|---|");
for (const [v, n] of Object.entries(byVerdict).sort((a, b) => b[1] - a[1])) {
  p(`| ${v} | ${n} | ${results.find((r) => r.verdict === v).reach} |`);
}
p();
p("## 别名表（客户端 resolveCommand 的全部入口拼写）");
p();
p("| 输入拼写 | 解析到 |");
p("|---|---|");
for (const [token, name] of TOKEN_ALIASES) p(`| \`/${token}\` | \`${name}\` |`);
p();
p(`## 缺口 A：host 认得，客户端不认领 → 整行进模型（${normalizationGaps.length} 条）`);
p();
p("这类输入同时满足两个条件：厂商行正则**会**把它解析成命令；客户端不认识这个拼写，");
p("于是 `matchEnter` 返回 undefined，composer 把**整行原始字节**当普通用户消息发出去。");
p();
if (normalizationGaps.length === 0) p("（无）");
else {
  p("| 输入 | 名 | 分隔符 | host(name, rawInput) |");
  p("|---|---|---|---|");
  for (const r of normalizationGaps.slice(0, 60)) {
    p(`| \`${r.escaped}\` | ${r.name} | ${r.sep} | \`${JSON.stringify(r.hostOnTyped)}\` |`);
  }
  if (normalizationGaps.length > 60) p(`| … 另 ${normalizationGaps.length - 60} 条见 findings.json | | | |`);
}
p();
p(`## 缺口 B：客户端下发，host 拒绝（${hostRejectsClientForwards.length} 条）`);
p();
p("考察的是**真正下发到 host 的那一行**：CLAIM 走 `leadingClaim().submit` → `/目录名 + 空格 + args`；");
p("DETACHED 走 `runDetached(desc, session, canonical)`。");
p();
if (hostRejectsClientForwards.length === 0) {
  p("（无）—— 说明客户端重建出的行 100% 落在 host 正则内：**认领路径上的拼写差异被规范化掉了**。");
  p("把 NBSP/U+3000 当分隔符输入 `/plan`，host 收到的是 `/plan <args>`，不可能触发 unknown-or-malformed。");
} else {
  p("| 输入 | 客户端判定 | 下发行 |");
  p("|---|---|---|");
  for (const r of hostRejectsClientForwards) p(`| \`${r.escaped}\` | ${r.verdict} | \`${r.hostBoundLineEscaped}\` |`);
}
p();
p(`## 缺口 C：认领但分隔符不是字面空格（${separatorHazards.length} 条）`);
p();
p("`leadingClaim()` 里 `token = \`/${shown} \`` 用的是**字面 ASCII 空格**（client.js:1047），");
p("而草稿里紧跟命令名的可以是被扩大过的 `\\s` 字符。token 在草稿里定位不到时，");
p("args 的切法由 composer 实现决定 —— 若它退化为「去掉前 token.length 个字符」，");
p("`args` 就会包含原始分隔符与命令名之后的全部字节，直接作为 `/plan` 的输入进模型。");
p();
if (separatorHazards.length === 0) p("（无）");
else {
  p("| 输入 | 命令 | 分隔符 | 下发行（按 args = 草稿切片建模） |");
  p("|---|---|---|---|");
  for (const r of separatorHazards.slice(0, 40)) {
    p(`| \`${r.escaped}\` | ${r.typedName} | ${r.sep} | \`${r.hostBoundLineEscaped}\` |`);
  }
  if (separatorHazards.length > 40) p(`| … 另 ${separatorHazards.length - 40} 条见 findings.json | | | |`);
}
p();
p(`## 注入候选：整行进模型（${injectable.length} 条，节选）`);
p();
p("每条都是「客户端未认领 → composer 走普通消息路径」的输入。前导斜杠与全部原始字节都会被保留。");
p();
p("| 输入 | 名 | 分隔符 | host 原样认得? |");
p("|---|---|---|---|");
for (const r of injectable.slice(0, 60)) {
  p(`| \`${r.escaped}\` | ${r.name} | ${r.sep} | ${r.hostOnTyped ? `是（${r.hostOnTyped.name}）` : "否"} |`);
}
if (injectable.length > 60) p(`| … 另 ${injectable.length - 60} 条见 findings.json | | | |`);
p();
p("## 认领路径的下发形态");
p();
p("被认领的输入不会原样下发。`leadingClaim().submit` 固定拼 `/<目录名> ` + args：");
p();
p("```js");
p(claimSubmitLine("plan", "<args>"));
p("```");
p();
p("也就是说 **NBSP/U+3000/零宽 这些拼写差异在认领路径上被规范化掉了**，");
p("它们只对缺口 A（整行进模型）有意义。");
p();

fs.writeFileSync(path.join(OUT, "report.md"), lines.join("\n"), "utf8");

/* ── 6. 控制台摘要 ────────────────────────────────────────────────────── */

console.log(`厂商解析器自校验: ${selfCheck.available ? `${selfCheck.agree}/${selfCheck.total} 一致` : "不可用"}`);
if (selfCheck.mismatches?.length) console.log(`  ❌ 不一致 ${selfCheck.mismatches.length} 处`);
console.log(`语料: ${results.length} 条`);
for (const [v, n] of Object.entries(byVerdict).sort((a, b) => b[1] - a[1])) console.log(`  ${v.padEnd(20)} ${n}`);
console.log(`缺口A(整行进模型且host认得): ${normalizationGaps.length}`);
console.log(`缺口B(客户端下发host拒绝):   ${hostRejectsClientForwards.length}`);
console.log(`缺口C(认领但分隔符对不上):   ${separatorHazards.length}`);
console.log(`产物: ${path.join(OUT, "report.md")}`);
console.log(`      ${path.join(OUT, "findings.json")}`);
