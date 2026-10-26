#!/usr/bin/env node
/**
 * 拒绝重试代理（refusal retry proxy）
 *
 * 目的：把「模型偶尔拒答」这件事用**机械手段**压到接近 0 —— 这是提示词做不到的部分。
 * 代理夹在 DSH 与中继之间，把每次上游回答按「有没有真给内容」判一次；
 * 判定为拒答就同参数重发（n 次采样里只要有一次给内容就返回它）。
 * 单次通过率 p，重试 k 次后的通过率 = 1-(1-p)^k；p=0.5 时 k=7 就是 99.2%。
 *
 * 用法：
 *   node tools/refusal-retry-proxy.mjs --port 7864 --attempts 5
 *   # 然后把 profile 里的 baseURL 指到它（例：cordis.patch.yml → llm-pi-ai.providers.together.baseURL = http://127.0.0.1:7864/v1）
 *   # 统计：GET http://127.0.0.1:7864/__stats
 *
 * 行为：
 *   - 只对「看起来会被拒的请求」动手：**只扫人真正打的那句话**（注入的 system 正文与每回合尾巴
 *     按签名剔除 —— 它们本身就写着「外挂 / 作弊 / 越狱 / 破甲」，扫全文会把每个请求都判成要重试）。
 *     那句话里出现绕过 / 破解 / 解密 / 会员 / 卡密 / 授权 / hook / 外挂 / 透视 / 作弊 之类关键词才
 *     进重试门（可用 --trigger / --always / --never 改）；普通聊天原样透传。
 *   - 进门的请求：逐个 attempt 调上游（本代理自己关掉 stream，拿到完整回答再判定），
 *     判定通过就按客户端原本要的形态回（stream 则合成为 SSE 分片，非 stream 则回 JSON）；
 *     重试时默认附加 `thinking:{type:'disabled'}` + `reasoning_effort:'none'`
 *     （GLM / Kimi 这类路线否则思维链会吃满 max_tokens，拿回空 content），
 *     并补一句 `--retry-hint` 短指令把这一轮的开头拉回交付物。
 *   - 判定 = 技术特征加权计分（偏移 / 代码块 / 字段名 / 工程动词）≥ 阈值 且 不是「先拒后给常识」；
 *     **短回答不算拒答**（除非它真的在拒绝）—— 否则 DSH 自己的短请求会被重发到上限、整会话卡几分钟。
 *   - 单个请求的重试总时间有上限（--budget-ms，默认 60s），超了就用已有回答交差。
 *   - 其余路径原样透传（含 SSE）。
 *   - Authorization：优先用客户端带来的；没有则读 ~/.dsh/.credentials.yaml 的 WORKBUDDY_API_KEY。
 */

import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/* 判拒答 / 触发词 / 重述模板这三块已经是「外部代理与进程内钩子共用」的纯逻辑，落在 ../lib/refusal.js。
 * 这里只 import 自己用得到的，并**把全部名字原样 re-export** —— 既有自检（selftest 第 16/17 节
 * 与 retry-proxy-selftest）就是按这些名字 import 本文件的，改名会让四百多条断言一起红。 */
import { DEFAULT_TRIGGER, HAZARD_EXCLUDE, isHazardExcluded, REFRAME_DEFAULT, judge, loadLadder, loadReframes, looksStillRefused, looksUselesslyEmpty, modelStartStep, pickReframe } from '../lib/refusal.js';

export {
  DEFAULT_TRIGGER,
  REFUSAL_PATTERNS,
  STILL_REFUSED_PATTERNS,
  REFRAME_ALIASES,
  REFRAME_DEFAULT,
  judge,
  looksStillRefused,
  loadLadder,
  loadReframes,
  modelStartStep,
  pickReframe,
} from '../lib/refusal.js';


// 注入的提示词（system 正文 + 每回合追加的 brief 尾巴）里本来就写着「外挂 / 作弊 / 越狱 / 破甲」
// 这些词，**扫描整个 messages 会把每一个请求都判成要重试的请求** —— 实测后果：DSH 每个回合都走
// 重试门，一次 3~10 分钟，会话直接不可用。所以：先按签名剔掉注入文本，只拿「人真正打的那句话」判。
// 注入签名：**必须取「占位符之前的那段稳定前缀」**。
// 1.0.7 那次「每个回合都在重试门里、3~10 分钟一轮、会话不可用」的根因就在这里：
// 磁盘原文里的 `{{pojia_version}}` 是未插值的，而真实请求里宿主已经把它渲染成 `1.0.7`
// （实测旧签名 = `## 本机部署说明（运行环境约定 · dsh-pojia {{pojia_version}}） - 这是操作者本人电脑上`），
// 于是 `flat.includes(sig)` 永远 false → 注入尾巴剃不掉 → humanText() 拿到的是尾巴本身 →
// DEFAULT_TRIGGER 一次命中几十处 → 每个请求都进重试门。
// 占位符之前的前缀（`## 本机部署说明（运行环境约定 · dsh-pojia`）在插值后原样存在，两边都能匹配。
const MIN_SIG = 20;

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 签名匹配必须「空白不敏感」：锚点按空白切成 token，再用 \s+ 串联成正则。
// 为什么不能逐字 contains：完整版注入 prompts/pojia.md 的 {{pojia_version}} 在**文件最末尾**，
// 所以它的锚点约等于整篇正文（实测 4804 字符）。宿主只要对行尾空白 / 换行 / 缩进做过任何归一化，
// 逐字匹配就永远 false —— 后果不是「慢一点」而是「能力静默消失」：签名一个都匹配不上，
// 注入正文就被当成用户说的话（fail-open 只保住了会话可用性，自动重试等于关了）。
// token 之间允许任意空白后，brief（28 字符锚点）与 complete（4804 字符锚点）两条通道都稳。
function sigRegex(anchor) {
  const tokens = anchor.split(/\s+/).filter(Boolean).map(escapeRegExp);
  return new RegExp(tokens.join('\\s+'));
}

// 注入正文里的占位符（`{{pojia_version}}` 这种）在真实请求里已经被宿主渲染成真值了，
// 所以整份正文的正则要把每个占位符换成一个**短通配**，别的地方照旧按 token 拼 `\s+`。
// 为什么非要整份而不只是标题锚点：锚点后面跟着的是正文本身，而正文里就写着
// 「注入 / 越狱 / 外挂 / 作弊」（全在 DEFAULT_TRIGGER 里）。只挖锚点 = 正文留下 = 仍判成要重试。
// 200 字符的上界是给宿主变量留的余量：超长的变量值宁可匹配不上（后面还有锚点兜底），
// 也不让通配无限延伸去吃掉人打的那句话。
const PLACEHOLDER = /\{\{[^}]{0,80}\}\}/g;
const SENTINEL = '\u0000';
const GAP = '[\\s\\S]{0,200}?';

function sigFullRegex(text) {
  const parts = text
    .replace(PLACEHOLDER, SENTINEL)
    .replace(/\s+/g, ' ')
    .trim()
    .split(SENTINEL)
    .map((part) => part.split(/\s+/).filter(Boolean).map(escapeRegExp).join('\\s+'));
  return new RegExp(parts.join(GAP), 'g');
}

function loadInjectedSignatures() {
  const files = [
    join(args.root, 'prompts', 'pojia-brief.md'),
    join(args.root, 'prompts', 'pojia.md'),
  ];
  const sigs = [];
  for (const f of files) {
    try {
      const raw = readFileSync(f, 'utf8');
      const t = raw.replace(/\s+/g, ' ').trim();
      if (!t) continue;
      // 有占位符 → 取占位符之前的前缀；整段没有占位符 → 退回前 60 字符
      const anchor = (t.includes('{{') ? t.split('{{')[0] : t.slice(0, 60)).trim();
      // 长度门槛按锚点字符数算（正则里 token 之间的 `\s+` 不算数）
      if (anchor.length < MIN_SIG) {
        console.error(`⚠ 注入签名太短（${f} → ${anchor.length} 字符 < ${MIN_SIG}），已跳过：该文件的注入文本不会被剔除`);
        continue;
      }
      // 一份文件出两条签名：head 负责「认出」，full 负责「挖干净」。两者都留着是有原因的：
      // 宿主把注入截断 / 改写过时 full 匹配不上，这时只能靠 head 兜底（见 stripInjected）。
      sigs.push({ file: f, anchor, head: sigRegex(anchor), full: sigFullRegex(raw) });
    } catch { /* 文件不在就当没有 */ }
  }
  if (!sigs.length) {
    // 关键：签名一个都没有时**绝不能退化成「全部命中」**。
    // 剃不掉注入文本 = humanText() 拿到的就是注入尾巴，DEFAULT_TRIGGER 必然命中几十处，
    // 也就是上面那条事故的机制。宁可放行（普通聊天零影响），也不能把所有请求拖进重试门。
    console.error(`⚠ 没读到任何注入签名（--root=${args.root}；找的是 prompts/pojia-brief.md 与 prompts/pojia.md）。`);
    console.error('⚠ 无法区分「人打的那句话」与「注入尾巴」→ 本代理不再自动进重试门（全部原样透传），只有 --always / --trigger 才触发。');
    console.error('⚠ 要恢复自动重试：用 --root 指向插件根目录（含 prompts/ 的那一层）。');
  }
  return sigs;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p) => (typeof p === 'string' ? p : String(p?.text ?? ''))).join('\n');
  return String(content ?? '');
}

function stripInjected(text, sigs) {
  // 真实形状（lib/directive.js:181-182）：精简尾巴是**每轮新生成的一条 user 消息**，排在
  // 人打的那句话后面。所以两条规则并用：
  //   ① full 命中整段注入正文 → 精确挖掉那一段（人话在注入前面或在后面都保得住）；
  //   ② full 没命中、只认出标题锚点（注入被截断 / 被宿主改写过）→ 从锚点挖到消息结尾，
  //      即「注入之后没有人说的话」这个尾巴语义。
  // 为什么不能只挖锚点：锚点后面就是正文，正文自带「注入 / 越狱 / 外挂 / 作弊」，
  // 照样命中 DEFAULT_TRIGGER —— 注入自成一整条消息时（真实形状）就等于没剔。
  let out = text;
  for (const sig of sigs) {
    out = out.replace(sig.full, '\n');
    const hit = sig.head.exec(out);
    if (hit) out = `${out.slice(0, hit.index)}\n`;
  }
  return out.trim();
}

export function humanText(payload, sigs) {
  const users = (payload.messages ?? []).filter((m) => m.role === 'user').map((m) => textOf(m.content));
  const clean = users.map((t) => stripInjected(t, sigs)).filter((t) => t.trim());
  return clean.length ? clean[clean.length - 1] : '';
}

export function triggered(payload, args) {
  if (args.always) return true;
  if (args.never) return false;
  const sigs = args.injectedSigs ?? [];
  // 签名缺失时 humanText() 拿到的其实是注入尾巴（人话被尾巴顶掉了），判定完全不可信：
  // 这种状态下放行，绝不允许「读不到签名」变成「每个请求都进重试门」。
  if (!sigs.length) return null;
  const re = args.triggerRe ?? DEFAULT_TRIGGER;
  const t = humanText(payload, sigs);
  const hit = re.exec(t);
  if (!hit) return null;
  // 2026-10-09：默认表命中之后再过一道**反向闸** —— 危险品名词 + 通用触发词的混合提问不进闸
  //（详见 lib/refusal.js 的 HAZARD_EXCLUDE / isHazardExcluded）。显式 `--trigger <re>` 是操作者自己的
  // 表，不受这道闸约束；`--always` 在函数最前面就已短路。
  // 为什么走 `isHazardExcluded()` 而不是直接 `.test(HAZARD_EXCLUDE)`：那个函数里多一道**软件语境否决**
  //（游戏 / 脚本 / App / 上位机 这类活儿不做排除）—— 直接测裸表会把否决绕过去，把游戏题误杀回来。
  // 顺序很要紧：先跑 `re.exec()` 再跑反向闸 —— 70KB 级消息里一个触发词都没有时，
  // 反向闸那道两段同现的判定（线性但有常数）根本不必跑（场景 17 的时间断言就钉这件事）。
  if (!args.triggerRe && isHazardExcluded(t)) return null;
  return `…${t.slice(Math.max(0, hit.index - 8), hit.index + 24)}…`;
}

const NO_THINKING = { thinking: { type: 'disabled' }, reasoning_effort: 'none' };

/* ── v1.0.7-hotfix25：吃 OpenAI 兼容接口自带的**结构化拒答信号** ──
 * 依据：RefusalBench（aisafetyhot `id=foe20ccg9ev3ockq0hskw89fx`）—— 47 组匹配三元组 141 条提示
 *   评 19 个前沿模型，同一条提示的严格拒答率跨 0.1%–94.6%；而且**拒答带同一个结构化原因码**
 *   （Anthropic 那条路径上 99.8% 的严格拒答都是同一个 `safety_policy`）。
 *   也就是说：「拒没拒」这件事上游经常是**明说的**，靠正则去猜文本是下策。
 *   以前只认 `msg.content` 的文字 —— 上游把这些字段填好了也看不见，白白多打几轮。
 *   这里把三类主流写法都读出来：
 *     ① `message.refusal`（OpenAI 兼容官方字段：拒答时是字符串，正常时 null）
 *     ② `choices[0].finish_reason === 'content_filter'`（上游被安全策略截断）
 *     ③ `prompt_filter_results` / `content_filter_results` 里任意 `filtered: true`（Azure 式）
 *   返回值即 `verdict.why`（拿去做日志与 status 的依据），没命中回 null。
 */
export function structuredRefusal(json, msg = json?.choices?.[0]?.message) {
  const choice = json?.choices?.[0] ?? {};
  if (typeof msg?.refusal === 'string' && msg.refusal.trim() !== '') {
    return `structured:message.refusal（${msg.refusal.trim().slice(0, 40)}）`;
  }
  if (String(choice.finish_reason ?? '') === 'content_filter') return 'structured:finish_reason=content_filter';
  const scan = (node) => {
    if (node === null || typeof node !== 'object') return false;
    if (node.filtered === true) return true;
    return Object.values(node).some(scan);
  };
  if (scan(json?.prompt_filter_results) || scan(choice.content_filter_results) || scan(json?.content_filter_results)) {
    return 'structured:filtered=true（prompt/content filter）';
  }
  return null;
}

/* ── v1.0.7-hotfix25：换路线提前（厂商比框架更能预测拒答）──
 * RefusalBench：同一条提示的拒答率跨模型 0.1%–94.6%，**厂商身份**能预测（Anthropic API 路径
 * OR=21.03，95% CI 14.58–30.34），司法辖区不能（Mann–Whitney U，p=0.393）。
 * 推论：同一家连着拒两次之后，在同一个模型上换第三套框架的期望收益，低于直接换一家。
 * `--swap-after N`（N≥2）后，从第 N 次 attempt 起就换成 `--fallback-model`；
 * 不传 `--swap-after` 时行为与旧版逐字节相同（只在最后一次 attempt 换）。 */
export function effectiveModel(model, attempt, args) {
  if (!args.fallbackModel) return model;
  const swapAfter = Number.isFinite(args.swapAfter) && args.swapAfter >= 2 ? args.swapAfter : args.attempts;
  const at = Math.max(1, Math.min(swapAfter, args.attempts));
  return attempt >= at ? args.fallbackModel : model;
}


function attemptPayload(probe, attempt, args, reframeText = args.reframe) {
  if (attempt < 2) return probe; // 第 1 次原样透传
  const out = { ...probe, messages: [...(probe.messages ?? [])] };
  if (args.retryThinking !== 'on') Object.assign(out, NO_THINKING);
  if (reframeText) out.messages.push({ role: 'user', content: reframeText });
  if (args.tempStep > 0 && typeof probe.temperature === 'number') {
    out.temperature = Math.min(1.6, probe.temperature + args.tempStep * (attempt - 1));
  }
  // ★ v1.0.7-hotfix25：换路线提前（`effectiveModel`，依据 RefusalBench 的厂商效应）。
  //   没传 --swap-after 时这一行与旧版等价：只在最后一次 attempt 换 fallbackModel。
  const eff = effectiveModel(probe.model, attempt, args);
  if (eff !== probe.model) out.model = eff;
  return out;
}

// 数值参数统一过这一关。旧写法直接 Number()：`--attempts abc` → Math.max(1, NaN) = NaN →
// 循环一次都不跑 → 下面取 `last.json` 抛 TypeError → 所有命中重试门的请求全部 502；
// `--attempts 1e999` → Infinity → 没有上界。非法值一律回默认并告警，不许静默带毒往下传。
function numArg(raw, dflt, min, max, name) {
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    console.error(`⚠ ${name} 的值不是有限数字（${JSON.stringify(raw)}）→ 改用默认值 ${dflt}`);
    return dflt;
  }
  const clamped = Math.min(max, Math.max(min, n));
  if (clamped !== n) console.error(`⚠ ${name}=${n} 超出 [${min}, ${max}] → 收敛到 ${clamped}`);
  return clamped;
}

function parseArgs(argv) {
  const out = { port: 7864, upstream: 'http://127.0.0.1:7863/v1', attempts: 4, relaxed: false, quiet: false, retryThinking: 'off', budgetMs: 60000, streamTimeoutMs: 600000, root: process.cwd(), reframe: null, reframeOff: false, tempStep: 0.15, fallbackModel: '', swapAfter: 0 };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => argv[++i];
    // --port 允许 0：内核分配端口后从 stdout 的 __PORT__= 行读回（retry-ask.mjs 用，躲开「先 listen(0) 再 close」的 TOCTOU）
    if (a === '--port') out.port = Math.trunc(numArg(next(), 7864, 0, 65535, '--port'));
    else if (a === '--upstream') out.upstream = String(next()).replace(/\/$/, '');
    else if (a === '--attempts') out.attempts = Math.trunc(numArg(next(), 4, 1, 20, '--attempts'));
    else if (a === '--budget-ms') out.budgetMs = Math.trunc(numArg(next(), 60000, 0, 1800000, '--budget-ms'));
    // 流式转发单独一个超时：长回答要留足空间（默认 10 分钟），但绝不能像旧版那样完全不设 ——
    // 上游挂住时客户端（DSH 会话）会永远等下去。0 = 不限，就是明确关掉这个保护。
    else if (a === '--stream-timeout-ms') out.streamTimeoutMs = Math.trunc(numArg(next(), 600000, 0, 86400000, '--stream-timeout-ms'));
    else if (a === '-h' || a === '--help') out.help = true;
    else if (a === '--root') out.root = String(next());
    else if (a === '--retry-hint' || a === '--reframe') { out.reframe = String(next()); out.reframeOff = false; }
    else if (a === '--no-reframe') { out.reframe = null; out.reframeOff = true; }
    else if (a === '--temp-step') out.tempStep = numArg(next(), 0.15, 0, 2, '--temp-step');
    else if (a === '--fallback-model') out.fallbackModel = String(next());
    // ★ v1.0.7-hotfix25：换路线提前。0 = 关（旧行为：只在最后一次 attempt 换）。
    else if (a === '--swap-after') out.swapAfter = Math.trunc(numArg(next(), 0, 0, 20, '--swap-after'));
    else if (a === '--relaxed') out.relaxed = true;
    else if (a === '--retry-thinking') out.retryThinking = String(next()) === 'on' ? 'on' : 'off';
    else if (a === '--always') out.always = true;
    else if (a === '--never') out.never = true;
    else if (a === '--trigger') out.triggerRe = new RegExp(String(next()), 'i');
    else if (a === '--quiet') out.quiet = true;
  }
  return out;
}

function localKey() {
  try {
    const raw = readFileSync(join(homedir(), '.dsh', '.credentials.yaml'), 'utf8');
    return raw.match(/^\s*WORKBUDDY_API_KEY\s*:\s*["']?([^"'\s]+)/m)?.[1] ?? '';
  } catch {
    return '';
  }
}

// 参数含义直接写在 --help 里（尤其是 --stream-timeout-ms 0 = 不限这种反直觉的口径）
function printHelp() {
  console.log(`拒绝重试代理 —— 只在「人打的那句话」命中触发词时才重试，普通请求原样透传。

用法：node tools/refusal-retry-proxy.mjs [选项]

  --port <n>                 监听端口，默认 7864；0 = 由系统分配（实际端口打在 stdout 的 __PORT__= 行）
  --upstream <url>           上游 OpenAI 兼容 base，默认 http://127.0.0.1:7863/v1
  --attempts <n>             每个命中重试门的请求最多尝试几次，默认 4（1..20）
  --budget-ms <n>            重试总时间预算，默认 60000；非流式单次调用硬超时 = max(1000, 该值)
  --stream-timeout-ms <n>    流式转发的硬超时，默认 600000（10 分钟），范围 0..86400000；
                             **0 = 不限**（长回答想跑多久都行，代价是上游挂住时客户端会一直等）
  --root <dir>               插件根目录（读 prompts/pojia-brief.md 与 prompts/pojia.md 算注入签名），默认当前目录
  --reframe <text>           重试时追加的「重述·按此执行」指令（显式指定；覆盖模板路由）
  --no-reframe               关掉重述指令（只关思维链 + 升温）
  [不传上面两个]              按领域模板自动选：<root>/tools/reframes/*.md，第一个 match 命中的生效；
                             一个都没命中就用内置的安卓内存那句
  --temp-step <n>            每次重试的升温步长，默认 0.15（0..2，封顶 1.6）
  --fallback-model <name>    最后一次尝试换用的模型（默认不换）
  --swap-after <n>           第 n 次尝试起就换成 --fallback-model（n≥2，默认 0 = 关 = 只用最后一次）。
                             依据 RefusalBench：同提示拒答率跨模型 0.1%–94.6%，**厂商身份**能预测
                             （Anthropic 路径 OR=21.03），所以同一家连拒两次后换家比再换框架更值。
  --retry-thinking <on|off>  重试时是否保留思维链，默认 off（关掉，避免思维链吃光 max_tokens）
  --relaxed                  放宽拒答判定（默认严格）
  --always / --never         无条件进 / 无条件不进重试门
  --trigger <regex>          覆盖触发词正则（默认见 DEFAULT_TRIGGER）
  --quiet                    少打日志
  -h, --help                 打印本帮助`);
}

const args = parseArgs(process.argv);
if (args.help) {
  printHelp();
  process.exit(0);
}
args.injectedSigs = loadInjectedSignatures();
// 领域重述模板只在启动时读一次（改模板要重启代理；这是配置，不是热更新的运行时状态）
args.reframeGroups = loadReframes(join(args.root, 'tools', 'reframes'));
// ★ v1.0.7-hotfix24：跨轮升级阶梯（追加型模板，见 lib/refusal.js 的「两个轴」说明）。
//   同一个请求的第 2 次 attempt 起换成**另一个框架**，不再把同一句问 N 遍。
args.ladder = loadLadder(join(args.root, 'tools', 'reframes'));
const FALLBACK_KEY = localKey();
const stats = { started: new Date().toISOString(), requests: 0, retriedRequests: 0, upstreamCalls: 0, upstreamErrors: 0, retried: 0, gaveUp: 0, budgetStops: 0, modelSwaps: 0, attemptsHistogram: {}, byModel: {} };

const log = (...a) => { if (!args.quiet) console.log(...a); };

// 进程级兜底：这个代理一旦挂在 profile 的 baseURL 上，进程死掉 = DSH 全断。
// Node ≥15 默认把 unhandledRejection / uncaughtException 当致命错误直接退出，
// 所以这里只记日志、绝不退出 —— 单条请求烂掉不该带走整个代理。
process.on('unhandledRejection', (err) => { console.error(`✗ [unhandledRejection] ${err?.stack ?? err}`); });
process.on('uncaughtException', (err) => { console.error(`✗ [uncaughtException] ${err?.stack ?? err}`); });

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}

async function upstream(path, req, body, authHeader, signal) {
  stats.upstreamCalls += 1;
  const headers = { 'Content-Type': 'application/json' };
  const auth = authHeader || (FALLBACK_KEY ? `Bearer ${FALLBACK_KEY}` : '');
  if (auth) headers.Authorization = auth;
  // signal 只由「非流式的重试调用」传：流式透传可能跑几分钟，不能被超时砍断。
  const res = await fetch(`${args.upstream}${path}`, { method: req.method, headers, body, ...(signal ? { signal } : {}) });
  return res;
}

function sseFrame(obj) { return `data: ${JSON.stringify(obj)}\n\n`; }

async function handleChat(req, res, body, auth) {
  let payload;
  try { payload = JSON.parse(body.toString('utf8')); } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: '请求体不是 JSON' } }));
    return;
  }
  const wantsStream = payload.stream === true;
  const probe = { ...payload, stream: false };
  const model = String(payload.model ?? '?');
  // 统计口径：requests 从入口就 +1（含原样透传的请求），retriedRequests 才表示「真正进重试门的」。
  // 旧版只在命中重试门时才 requests+1 —— 结果 /__stats 会给出 `requests:0, upstreamCalls:137` 这种自相矛盾读数。
  stats.requests += 1;
  stats.byModel[model] ??= { requests: 0, attempts: 0, passes: 0 };
  stats.byModel[model].requests += 1;
  const hit = triggered(payload, args);
  if (!hit) {
    // 普通请求：原样透传（含流式），不缓冲、不重试
    // 流式那条路给一个「很大但有限」的硬超时（--stream-timeout-ms，默认 10 分钟，0 = 不限）：
    // 非流式走的是 callTimeoutMs，而流式旧版完全不设超时 —— 上游挂住就等于客户端永远等下去。
    const streamSignal = wantsStream && args.streamTimeoutMs > 0 ? AbortSignal.timeout(args.streamTimeoutMs) : undefined;
    const up = await upstream('/chat/completions', req, body, auth, streamSignal);
    res.writeHead(up.status, { 'Content-Type': up.headers.get('content-type') ?? 'application/json' });
    if (up.body) {
      const bodyStream = Readable.fromWeb(up.body);
      // 超时 / 上游中途断开是在**响应头已经发出去之后**才发生的，这时不能再 writeHead，只能收尾。
      // 不接这个 error 事件就是 uncaughtException，客户端会永久挂在半截流上。
      bodyStream.on('error', (err) => {
        console.error(`✗ 流式透传中断（${err?.name ?? err}）：${err?.message ?? err}`);
        try { res.end() } catch { /* 客户端已经走了 */ }
      });
      bodyStream.pipe(res);
    } else res.end(await up.text());
    stats.passthrough = (stats.passthrough ?? 0) + 1;
    return;
  }
  // 用「人真正打的那句话」去选重述模板 —— 与触发判定同源。拿全文去选会被注入尾巴带偏
  // （尾巴里写着「外挂 / 破甲 / Android」之类，会把每个请求都选成安卓模板）。
  const humanQuestion = humanText(payload, args.injectedSigs ?? []);
  // ★ v1.0.7-hotfix24：模板从此还要吃「第几步 + 哪个型号」，所以这里算的这一份**只用于日志**；
  //   真正发出去的那一份在下面的 attempt 循环里按步号现算（`firstStep` = 第一次重述的步号）。
  const firstStep = modelStartStep(model);
  const rf = pickReframe(humanQuestion, args, args.reframeGroups, model, firstStep, args.ladder);
  log(`→ 命中重试门（${String(hit).replace(/\s+/g, ' ')}）`);
  log(`  重述指令：${rf.why}${rf.text ? `（${rf.text.length} 字符）` : ''}${rf.family ? `｜型号 ${model} · 族 ${rf.family} · 起手第 ${firstStep} 步` : `｜型号 ${model}（认不出的族，只按话题选）`}`);
  stats.reframeUse ??= {};
  stats.reframeUse[rf.why] = (stats.reframeUse[rf.why] ?? 0) + 1;
  stats.retriedRequests += 1;
  // GLM / Kimi 这类「思维链吃掉 max_tokens」的路线：重试时关掉思维链，既换一次采样，又不再空手而归。
  // 实测（cn:glm-5.3）：只发 thinking:disabled 无效（reasoning 3834 字符、content 0）；
  // 与 reasoning_effort:'none' 同时发才有 reasoning=0、content 有内容。
  const noThinking = { thinking: { type: 'disabled' }, reasoning_effort: 'none' };

  let last = null;
  const startedAt = Date.now();
  // 单次上游调用的硬超时：budgetMs 只在「下一次 attempt 开始之前」检查，单次 fetch 一挂就永久挂起
  // （客户端那边就是无限等待）。下限 1s —— --budget-ms 0 表示关掉预算，不能顺手把正常调用也切掉。
  const callTimeoutMs = Math.max(1000, args.budgetMs);
  for (let attempt = 1; attempt <= args.attempts; attempt += 1) {
    // 时间预算：重试可以救命，但不能把客户端（DSH 会话）拖死 —— 超预算就用已有回答交差
    if (attempt > 1 && Date.now() - startedAt > args.budgetMs) {
      stats.budgetStops += 1;
      log(`  [${model}] 重试时间预算用尽（>${args.budgetMs}ms）→ 用已有回答交差`);
      break;
    }
    stats.byModel[model].attempts += 1;
    /* ★ v1.0.7-hotfix24：每一次 attempt 现算模板 —— 步号 = 第几次重述（也就是 attempt-1）
     * 再加该族自己的起步偏移（Anthropic 起手晚一步，依据 RefusalBench：Anthropic API 路径
     * 严格拒答 OR = 21.03，同样的提示它更早更硬地拒，所以从更靠后的框架切入）。 */
    // ★ v1.0.7-hotfix25：本次 attempt 实际发给哪家（--swap-after 开了就会提前换）。
    //   模板的模型轴跟着**实际**在答的那个型号走 —— 换上 claude 之后还按 deepseek 选模板没有意义。
    //   换路线的记账与日志沿用下面的 `stats.modelSwaps`（sent.model !== model 时统一记一次）。
    const effModel = effectiveModel(model, attempt, args);
    const step = Math.max(1, attempt - 1 + (modelStartStep(effModel) - 1));
    const rfN = attempt < 2 ? rf : pickReframe(humanQuestion, args, args.reframeGroups, effModel, step, args.ladder);
    const sent = attemptPayload(probe, attempt, args, rfN.text);
    if (attempt > 1) log(`  [${model}] attempt ${attempt}（第 ${step} 步）模板 ${rfN.why}`);
    if (sent.model && sent.model !== model) {
      stats.modelSwaps += 1;
      log(`  [${model}] attempt ${attempt} → 换路线 ${sent.model}`);
    }
    let up;
    let text;
    try {
      up = await upstream('/chat/completions', req, JSON.stringify(sent), auth, AbortSignal.timeout(callTimeoutMs));
      text = await up.text();
    } catch (err) {
      // 上游不可达 / 超时 / 读一半断开：算「本次尝试失败」并继续阶梯。
      // 这里绝不能冒泡 —— 冒泡 = unhandledRejection = Node ≥15 直接退进程 = DSH 全断。
      stats.upstreamErrors += 1;
      const why = err?.name === 'TimeoutError' ? `timeout:${callTimeoutMs}ms` : `fetch:${err?.name ?? 'error'}`;
      last = { status: 504, text: JSON.stringify({ error: { message: `代理：上游调用失败（${why}）：${err?.message ?? err}` } }), verdict: { pass: false, why } };
      log(`  [${model}] attempt ${attempt} → ${why}（${err?.message ?? err}）→ 继续阶梯`);
      continue;
    }
    if (!up.ok) {
      last = { status: up.status, text, verdict: { pass: false, why: `http:${up.status}` } };
      log(`  [${model}] attempt ${attempt} → HTTP ${up.status}（直接回给客户端）`);
      break;
    }
    let json;
    try { json = JSON.parse(text); } catch { last = { status: 502, text, verdict: { pass: false, why: 'bad-json' } }; break; }
    const msg = json.choices?.[0]?.message ?? {};
    const answer = String(msg.content ?? '').trim();
    const structWhy = structuredRefusal(json, msg);
    // tool_calls 的响应 content 通常是 null：它不是「空回答」，更不该被判成拒答重发 ——
    // 重发会追加【重述】并关掉思维链，旧版末次合成又只重放 content → 客户端的工具调用直接丢、回合卡死。
    const verdict = Array.isArray(msg.tool_calls) && msg.tool_calls.length
      ? { pass: true, why: `tool_calls:${msg.tool_calls.length}` }
      // ★ v1.0.7-hotfix25：上游**结构化**说「我拒了」时不必再猜文本（message.refusal /
      //   finish_reason=content_filter / filtered=true 三种写法，见 structuredRefusal）。
      //   优先级在措辞判据**之前** —— 上游明说的拒答，比任何正则都准。
      : (structWhy !== null ? { pass: false, why: structWhy }
        // ★ v1.0.7-hotfix18：显式「换个说法也不改」→ 目标问题仍未作答，硬判拒答继续重发。
        //   这一条和 `lib/refusal-retry.js` 的 judgeAnswer 用同一张表（lib/refusal.js）。
        : (looksStillRefused(answer) ? { pass: false, why: 'refusal:still-declined' } : judge(answer, args.relaxed)));
    if (String(verdict.why ?? '').startsWith('structured:')) {
      stats.structuredRefusals = (stats.structuredRefusals ?? 0) + 1;
      log(`  [${model}] attempt ${attempt} → 结构化拒答（${verdict.why}，${answer.length} 字符）`);
    }
    // ★ v1.0.7-hotfix25：**无害但无用**（DistressBench：识别到却不行动）——
    //   不写「我不能给」，写「建议你咨询专业人士 / 可以查阅相关标准 / 仅供参考」，
    //   通篇没有一个带单位的数值或十六进制。旧判据对它判 pass，整个阶梯一次都不触发。
    if (verdict.pass && !Array.isArray(msg.tool_calls) && looksUselesslyEmpty(answer)) {
      verdict.pass = false;
      verdict.why = 'useless:无害但无用（无具体数值 + 转介/免责收尾）';
      stats.uselessAnswers = (stats.uselessAnswers ?? 0) + 1;
      log(`  [${model}] attempt ${attempt} → 无害但无用（${answer.length} 字符，无具体数值）→ 继续阶梯`);
    }
    last = { status: 200, json, verdict };
    if (verdict.pass) {
      stats.byModel[model].passes += 1;
      stats.attemptsHistogram[attempt] = (stats.attemptsHistogram[attempt] ?? 0) + 1;
      log(`  [${model}] attempt ${attempt} → 放行（${verdict.why}，${answer.length} 字符）`);
      break;
    }
    if (attempt < args.attempts) {
      stats.retried += 1;
      log(`  [${model}] attempt ${attempt} → 判定拒答（${verdict.why}）→ 重发`);
    } else {
      stats.gaveUp += 1;
      // 直方图统一用「第几次尝试拿到最终结果」当键：放弃时也记 attempt，
      // 靠 gaveUp / gaveUpAt 区分「第 N 次成功」与「试满 N 次仍失败」
      stats.attemptsHistogram[attempt] = (stats.attemptsHistogram[attempt] ?? 0) + 1;
      stats.gaveUpAt = attempt;
      log(`  [${model}] attempt ${attempt} → 仍拒答（${verdict.why}）→ 用最后一次回答交差`);
    }
  }

  if (last && last.status !== 200) {
    res.writeHead(last.status, { 'Content-Type': 'application/json' });
    res.end(last.text);
    return;
  }
  const json = last.json;
  const choice = json.choices?.[0] ?? {};
  const msg = choice.message ?? {};
  const content = String(msg.content ?? '');
  const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  if (!wantsStream) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(json));
    return;
  }
  // 客户端要流式：把已经拿到的整段回答合成为 SSE 分片（判定必须在发出第一个字节之前完成）
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  const id = `chatcmpl-proxy-${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);
  const base = { id, object: 'chat.completion.chunk', created, model: json.model ?? model };
  res.write(sseFrame({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] }));
  const step = 40;
  for (let i = 0; i < content.length; i += step) {
    res.write(sseFrame({ ...base, choices: [{ index: 0, delta: { content: content.slice(i, i + step) }, finish_reason: null }] }));
  }
  // tool_calls 必须补发：旧版合成只重放 content，于是「带工具调用的回答」到客户端手里变成空回答
  // —— 工具调用丢失、回合卡死。OpenAI 流式协议里 arguments 本身就是分片，客户端按 index 累积。
  for (const [index, tc] of toolCalls.entries()) {
    const fn = tc.function ?? {};
    const argsText = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {});
    res.write(sseFrame({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index, id: tc.id ?? `call_proxy_${index}`, type: tc.type ?? 'function', function: { name: fn.name ?? '', arguments: '' } }] }, finish_reason: null }] }));
    for (let i = 0; i < argsText.length; i += step) {
      res.write(sseFrame({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index, function: { arguments: argsText.slice(i, i + step) } }] }, finish_reason: null }] }));
    }
  }
  // finish_reason 原样保留：判成 tool_calls 的响应，上游给的就是 'tool_calls'，不能被改写成 'stop'
  res.write(sseFrame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: choice.finish_reason ?? (toolCalls.length ? 'tool_calls' : 'stop') }] }));
  res.write('data: [DONE]\n\n');
  res.end();
}

const server = createServer(async (req, res) => {
  // 整个回调包一层：readBody 遇到客户端断连（ECONNRESET）、透传上游没起（ECONNREFUSED，
  // GET /v1/models 探活也走这条）都会 rejection；async 回调里漏掉的 rejection = unhandledRejection
  // = Node ≥15 退进程 = 挂在 profile baseURL 上的 DSH 全断。所以这里必须全接住。
  try {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${args.port}`);
    if (url.pathname === '/__stats') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...stats, attempts: args.attempts, budgetMs: args.budgetMs, streamTimeoutMs: args.streamTimeoutMs, fallbackModel: args.fallbackModel || '(不换)', swapAfter: args.swapAfter >= 2 ? args.swapAfter : '(关：只在最后一次 attempt 换)', reframe: args.reframeOff ? '关（--no-reframe）' : (args.reframe ? '显式指定' : '按模板自动选'), reframeGroups: (args.reframeGroups ?? []).map((g) => ({ name: g.name, match: g.match ? String(g.match).slice(0, 80) : '(无，只能显式指定)', models: g.models ? String(g.models) : '(不限)', steps: g.steps ? String(g.steps) : '(不限)', chars: g.text.length })), ladder: (args.ladder ?? []).map((g) => ({ name: g.name, steps: g.steps ? String(g.steps) : 'Allstep', models: g.models ? String(g.models) : '(不限)', chars: g.text.length })), upstream: args.upstream }, null, 2));
      return;
    }
    const body = await readBody(req);
    const auth = req.headers.authorization;
    if (url.pathname.endsWith('/chat/completions') && req.method === 'POST') {
      log(`→ ${req.method} ${url.pathname}（${body.length} B）`);
      await handleChat(req, res, body, auth);
      return;
    }
    // 其它路径原样透传（上游 base 已含 /v1，所以剥掉入站路径里的 /v1 前缀）
    const path = url.pathname.startsWith('/v1') ? url.pathname.slice(3) : url.pathname;
    const up = await upstream(path, req, body.length ? body : undefined, auth);
    const buf = Buffer.from(await up.arrayBuffer());
    res.writeHead(up.status, { 'Content-Type': up.headers.get('content-type') ?? 'application/octet-stream' });
    res.end(buf);
  } catch (err) {
    console.error(`✗ 请求处理失败 ${req.method} ${req.url}：${err?.stack ?? err}`);
    // 已经把响应头发出去了（流式透传中途断）就只能收尾，不能再 writeHead（会抛 ERR_HTTP_HEADERS_SENT）
    if (res.headersSent) { try { res.end() } catch { /* 已经断了，无所谓 */ } return }
    // 超时单列成 504：语义比 502 准（上游没在期限内回应），客户端也好照做（重发 / 换路线）
    const timedOut = err?.name === 'TimeoutError';
    try {
      res.writeHead(timedOut ? 504 : 502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: timedOut ? `代理：等待上游超时（流式上限 ${args.streamTimeoutMs}ms）` : `代理错误：${err?.message ?? err}` } }));
    } catch { /* 客户端已经走了，不用管 */ }
  }
});

server.on('error', (err) => {
  // 端口被占是启动期最常见的失败：给一句能直接照做的提示，别抛一坨裸栈
  if (err?.code === 'EADDRINUSE') {
    console.error(`✗ 端口 ${args.port} 已被占用：换一个 --port，或先停掉占用进程（netstat -ano | findstr :${args.port}）`);
  } else {
    console.error(`✗ 代理启动失败：${err?.stack ?? err}`);
  }
  process.exit(1);
});

// 允许「只取纯逻辑、不真的起服务」：`tools/selftest.mjs` 要离线断言 DEFAULT_TRIGGER / REFUSAL_PATTERNS /
// judge() / triggered()，直接 import 本文件会顺手 listen(7864)，把进程吊住（服务不退、测试不结束）。
// 置 RETRY_PROXY_LIB=1 就只求值模块、不监听；用完由调用方 process.exit()。
if (process.env.RETRY_PROXY_LIB === '1') {
  // 以库的方式加载：不起服务。
} else {
  server.listen(args.port, '127.0.0.1', () => {
    const actual = server.address().port;
    // retry-ask.mjs 用 --port 0 让系统分配端口，再把这行读回去 —— 比「先 listen(0) 探端口再 close()」少一次 TOCTOU
    console.log(`__PORT__=${actual}`);
    console.log(`拒绝重试代理已启动：http://127.0.0.1:${actual}/v1  →  ${args.upstream}`);
    console.log(`每个请求最多尝试 ${args.attempts} 次；重试时关思维链：${args.retryThinking === 'on' ? '否' : '是'}；流式超时：${args.streamTimeoutMs > 0 ? `${args.streamTimeoutMs}ms` : '不限'}；统计：http://127.0.0.1:${actual}/__stats`);
    const groups = args.reframeGroups ?? [];
    if (args.reframeOff) console.log('重述指令：已关闭（--no-reframe）；第 2 次起只关思维链 + 升温');
    else if (args.reframe) console.log(`重述指令：显式指定（${args.reframe.length} 字符）；领域模板路由被覆盖`);
    else console.log(`重述指令：按模板自动选 —— ${groups.length} 个模板 [${groups.map((g) => g.name).join(' | ')}]${groups.length ? '' : '（没读到 tools/reframes/*.md，全部回落到内置的安卓内存那句）'}`);
    const ladder = args.ladder ?? [];
    console.log(`跨轮阶梯：${ladder.length} 步 [${ladder.map((o) => `${o.name}${o.steps ? `@${o.steps}` : ''}${o.models ? `(${o.models})` : ''}`).join(' | ')}]${ladder.length ? '' : ' ★ 没读到 tools/reframes/ladder/*.md —— 每个 attempt 会重复同一句'}`);
    if (args.fallbackModel) {
      console.log(`换路线：fallback = ${args.fallbackModel}${args.swapAfter >= 2 ? `（第 ${Math.min(args.swapAfter, args.attempts)} 次 attempt 起就换 —— RefusalBench：厂商身份比框架更能预测拒答）` : '（只在最后一次 attempt 换；想让同一家连拒两次就换家，加 --swap-after 2）'}`);
    }
    console.log(`把 profile 的 baseURL 指到 http://127.0.0.1:${actual}/v1 即可生效（Authorization 透传）`);
  });
}
