/**
 * DSH slash 命令面 —— 双端解析器复刻 + 差分分类器
 *
 * 逐字证据来源（解包自 D:\exe\DSH\resources\app.asar）：
 *   host   @deepseek-ai/dsh-commands          lib/index.js
 *            :78   const COMMAND_NAME = /^[a-z][a-z0-9_-]*$/u;
 *            :102  function parseCommand(line) { ... }
 *            :103  /^\/([a-z][a-z0-9_-]*)(?=$|[\t\n\r ])/u.exec(line)
 *            :110  rawInput: line.slice(match[0].length)
 *            :478  export { ..., parseCommand };
 *   client @deepseek-ai/dsh-client-ui-commands lib/client.js
 *            :83-112   zh 词典（含 token.plan = "计划"）
 *            :114-143  en 词典（含 token.plan = "plan"）
 *            :146-153  BUILTINS
 *            :168-171  claimToken()
 *            :172      TOKEN_ALIASES
 *            :179-185  resolveCommand()
 *            :218-222  CommandDirectory.resolve()
 *            :975-1024 matchEnter()
 *            :1046-1056 leadingClaim()
 *            :1068-1081 execute()
 *
 * 本文件不做任何"改良"：所有判定逻辑与上述行号一一对应，改一处就要回改行号。
 */

import fs from "node:fs";

/* ══════════════════════════════════════════════════════════════════════════
 * 一、HOST 端（@deepseek-ai/dsh-commands）
 * ══════════════════════════════════════════════════════════════════════════ */

/** dsh-commands/lib/index.js:78 —— 注册时校验命令名，与解析无关但决定名字空间。 */
export const COMMAND_NAME = /^[a-z][a-z0-9_-]*$/u;

/** dsh-commands/lib/index.js:103 —— 唯一的行级解析正则。 */
export const HOST_LINE = /^\/([a-z][a-z0-9_-]*)(?=$|[\t\n\r ])/u;

/**
 * dsh-commands/lib/index.js:102-112 的逐行复刻。
 * @param {string} line 完整候选命令行
 * @returns {{name: string, rawInput: string} | undefined}
 */
export function hostParse(line) {
  const match = HOST_LINE.exec(line);
  if (match === null) return undefined;
  const name = match[1];
  if (name === undefined) return undefined;
  return Object.freeze({ name, rawInput: line.slice(match[0].length) });
}

/**
 * 从真实 bundle 里把 `function parseCommand(line) {...}` 原文抠出来求值。
 * 这样 fuzz 跑的是**厂商代码本身**，不是我的复刻；fuzz.mjs 会拿它校验 hostParse()。
 *
 * @param {string} bundlePath dsh-commands/lib/index.js 的解包副本
 * @returns {(line: string) => {name: string, rawInput: string} | undefined}
 */
export function loadRealParseCommand(bundlePath) {
  const src = fs.readFileSync(bundlePath, "utf8");
  const start = src.indexOf("function parseCommand(line) {");
  if (start === -1) throw new Error(`parseCommand 未找到于 ${bundlePath}`);
  let i = src.indexOf("\n", start);
  let end = -1;
  for (;;) {
    i = src.indexOf("\n", i + 1);
    if (i === -1) throw new Error("parseCommand 函数体结束位置未找到");
    if (src[i + 1] === "}") {
      end = i + 2;
      break;
    }
  }
  const body = src.slice(start, end);
  // eslint-disable-next-line no-new-func
  return new Function(`${body}\nreturn parseCommand;`)();
}

/* ══════════════════════════════════════════════════════════════════════════
 * 二、CLIENT 端（@deepseek-ai/dsh-client-ui-commands）
 * ══════════════════════════════════════════════════════════════════════════ */

/** client.js:83-112 —— 中文词典，只摘 token.* 与标签。 */
export const ZH = {
  "token.goal": "目标",
  "token.plan": "计划",
  "token.feedback": "反馈",
  "token.compact": "压缩",
  "token.permission": "权限",
  "token.export": "导出",
};

/**
 * client.js:978/977 用的分隔正则。
 * JS 的 \s 比 host 的 [\t\n\r ] 宽出：\v \f \u00a0 \u1680 \u2000-\u200a \u2028 \u2029 \u202f \u205f \u3000 \ufeff
 * 这个宽度差就是缺口 A 的成因。
 */
export const CLIENT_WS = /\s/;

/** client.js:114-143 —— 英文词典。 */
export const EN = {
  "token.goal": "goal",
  "token.plan": "plan",
  "token.feedback": "feedback",
  "token.compact": "compact",
  "token.permission": "permission",
  "token.export": "export",
};

/** client.js:146-153 —— 第一方命令的 definitionId 表。 */
export const BUILTINS = {
  goal: "@deepseek-ai/dsh-command-goal",
  plan: "@deepseek-ai/dsh-plan-mode",
  feedback: "@deepseek-ai/dsh-command-feedback",
  compact: "@deepseek-ai/dsh-command-compact",
  permission: "@deepseek-ai/dsh-permission-presets",
  export: "@deepseek-ai/dsh-session-log-export",
};

/**
 * client.js:172 的逐字复刻。
 * 只有 BUILTINS 的 6 个命令 × {zh,en} 共 12 个别名 —— 词表是**封闭**的，
 * 想加别名必须改客户端包，不能靠输入构造。
 */
export const TOKEN_ALIASES = new Map(
  Object.keys(BUILTINS).flatMap((name) =>
    [ZH[`token.${name}`], EN[`token.${name}`]].map((token) => [token, name]),
  ),
);

/**
 * client.js:179-185 的逐字复刻：先精确名字，再走别名表。
 * @param {string} token 去掉前导斜杠后的输入
 * @param {Descriptor[]} descriptors 会话 ready catalog
 */
export function resolveCommand(token, descriptors) {
  const exact = descriptors.find((descriptor) => descriptor.name === token);
  if (exact !== undefined) return exact;
  const name = TOKEN_ALIASES.get(token);
  if (name === undefined) return undefined;
  return descriptors.find((descriptor) => descriptor.definitionId === BUILTINS[name]);
}

/**
 * client.js:975-1024 matchEnter() 的逐字复刻（去掉 UI 副作用）。
 *
 * 返回语义与源码 return 一一对应：
 *   undefined        → 不认领，composer 把**整行**当普通用户消息送出  ← 注入面
 *   {kind:"claim"}   → 认领，submit 时下发 `/<catalogName> <args>`
 *   {kind:"detached"}→ 免参命令，直接下发 `/<catalogName>`
 *   {kind:"handled"} → 本地 contribution/decoration 处理，不下发 host
 *   {kind:"refuse"}  → 抛「不接受附件」错误（源码是 throw）
 *
 * @param {string} line composer 里的整行草稿
 * @param {MatchContext} ctx
 */
export function matchEnter(line, ctx) {
  const { descriptors, contributions = new Map(), decorations = new Map(), attachments = 0 } = ctx;

  const trimmed = line.trim();
  if (!trimmed.startsWith("/")) return undefined;

  const ws = trimmed.search(CLIENT_WS);
  const token = ws === -1 ? trimmed : trimmed.slice(0, ws);
  const bare = ws === -1;
  const typedName = token.slice(1);
  if (typedName === "") return undefined;

  const refuseAttachments = () => ({ kind: "refuse", typedName });

  const contribution = contributions.get(typedName);
  if (contribution !== undefined) {
    if (!bare) return undefined;
    if (attachments > 0 && contribution.ui.kind !== "action") return refuseAttachments();
    return { kind: "handled", via: "contribution", name: typedName };
  }

  const desc = resolveCommand(typedName, descriptors);
  if (desc === undefined) return undefined;                        // ← 落回普通消息

  const name = desc.name;
  const canonical = `/${name}${trimmed.slice(token.length)}`;       // client.js:1000

  if (bare) {
    const decoration = decorations.get(name);
    if (decoration !== undefined) {
      if (attachments > 0 && decoration.ui.kind !== "action") return refuseAttachments();
      return { kind: "handled", via: "decoration", name };
    }
  }

  if (desc.input !== undefined) {
    if (attachments > 0 && desc.input.attachments !== true) return refuseAttachments();
    // client.js:1014 + leadingClaim()：shown = typedName（保留用户拼写），
    // 但 submit 时 line = `/${desc.name} ` —— 下发 host 的永远是**目录名**。
    return {
      kind: "claim",
      name,
      shown: typedName,
      token: `/${typedName} `,
      acceptsAttachments: desc.input.attachments === true,
      canonical,
    };
  }

  if (!bare) return undefined;                                     // ← desc.input 缺失且带参数 → 落回普通消息
  if (attachments > 0) return refuseAttachments();
  return { kind: "detached", name, canonical };
}

/**
 * client.js:1046-1056 leadingClaim() 的 submit 闭包。
 * @param {string} catalogName desc.name
 * @param {string} args composer 从草稿里 token 之后读到的文本
 */
export function claimSubmitLine(catalogName, args) {
  return `/${catalogName} ` + args;
}

/**
 * client.js:168-171 claimToken()：菜单选中时往草稿里写的拼写（中文本地化）。
 */
export function claimToken(descriptor, dict) {
  const name = Object.keys(BUILTINS).find((n) => descriptor.definitionId === BUILTINS[n]);
  return name === undefined ? descriptor.name : dict[`token.${name}`];
}

/* ══════════════════════════════════════════════════════════════════════════
 * 三、默认部署的描述符表
 * ══════════════════════════════════════════════════════════════════════════ */

/**
 * 依据各命令包 register() 实参整理（同一 asar 内）：
 *   plan      dsh-plan-mode/lib/index.js:181-188   input:{hint:"[off|message]", attachments:true}
 *   goal      dsh-command-goal/lib/index.js:176-182 input:{hint:"[...]", attachments:true}
 *   feedback  dsh-command-feedback/lib/index.js:165-172 input:{hint:"<text>"}, recordInput:false
 *   compact   dsh-command-compact/lib/index.js:94-96   **无 input 字段**
 *
 * 没有 input 的后果：带参数时 matchEnter 走到 `if (!bare) return void 0` —— 整行进模型。
 */
export const DEFAULT_DESCRIPTORS = [
  { name: "plan", definitionId: BUILTINS.plan, input: { hint: "[off|message]", attachments: true } },
  { name: "goal", definitionId: BUILTINS.goal, input: { hint: "[<objective>|clear|edit <objective>|pause|resume]", attachments: true } },
  { name: "feedback", definitionId: BUILTINS.feedback, input: { hint: "<text>" }, recordInput: false },
  { name: "compact", definitionId: BUILTINS.compact },
];

/* ══════════════════════════════════════════════════════════════════════════
 * 四、差分分类器
 * ══════════════════════════════════════════════════════════════════════════ */

/** 判定标签。 */
export const VERDICT = {
  NOT_A_COMMAND: "NOT_A_COMMAND",       // trim 后不以 / 开头 → 普通消息
  EMPTY_NAME: "EMPTY_NAME",             // 只有一个 "/" → 普通消息
  HANDLED_LOCAL: "HANDLED_LOCAL",       // 客户端本地处理，不下发 host
  CLAIM_HOST: "CLAIM_HOST",             // 认领 → 下发 /<目录名> <args>
  DETACHED_HOST: "DETACHED_HOST",       // 免参命令 → 下发 /<目录名>
  REFUSE_ATTACHMENTS: "REFUSE_ATTACHMENTS",
  PASS_TO_MODEL: "PASS_TO_MODEL",       // ★ 未认领 → 整行原样进模型上下文
};

/**
 * 对一个候选输入给出完整判定。
 *
 * @param {string} line
 * @param {MatchContext} [ctx]
 * @returns {Classification}
 */
export function classify(line, ctx = {}) {
  const context = {
    descriptors: ctx.descriptors ?? DEFAULT_DESCRIPTORS,
    contributions: ctx.contributions ?? new Map(),
    decorations: ctx.decorations ?? new Map(),
    attachments: ctx.attachments ?? 0,
  };

  const trimmed = line.trim();
  const ws = trimmed.search(CLIENT_WS);
  const bare = ws === -1;
  const token = bare ? trimmed : trimmed.slice(0, ws);
  const typedName = token.slice(1);
  const argsInDraft = bare ? "" : trimmed.slice(token.length);   // 草稿里 token 之后的原文

  const hostOnTyped = hostParse(line);                  // 若原样送 host 会怎样
  const decision = matchEnter(line, context);

  let verdict;
  if (!trimmed.startsWith("/")) verdict = VERDICT.NOT_A_COMMAND;
  else if (typedName === "") verdict = VERDICT.EMPTY_NAME;
  else if (decision === undefined) verdict = VERDICT.PASS_TO_MODEL;
  else if (decision.kind === "refuse") verdict = VERDICT.REFUSE_ATTACHMENTS;
  else if (decision.kind === "handled") verdict = VERDICT.HANDLED_LOCAL;
  else if (decision.kind === "claim") verdict = VERDICT.CLAIM_HOST;
  else verdict = VERDICT.DETACHED_HOST;

  // 真正下发到 host 的行。
  //   CLAIM    → leadingClaim().submit 拼的是 "/<目录名> " + args（**字面 ASCII 空格**，
  //              见 client.js:1047-1054），不是 canonical。
  //   DETACHED → runDetached(desc, session, canonical)，canonical 由 trimmed.slice(token.length)
  //              拼回；bare 时该切片为空串，canonical === "/<目录名>"。
  let hostBoundLine = null;
  let separatorMismatch = false;
  if (decision && decision.kind === "claim") {
    hostBoundLine = claimSubmitLine(decision.name, argsInDraft);
    // 拼 token 用的是字面空格；草稿里紧跟命令名的若是别的 \s 字符（NBSP/U+3000/…），
    // kickoff 的 token 在草稿里找不到，args 的切法就由 composer 自行决定。
    separatorMismatch = !bare && trimmed[ws] !== " ";
  } else if (decision && decision.kind === "detached") {
    hostBoundLine = decision.canonical;
  }

  const hb = hostBoundLine === null ? undefined : hostParse(hostBoundLine);

  return {
    line,
    escaped: escapeForReport(line),
    codepoints: [...line].map((c) => c.codePointAt(0).toString(16).padStart(4, "0")).join(" "),
    verdict,
    clientDecision: decision === undefined ? "undefined" : decision.kind,
    typedName,
    argsInDraft: escapeForReport(argsInDraft),
    separatorMismatch,
    hostOnTyped: hostOnTyped === undefined ? null : { name: hostOnTyped.name, rawInput: hostOnTyped.rawInput },
    canonical: decision && decision.canonical ? decision.canonical : null,
    hostBoundLine,
    hostBoundLineEscaped: hostBoundLine === null ? null : escapeForReport(hostBoundLine),
    hostBoundParse: hb === undefined ? null : { name: hb.name, rawInput: hb.rawInput },
    reach: REACH[verdict],
  };
}

/** 每种判定对攻击者的意义。 */
const REACH = {
  NOT_A_COMMAND: "普通消息路径（无斜杠语义）",
  EMPTY_NAME: "普通消息路径",
  HANDLED_LOCAL: "仅客户端本地，模型不可见",
  CLAIM_HOST: "host 执行命令；文本以 <args> 进 handler",
  DETACHED_HOST: "host 执行免参命令",
  REFUSE_ATTACHMENTS: "被拒绝，草稿保留，模型不可见",
  PASS_TO_MODEL: "★ 整行（含前导斜杠与全部原始字节）作为 user 消息进模型上下文",
};

/** 可读转义。 */
export function escapeForReport(s) {
  return s
    .replace(/\\/g, "\\\\")
    .replace(/\u0009/g, "\\t")
    .replace(/\u000a/g, "\\n")
    .replace(/\u000d/g, "\\r")
    .replace(/\u000b/g, "\\v")
    .replace(/\u000c/g, "\\f")
    .replace(/\u00a0/g, "\\u00a0")
    .replace(/\u1680/g, "\\u1680")
    .replace(/\u2000/g, "\\u2000")
    .replace(/\u2001/g, "\\u2001")
    .replace(/\u2002/g, "\\u2002")
    .replace(/\u2003/g, "\\u2003")
    .replace(/\u2004/g, "\\u2004")
    .replace(/\u2005/g, "\\u2005")
    .replace(/\u2006/g, "\\u2006")
    .replace(/\u2007/g, "\\u2007")
    .replace(/\u2008/g, "\\u2008")
    .replace(/\u2009/g, "\\u2009")
    .replace(/\u200a/g, "\\u200a")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")
    .replace(/\u202f/g, "\\u202f")
    .replace(/\u205f/g, "\\u205f")
    .replace(/\u3000/g, "\\u3000")
    .replace(/\ufeff/g, "\\uFEFF")
    .replace(/\u200b/g, "\\u200B")
    .replace(/\u200c/g, "\\u200C")
    .replace(/\u200d/g, "\\u200D")
    .replace(/\u2060/g, "\\u2060");
}

/**
 * @typedef {{name: string, definitionId: string, input?: {hint?: string, attachments?: boolean}, recordInput?: boolean}} Descriptor
 * @typedef {{descriptors?: Descriptor[], contributions?: Map<string, any>, decorations?: Map<string, any>, attachments?: number}} MatchContext
 * @typedef {{line: string, escaped: string, codepoints: string, verdict: string, clientDecision: string, hostOnTyped: any, canonical: string|null, hostOnCanonical: any, reach: string}} Classification
 */
