// dsh-work-gate v0.2.1
// 三道闸：派活闸（ctx.tools.guard）、改提示词闸（ctx.tools.guard）、回执闸（tools/post-execute）。
// 零 @deepseek-ai import：宿主在 app.asar 里，磁盘上 import 必然 ERR_MODULE_NOT_FOUND，而且宿主静默吞掉。
// 骨架参考 dsh-agent-orchestrator：命名导出 + apply(ctx, config) +
// 手写兜底读配置（不导出 Config）。

import fs from 'node:fs';
import { createRequire } from 'node:module';
const requireFromHere = createRequire(import.meta.url);
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const MODULE_DIR = fileURLToPath(new URL('.', import.meta.url));
function workspaceRoot() {
  const env = process.env.DSH_WORK_GATE_ROOT;
  return (typeof env === 'string' && env.trim()) ? env.trim() : process.cwd();
}

// 2026-12-13：派活正文检查抽到 tools/dispatch-guard.js，与 tools/wb-batch.js 共用同一份实现，
// 避免「两条派工路径保护不等价」。这里的 checkWorkflow 只是转发。
let sharedGuard = null;
try {
  sharedGuard = requireFromHere(path.join(MODULE_DIR, 'lib', 'dispatch-guard.cjs'));
} catch (e) {
  process.stderr.write('[dsh-work-gate] 共享检查模块没加载到，退回本地规则：' + String(e && e.message) + '\n');
}

// 2026-12-16：结构化回执对账（receipt-lint）。懒加载纯函数，失败只停用结构化分支。
let receiptLint = null;
try {
  receiptLint = requireFromHere(path.join(MODULE_DIR, 'lib', 'receipt-lint.cjs'));
} catch (e) {
  receiptLint = null;
  process.stderr.write('[dsh-work-gate] receipt-lint 没加载到，结构化回执闸停用：' + String(e && e.message) + '\n');
}

// 2026-12-18：闸 4（动作闸）配置。不可逆工具清单在 <工作区根>/tools/action-classes.json
//（本文件在 vendor/plugins/dsh-work-gate/，往上三级即工作区根）；可用环境变量
// DSH_WORK_GATE_ACTION_CLASSES 覆盖（自测与临时隔离用）。
// 文件缺失 / JSON 坏 / 没有 irreversible 数组：动作闸视为关闭、不拦，只写 stderr 一行说明。
function actionClassesCandidates() {
  const out = [];
  const env = process.env.DSH_WORK_GATE_ACTION_CLASSES;
  if (typeof env === 'string' && env.trim()) out.push(env.trim());
  out.push(path.join(workspaceRoot(), 'tools', 'action-classes.json'));
  out.push(path.join(MODULE_DIR, 'lib', 'action-classes.json'));
  return out;
}

let actionClasses = null; // null = 动作闸关闭
let actionClassesPathUsed = '';
{
  const candidates = actionClassesCandidates();
  for (const p of candidates) {
    let parsed = null;
    try {
      parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch (e) {
      continue; // 读不到 / 坏 JSON：试下一个候选
    }
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.irreversible)) {
      actionClasses = parsed;
      actionClassesPathUsed = p;
      break;
    }
    process.stderr.write('[dsh-work-gate] 动作闸停用：' + p + ' 里没有 irreversible 数组\n');
  }
  if (!actionClasses) {
    process.stderr.write('[dsh-work-gate] 动作闸停用：tools/action-classes.json 没加载到（试过 ' + candidates.join(' , ') + '）\n');
  }
}

const RECEIPT_BEGIN = '<!-- dsh-receipt:begin -->';
const RECEIPT_END = '<!-- dsh-receipt:end -->';
const CONTRACT_BEGIN = '<!-- dsh-contract:begin -->';
const RECEIPT_LOG_DEFAULT = () => path.join(workspaceRoot(), 'notes', 'receipt-log.jsonl');

export const name = 'work-gate';
export const inject = ['tools'];

// ---- 闸 1：派活 ------------------------------------------------------------

const FANOUT_TOOLS = new Set([
  'subagent',
  'subagent_fork',
  'subagent_claude_code',
  'subagent_codex',
  'orch_dispatch'
]);

// 「目标：」后面至少 20 个非空字符。
const GOAL_LINE_RE = /^\s*目标\s*[:：]\s*\S.{19,}/m;
// ---- 流程三道检查（2026-12-13 加）----
// 挖深收口：复述/挖深结论，至少 15 个非空字符。这是「挖深」与「动手」之间的断点。
const RECAP_RE = /^\s*(?:挖深收口|复述收口)\s*[:：]\s*\S.{14,}$/m;
// 一页纸规格：四段齐全，测试 seam 要带 文件:行号 或反引号命令。
const SPEC_KEYS = ['问题', '方案', '测试 seam', '验收'];
const SEAM_WITH_LOC_RE = /测试\s*seam\s*[:：][^\n]*(?:[^\s:：]+:\d+|\x60[^\x60\n]+\x60)/i;
// 批次标记：批次：L1 / L2 / L3 / L4
const BATCH_RE = /批次\s*[:：]\s*L([1-4])/i;
function workflowStateRoot() { return path.join(workspaceRoot(), '.scratch', 'workflow'); }
const TASK_ORDER_PATH_RE = /[^\s]*任务书[^\s]*\.md/g;
const LINT_SCRIPT = path.join(MODULE_DIR, 'lib', 'task-order-lint.cjs');
const LINT_TIMEOUT_MS = 15000;

const DENY_FANOUT_NO_GOAL =
  '派活被拦：正文缺一行「目标：<至少 20 字>」。先复述你要什么，再派。';

// ---- 闸 2：改提示词 --------------------------------------------------------

function loadPromptWhitelist() {
  const env = process.env.DSH_WORK_GATE_PROMPT_FILES;
  const list = (typeof env === 'string' && env.trim()) ? env.split(';') : [];
  return new Set(list.map(normalizePath).filter(Boolean));
}
let PROMPT_FILE_WHITELIST = loadPromptWhitelist();

const DEFAULT_LEDGER_PATH = () => path.join(workspaceRoot(), 'notes', 'rules-ledger.jsonl');
const LEDGER_WINDOW_MS = 30 * 60 * 1000;
const LEDGER_SCRIPT = path.join(MODULE_DIR, 'lib', 'rules-ledger.cjs');

// ---- 闸 3：回执 ------------------------------------------------------------

const NUDGE_TEXT =
  '上一次派活的回执没有任何运行证据（没有命令、没有 exit 码、没有 文件:行号、没有截图/音频路径）。' +
  '下一条消息请补：跑了什么命令、输出是什么。真跑不了就写「未验证: <原因>」。';

const BT = String.fromCharCode(96); // 反引号，避免在源码里出现字面量

const EVIDENCE_PATTERNS = [
  new RegExp(BT + '[^' + BT + '\\n]{2,}' + BT),                              // 反引号包着的命令
  /\bexit\s*(?:code|码)?\s*[:=：]?\s*\d+/i,                                // exit 0 / exit code 1
  /[A-Za-z0-9_\-\u4e00-\u9fa5]+\.[A-Za-z0-9]{1,8}\s*[:：]\s*\d{1,6}/,    // 文件:行号
  /[A-Za-z0-9_\-\/\\]+\.(?:png|jpe?g|gif|webp|wav|mp3|m4a|mp4|mov|webm)\b/i, // 截图/音频路径
  /未验证\s*[:：]/                                                            // 显式写「未验证: 原因」
];

const NUDGE_MEMORY_LIMIT = 200;

// ---- 模块级状态（重启即清） -------------------------------------------------

const counters = { fanoutDenied: 0, promptDenied: 0, receiptNudged: 0, workflowDenied: 0,
  contractChecked: 0, contractFailed: 0,
  prestepChecked: 0, prestepFailed: 0, prestepNoContract: 0,
  actionDenied: 0, actionPassed: 0
};
let lastPrestepVerdict = '';
const recentContracts = [];
const seenReceiptBlocks = [];
function receiptLedgerPath() {
  const env = process.env.DSH_WORK_GATE_RECEIPT_LOG;
  return (typeof env === 'string' && env.trim()) ? env.trim() : RECEIPT_LOG_DEFAULT();
}
function pushRecentContract(text) {
  const t = String(text || '');
  const sig = t;
  for (const c of recentContracts) { if (c.sig === sig) { c.at = Date.now(); return; } }
  recentContracts.push({ text: t, sig, at: Date.now() });
  if (recentContracts.length > 5) recentContracts.shift();
}
function appendReceiptLog(entry) {
  try { fs.appendFileSync(receiptLedgerPath(), JSON.stringify(entry) + '\n', 'utf8'); } catch { /* 账本写失败不影响放行 */ }
}
const nudgedCallIds = new Set();

let flags = resolveFlags({});

// ---- 小工具 ----------------------------------------------------------------

function ledgerPath() {
  const env = process.env.DSH_WORK_GATE_LEDGER;
  if (typeof env === 'string' && env.trim()) return env.trim();
  return DEFAULT_LEDGER_PATH();
}

// 小写、反斜杠转正斜杠、去掉重复斜杠。
function normalizePath(p) {
  if (typeof p !== 'string') return '';
  const s = p.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  return s.toLowerCase();
}

function baseName(p) {
  const parts = String(p).split('/');
  return parts[parts.length - 1] || String(p);
}

function readLedgerEntries() {
  let raw = '';
  try {
    raw = fs.readFileSync(ledgerPath(), 'utf8');
  } catch (e) {
    return []; // 文件不存在按空处理
  }
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      const obj = JSON.parse(t);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) out.push(obj);
    } catch (e) {
      // 坏行跳过
    }
  }
  return out;
}

function isRegisteredRecently(targetPath, now) {
  const want = normalizePath(targetPath);
  if (!want) return false;
  const stamp = typeof now === 'number' ? now : Date.now();
  for (const entry of readLedgerEntries()) {
    if (typeof entry.file !== 'string') continue;
    if (normalizePath(entry.file) !== want) continue;
    const at = Date.parse(entry.at);
    if (!Number.isFinite(at)) continue;
    if (Math.abs(stamp - at) <= LEDGER_WINDOW_MS) return true;
  }
  return false;
}

function resolveFlags(config) {
  const cfg = config && typeof config === 'object' ? config : {};
  const off = process.env.DSH_WORK_GATE === 'off';
  return {
    all: !off,
    gateFanout: !off && cfg.gateFanout !== false,
    gatePromptFiles: !off && cfg.gatePromptFiles !== false,
    gateReceipt: !off && cfg.gateReceipt !== false,
    gateWorkflow: !off && cfg.gateWorkflow !== false,
    gateAction: !off && cfg.gateAction !== false
  };
}

function runLint(filePath) {
  const res = spawnSync(process.execPath, [LINT_SCRIPT, filePath], {
    encoding: 'utf8',
    timeout: LINT_TIMEOUT_MS,
    windowsHide: true
  });
  let status = res.status;
  if (status === null || status === undefined) status = res.signal ? 124 : 1;
  return { status: status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

// ---- 闸 1 实现 -------------------------------------------------------------

function fanoutBody(exec) {
  const args = exec && exec.arguments ? exec.arguments : {};
  const raw = exec && exec.name === 'orch_dispatch' ? args.task : args.prompt;
  return typeof raw === 'string' ? raw : null;
}

function checkFanout(exec) {
  const body = fanoutBody(exec);
  if (body === null) return undefined; // 取不到字符串正文：不适用，放行

  if (!GOAL_LINE_RE.test(body)) {
    counters.fanoutDenied += 1;
    return DENY_FANOUT_NO_GOAL;
  }

  TASK_ORDER_PATH_RE.lastIndex = 0;
  const seen = new Set();
  let m = TASK_ORDER_PATH_RE.exec(body);
  while (m !== null) {
    const candidate = m[0].replace(/[，。；、)）】》"'\u0060]+$/u, '');
    if (candidate && !seen.has(candidate)) {
      seen.add(candidate);
      if (fs.existsSync(candidate)) {
        const lint = runLint(candidate);
        if (lint.status !== 0) {
          counters.fanoutDenied += 1;
          return (
            '派活被拦：任务书 lint 未过（' + candidate + '，exit ' + lint.status + '）。lint 原文：\n' +
            lint.stdout +
            (lint.stderr ? '\n' + lint.stderr : '')
          ).replace(/\s+$/, '');
        }
      }
    }
    m = TASK_ORDER_PATH_RE.exec(body);
  }

  return undefined;
}

// ---- 流程检查实现（挖深收口 / 一页纸规格 / 批次 PASS）----------------------

function readWorkflowState() {
  try {
    const raw = fs.readFileSync(path.join(workflowStateRoot(), 'state.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (e) {
    return {};
  }
}

function batchPassed(state, batch) {
  const b = state && state.batches ? state.batches[batch] : undefined;
  return Boolean(b && b.pass === true);
}

/**
 * 三道流程检查。返回 deny 字符串或 undefined。
 * 只对派活正文生效；不含批次标记时跳过批次检查（向后兼容）。
 */
function checkWorkflow(body, exec) {
  if (typeof body !== 'string' || body.trim() === '') return undefined;
  if (sharedGuard && typeof sharedGuard.checkDispatchBody === 'function') {
    const deny = sharedGuard.checkDispatchBody(body, { stateRoot: workflowStateRoot() });
    if (deny) counters.workflowDenied += 1;
    return deny;
  }
  // 兜底：共享模块缺失时用本地最小规则（只查收口，别让闸整个失效）
  if (!RECAP_RE.test(body)) {
    counters.workflowDenied += 1;
    return '派活被拦：缺「挖深收口：<≥15 字>」行。先复述需求与挖深结论，再派。';
  }
  return undefined;
}

// ---- 闸 2 实现 -------------------------------------------------------------

function checkPromptFile(exec) {
  const args = exec && exec.arguments ? exec.arguments : {};
  const raw = typeof args.file_path === 'string' ? args.file_path : args.path;
  if (typeof raw !== 'string' || !raw.trim()) return undefined;

  const target = normalizePath(raw);
  if (!PROMPT_FILE_WHITELIST.has(target)) return undefined;
  if (isRegisteredRecently(target)) return undefined;

  counters.promptDenied += 1;
  return (
    '改提示词被拦：' + baseName(target) + ' 近 30 分钟没有登记。先跑 node "' + LEDGER_SCRIPT +
    '" add "' + raw.trim() + '" "<这条规则能用什么命令判，判不出就写 无法判:理由>"'
  );
}

// ---- 闸 4 实现：动作（不可逆调用先批准，2026-12-18）------------------------

// 台账 LEDGER_WINDOW_MS 内有没有按工具名登记的批准。
// 匹配 entry.tool；没有 tool 字段时用 entry.file 的文件名兜底（与闸 2 共用同一条账本）。
function isToolApprovedRecently(toolName, now) {
  const want = String(toolName || '').trim().toLowerCase();
  if (!want) return false;
  const stamp = typeof now === 'number' ? now : Date.now();
  for (const entry of readLedgerEntries()) {
    let entryTool = '';
    if (typeof entry.tool === 'string' && entry.tool.trim()) {
      entryTool = entry.tool.trim().toLowerCase();
    } else if (typeof entry.file === 'string' && entry.file.trim()) {
      entryTool = baseName(entry.file).toLowerCase();
    }
    if (!entryTool || entryTool !== want) continue;
    const at = Date.parse(entry.at);
    if (!Number.isFinite(at)) continue;
    if (Math.abs(stamp - at) <= LEDGER_WINDOW_MS) return true;
  }
  return false;
}

/**
 * 闸 4：不可逆工具调用必须先有台账批准；不在清单里的可逆动作直接放行。
 * 匹配对象（2026-12-18 v2 修误伤）：只取 exec.name 小写后与 match 模式做精确相等（大小写不敏感），参数不参与命中；
 * pattern 支持字符串或数组（任一命中即不可逆）。
 * 返回 deny 字符串或 undefined（放行）。命名导出给 tools/action-gate.test.mjs 测真实现，宿主不调用。
 */
function checkAction(exec) {
  if (!actionClasses) return undefined; // 配置缺失：动作闸关闭
  const classes = Array.isArray(actionClasses.irreversible) ? actionClasses.irreversible : [];
  if (classes.length === 0) return undefined;
  // 2026-12-18 v2 修误伤：只按工具名精确相等匹配（大小写不敏感），参数不参与命中。
  // （上一版拿 name+JSON.stringify(args) 做包含匹配，参数文本里出现工具名就误拦，
  //  上线即实测：往文件里写工具名、派活正文提到它都被拦。）
  const nameLower = String((exec && exec.name) || '').trim().toLowerCase();
  if (!nameLower) return undefined; // 没有工具名：不适用，放行
  let hitTool = null;
  for (const cls of classes) {
    if (!cls || typeof cls !== 'object' || typeof cls.tool !== 'string' || !cls.tool.trim()) continue;
    const patterns = Array.isArray(cls.match)
      ? cls.match
      : (typeof cls.match === 'string' ? [cls.match] : []);
    // match 模式按「与工具名精确相等」判（大小写不敏感）；配置里 pattern 就填工具名本身。
    for (const p of patterns) {
      if (typeof p === 'string' && p && p.trim().toLowerCase() === nameLower) { hitTool = cls.tool; break; }
    }
    if (hitTool) break;
  }
  // 2026-12-18 覆盖扩展：arg-pattern 类——工具名精确相等 + 指定 field 的值匹配。
  // 修误伤底线：只在 exec.name 精确等于 rule.tool 时才取 exec.arguments[rule.field]；
  // 只按 rule 指定的单个字段判，绝不对整串 JSON 做包含匹配；没指定 field 的规则直接跳过。
  if (!hitTool) {
    const argRules = Array.isArray(actionClasses['arg-pattern']) ? actionClasses['arg-pattern'] : [];
    const args = (exec && exec.arguments && typeof exec.arguments === 'object') ? exec.arguments : {};
    for (const rule of argRules) {
      if (!rule || typeof rule !== 'object') continue;
      if (typeof rule.tool !== 'string' || !rule.tool.trim()) continue;
      // 工具名必须先精确相等（大小写不敏感），才谈得上看参数。
      if (rule.tool.trim().toLowerCase() !== nameLower) continue;
      if (typeof rule.field !== 'string' || !rule.field.trim()) continue; // 没 field：跳过
      const raw = args[rule.field];
      if (typeof raw !== 'string') continue; // 只认字符串字段
      let matched = false;
      if (typeof rule.equals === 'string') {
        matched = raw.trim().toLowerCase() === rule.equals.trim().toLowerCase();
      } else if (typeof rule.regex === 'string') {
        // 配置里的 (?i) 是 PCRE 内联旗标，JS RegExp 不认（构造即抛 SyntaxError）。
        // 剥掉前缀转成 i 旗标，语义不变；仍只判 rule 指定的单个字段。
        let pat = rule.regex;
        let flags = '';
        if (pat.startsWith('(?i)')) { flags += 'i'; pat = pat.slice(4); }
        try { matched = new RegExp(pat, flags).test(raw); } catch (e) { matched = false; }
      }
      if (matched) { hitTool = rule.tool; break; }
    }
  }
  if (!hitTool) return undefined; // 不在不可逆清单：可逆，放行

  if (isToolApprovedRecently(hitTool)) {
    counters.actionPassed += 1;
    process.stderr.write('action-gate: ' + hitTool + ' 已批准放行\n');
    return undefined;
  }
  counters.actionDenied += 1;
  return '动作被拦：' + hitTool + ' 属不可逆动作。先让负责人点头并在规则台账登记，再重试。';
}

export { checkAction };

// ---- 守闸入口（两道闸合一个函数：宿主没有 allow，deny 就翻不回来，顺序固定）----

function guard(exec) {
  if (!flags.all) return undefined;
  if (!exec || typeof exec !== 'object') return undefined;
  try {
    if (flags.gateWorkflow && FANOUT_TOOLS.has(exec.name)) {
      const deny = checkWorkflow(fanoutBody(exec) || '', exec);
      if (deny) return deny;
    }
    if (flags.gateFanout && FANOUT_TOOLS.has(exec.name)) {
      try { const ct = findContractText(exec); if (ct) pushRecentContract(ct); } catch { /* 合同记忆失败不拦派活 */ }
      const deny = checkFanout(exec);
      if (deny) return deny;
    }
    if (flags.gatePromptFiles && (exec.name === 'edit' || exec.name === 'write')) {
      const deny = checkPromptFile(exec);
      if (deny) return deny;
    }
    if (flags.gateAction) {
      const deny = checkAction(exec);
      if (deny) return deny;
    }
  } catch (e) {
    // 闸自己写坏了不能把所有工具锁死；但必须留痕，不许静默吞。
    process.stderr.write('[dsh-work-gate] guard 内部错误：' + String(e && e.message ? e.message : e) + '\n');
    return undefined;
  }
  return undefined;
}

// ---- 闸 3 实现 -------------------------------------------------------------

function collectText(value, out, depth) {
  const d = typeof depth === 'number' ? depth : 0;
  if (value === null || value === undefined) return out;
  if (typeof value === 'string') {
    out.push(value);
    return out;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    out.push(String(value));
    return out;
  }
  if (d > 6) return out;
  if (Array.isArray(value)) {
    for (const item of value) collectText(item, out, d + 1);
    return out;
  }
  if (typeof value === 'object') {
    try {
      out.push(JSON.stringify(value));
    } catch (e) {
      // 循环引用之类：丢整体，继续逐字段抓字符串
    }
    for (const key of Object.keys(value)) collectText(value[key], out, d + 1);
    return out;
  }
  return out;
}

// extractReceiptText 的拼接文本会把多行回执拆成多个 chunk，还会混进 JSON.stringify 的副本。
// 从整段文本里抓每个 begin…end 候选，返回 markers 之间的原文（已 trim）。
// 在候选里挑第一个是合法 JSON 的块（副本里的引号被转义，parse 会失败，真正的原文才会通过）。

function blockCandidates(raw, begin, end) {
  const s = String(raw == null ? '' : raw);
  const re = new RegExp(escapeRegExp(begin) + '([\\s\\S]*?)' + escapeRegExp(end), 'g');
  const out = [];
  let m = re.exec(s);
  while (m !== null) {
    out.push(m[1].trim());
    m = re.exec(s);
  }
  return out;
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}


function firstJsonBlock(raw, begin, end) {
  const cands = blockCandidates(raw, begin, end);
  for (const c of cands) {
    try { JSON.parse(c); return c; } catch (e) { /* 副本或坏 JSON，换下一个 */ }
  }
  return cands.length > 0 ? cands[0] : null;
}

/** 只收纯字符串（不 stringify 对象）：避免 JSON 副本里转义 markers 触发假 PARSE_ERROR（2026-12-17 实测）。 */
function collectPlainStrings(value, out, depth) {
  const d = typeof depth === 'number' ? depth : 0;
  if (value === null || value === undefined) return;
  if (typeof value === 'string') { out.push(value); return; }
  if (d > 6) return;
  if (Array.isArray(value)) { for (const it of value) collectPlainStrings(it, out, d + 1); return; }
  if (typeof value === 'object') { for (const k of Object.keys(value)) collectPlainStrings(value[k], out, d + 1); }
}

function extractReceiptText(result) {
  const parts = [];
  if (result && typeof result === 'object') {
    collectText(result.value, parts, 0);
    collectText(result.content, parts, 0);
  } else {
    collectText(result, parts, 0);
  }
  return parts.join('\n');
}

function hasEvidence(text) {
  if (!text) return false;
  for (const re of EVIDENCE_PATTERNS) {
    if (re.test(text)) return true;
  }
  return false;
}

function passThrough(next) {
  return typeof next === 'function' ? next() : { kind: 'accept' };
}

// 2026-12-16 实测：subagent 工具立即返回的只是异步启动回执 `started subagent hook-smoke`，
// 里面没有运行证据也没有 receipt markers；真正的最终回执以 subagent-settled 用户消息到达，
// 不经 tools/post-execute，钩子看不到。只认这一种形状，不吞别家 `started ...` 回执。
// extractReceiptText 会把对象先 JSON.stringify 成一行副本拼在最前，所以不能只用 ^ 锚整段开头：
// 逐行看「行首 started subagent」即可，整段首行也覆盖到；JSON 副本里该串不在行首，不会误命中。
function isAsyncActivation(text) {
  const s = String(text || '');
  for (const line of s.split(/\r?\n/)) {
    if (/^started subagent\b/i.test(line.trim())) return true;
  }
  return false;
}

// 同一个 callId 只纠一次；没有 callId 就没法纠错，放行。
function nudgeOnce(exec, message, next) {
  const callId = typeof exec.callId === 'string' ? exec.callId : '';
  if (!callId) return passThrough(next);
  if (nudgedCallIds.has(callId)) return { kind: 'accept' };

  if (nudgedCallIds.size >= NUDGE_MEMORY_LIMIT) nudgedCallIds.clear();
  nudgedCallIds.add(callId);
  counters.receiptNudged += 1;

  // additionalContexts 的形状是 {id, role, source, content}。
  // id 与 source 不能省：宿主 dsh-agent-loop 会把这里每个 context 原样 inbox.splice 进去，
  // 不补字段的话落盘的 user 消息就缺 source.kind，dsh-session 的 assertMessageEventShape
  // 会在下次加载会话时抛错，界面直接白屏（2026-12-13 事故）。
  return {
    kind: 'accept',
    additionalContexts: [
      {
        id: 'gate-receipt-' + callId,
        role: 'user',
        source: { kind: 'runtime-context' },
        content: [{ type: 'text', text: message }]
      }
    ]
  };
}

// 找合同块：先看派活正文本身，没有就按 checkFanout 同款规则扫正文里的任务书 .md 路径逐个读文件。
function findContractText(exec) {
  const body = fanoutBody(exec);
  if (typeof body !== 'string') return null;
  if (body.includes(CONTRACT_BEGIN)) return body;
  TASK_ORDER_PATH_RE.lastIndex = 0;
  const seen = new Set();
  try {
    let m = TASK_ORDER_PATH_RE.exec(body);
    while (m !== null) {
      const candidate = m[0].replace(/[，。；、)）】》"'\u0060]+$/u, '');
      if (candidate && !seen.has(candidate)) {
        seen.add(candidate);
        try {
          const raw = fs.readFileSync(candidate, 'utf8');
          if (raw.includes(CONTRACT_BEGIN)) return raw;
        } catch (e) {
          // 读不到的文件跳过，继续找下一个候选
        }
      }
      m = TASK_ORDER_PATH_RE.exec(body);
    }
  } finally {
    TASK_ORDER_PATH_RE.lastIndex = 0;
  }
  return null;
}

// 结构化回执分支：text 含 RECEIPT_BEGIN 或 RECEIPT_END 才进来。返回纠错文本，null 表示放行。
function checkStructuredReceipt(exec, text) {
  if (!receiptLint) {
    return '结构化回执闸未启用：receipt-lint 没加载到，无法对账。请人工跑 node "lib/receipt-lint.cjs" receipt <合同> <回执> 核对。';
  }

  let receipt;
  try {
    const block = firstJsonBlock(text, RECEIPT_BEGIN, RECEIPT_END);
    if (block === null) throw new Error('标记不成对：receipt begin/end 缺一边');
    receipt = receiptLint.extractJson(block, 'receipt');
  } catch (e) {
    return (
      '结构化回执解析失败：' + String(e && e.message ? e.message : e) +
      '\n请按任务书模板第 8 节 markers 格式重交：' + RECEIPT_BEGIN + ' … ' + RECEIPT_END + ' 包住合法 JSON 回执。'
    );
  }

  const contractText = findContractText(exec);
  if (contractText === null) {
    return (
      '收到结构化回执但找不到合同块：请在派活正文内嵌 ' + CONTRACT_BEGIN + '…<!-- dsh-contract:end -->，' +
      '或引用带该合同块的任务书 .md'
    );
  }

  let contract;
  try {
    const cblock = firstJsonBlock(contractText, CONTRACT_BEGIN, '<!-- dsh-contract:end -->');
    contract = receiptLint.extractJson(cblock === null ? contractText : cblock, 'contract');
  } catch (e) {
    return (
      '合同块解析失败：' + String(e && e.message ? e.message : e) +
      '\n请检查派活正文或任务书里的 ' + CONTRACT_BEGIN + '…<!-- dsh-contract:end --> 块是否为合法 JSON 合同。'
    );
  }

  const res = receiptLint.lintReceipt(contract, receipt);
  counters.contractChecked += 1;
  if (res && res.verdict === 'PASS') return null;

  counters.contractFailed += 1;
  const lines = Array.isArray(res && res.lines) ? res.lines.join('\n') : '';
  if (res && res.verdict === 'NEED_REVIEW') {
    return (
      '回执对账 NEED_REVIEW（验收通过但偏差命中合同假设，先重评再决定继续）：\n' + lines +
      '\n把偏差与重评结论写进回执或任务书第 7 节，主脑确认后才能放行。'
    );
  }
  return (
    '回执对账 FAIL（验收未过，打回重交）：\n' + lines +
    '\n修完把回执按 markers 重交；缺什么补什么，不许只写结论。'
  );
}

// 异步收口对账（2026-12-17）：agent/pre-step 只读扫描消息里的 dsh-receipt 块，
// 按回执任务号匹配唯一合同再跑 lint；结果进计数与 notes/回执对账.jsonl。
// 绝不改消息、不拦 step：写消息那类做法有会话形状风险（2026-12-13 白屏教训）。
// 子智能体最终回执以 subagent-settled 用户消息进 inbox，post-execute 看不到，这里是唯一能机器看见它的点。
function onPreStep(payload, next) {
  const forward = () => (typeof next === 'function' ? next() : { kind: 'enter', messages: (payload && payload.messages) || [] });
  try {
    if (!receiptLint) return forward();
    const parts = [];
    collectPlainStrings(payload && payload.messages, parts, 0);
    const text = parts.join('\n');
    if (!text.includes(RECEIPT_BEGIN) && !text.includes(RECEIPT_END)) return forward();
    let scanFrom = 0;
    while (true) {
      const i = text.indexOf(RECEIPT_BEGIN, scanFrom);
      if (i < 0) break;
      const j = text.indexOf(RECEIPT_END, i);
      if (j < 0) break;
      const block = text.slice(i, j + RECEIPT_END.length);
      scanFrom = j + RECEIPT_END.length;
      const sig = block;
      if (seenReceiptBlocks.includes(sig)) continue;
      if (seenReceiptBlocks.length >= 200) seenReceiptBlocks.shift();
      seenReceiptBlocks.push(sig);
      let receipt = null;
      try { receipt = receiptLint.extractJson(block, 'receipt'); } catch { receipt = null; }
      if (!receipt) {
        counters.prestepFailed += 1;
        lastPrestepVerdict = '(parse) PARSE_ERROR';
        appendReceiptLog({ ts: new Date().toISOString(), task: '(parse)', verdict: 'PARSE_ERROR' });
        continue;
      }
      // Async receipts can arrive out of order. Never guess between revisions.
      const matches = [];
      for (const entry of recentContracts) {
        try {
          const parsed = receiptLint.extractJson(entry.text, 'contract');
          if (parsed && typeof receipt.task === 'string' && receipt.task.trim() && parsed.task === receipt.task) matches.push(parsed);
        } catch { /* unmatched contracts cannot establish a pass */ }
      }
      if (matches.length !== 1) {
        const verdict = matches.length ? 'AMBIGUOUS_CONTRACT' : 'NO_CONTRACT';
        if (matches.length) counters.prestepFailed += 1;
        else counters.prestepNoContract += 1;
        lastPrestepVerdict = String(receipt.task || '(?)') + ' ' + verdict;
        appendReceiptLog({ ts: new Date().toISOString(), task: String(receipt.task || ''), verdict });
        continue;
      }
      const contract = matches[0];
      const res = receiptLint.lintReceipt(contract, receipt);
      counters.prestepChecked += 1;
      const verdict = res && res.verdict ? res.verdict : 'UNKNOWN';
      lastPrestepVerdict = String(contract.task || '(?)') + ' ' + verdict;
      if (verdict !== 'PASS') counters.prestepFailed += 1;
      appendReceiptLog({ ts: new Date().toISOString(), task: String(contract.task || ''), verdict });
    }
  } catch (e) {
    process.stderr.write('[dsh-work-gate] pre-step 回执扫描内部错误：' + String(e && e.message ? e.message : e) + '\n');
  }
  return forward();
}

function onPostExecute(exec, result, next) {
  if (!flags.all || !flags.gateReceipt) return passThrough(next);
  if (!exec || !FANOUT_TOOLS.has(exec.name)) return passThrough(next);

  const text = extractReceiptText(result);
  if (isAsyncActivation(text)) return passThrough(next);
  if (text.includes(RECEIPT_BEGIN) || text.includes(RECEIPT_END)) {
    const message = checkStructuredReceipt(exec, text);
    if (message === null) return passThrough(next);
    return nudgeOnce(exec, message, next);
  }

  if (hasEvidence(text)) return passThrough(next);
  return nudgeOnce(exec, NUDGE_TEXT, next);
}

// ---- 插件入口 --------------------------------------------------------------

export function apply(ctx, config) {
  if (config && Array.isArray(config.promptFiles)) {
    PROMPT_FILE_WHITELIST = new Set(config.promptFiles.map(normalizePath).filter(Boolean));
  }
  flags = resolveFlags(config);

  // 两道 guard 合在一个函数里：宿主没有 allow 结果，deny 就翻不回来，
  // 顺序固定为「派活 → 改提示词」，后者不会覆盖前者。
  ctx.tools.guard(guard);

  ctx.on('tools/post-execute', onPostExecute);
  try { ctx.on('agent/pre-step', onPreStep, { global: true }); } catch (e) { process.stderr.write('[dsh-work-gate] agent/pre-step 没挂上：' + String(e && e.message ? e.message : e) + '\n'); }

  ctx.tools.register({
    name: 'work_gate_status',
    description: '查看 dsh-work-gate 三道闸的开关与计数（派活拦截 / 提示词拦截 / 回执纠正），只读。',
    parameters: {
      type: 'object',
      properties: {},
      required: []
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' }
        },
        // required 必须写在对象层、且是字符串数组，否则宿主 schema 校验不认。
        required: ['ok', 'text']
      },
      // 宿主强制要求 { schema, render } 成对；只给 schema 会在 apply 时抛
      // "tool X must declare output { schema, render, presentationMeta? }"。
      render: function (_args, value) {
        return [{ type: 'text', text: String(value && value.text ? value.text : '') }];
      }
    },
    async execute() {
      const lines = [
        'dsh-work-gate 三道闸：',
        '派活闸 gateFanout：' + (flags.gateFanout ? '开' : '关') +
          '（拦 ' + Array.from(FANOUT_TOOLS).join('/') + '，已拦 ' + counters.fanoutDenied + ' 次）',
        '改提示词闸 gatePromptFiles：' + (flags.gatePromptFiles ? '开' : '关') +
          '（白名单 ' + PROMPT_FILE_WHITELIST.size + ' 个文件，已拦 ' + counters.promptDenied + ' 次）',
        '回执闸 gateReceipt：' + (flags.gateReceipt ? '开' : '关') +
          '（已纠 ' + counters.receiptNudged + ' 次，记住 callId ' + nudgedCallIds.size + ' 条）',
        '结构化回执闸：' + (receiptLint ? '开' : '关（receipt-lint 未加载）') +
          '（已对账 ' + counters.contractChecked + ' 次，失败/需重评 ' + counters.contractFailed + ' 次）',
        '异步回执对账：扫 ' + counters.prestepChecked + '（FAIL ' + counters.prestepFailed + '，NO_CONTRACT ' + counters.prestepNoContract + '）最近 ' + (lastPrestepVerdict || '无') + '，账本 ' + receiptLedgerPath(),
        '流程检查 gateWorkflow：' + (flags.gateWorkflow ? '开' : '关') +
          '（挖深收口 / 一页纸规格 / 批次 PASS，已拦 ' + counters.workflowDenied + ' 次）',
        '动作闸 gateAction：' + (flags.gateAction ? '开' : '关') +
          '（不可逆 ' + (actionClasses && Array.isArray(actionClasses.irreversible) ? actionClasses.irreversible.length : 0) +
          ' 类，已拦 ' + counters.actionDenied + ' 次，批准放行 ' + counters.actionPassed + ' 次，配置 ' + (actionClassesPathUsed || '未加载') + '）',
        '环境开关 DSH_WORK_GATE：' + (process.env.DSH_WORK_GATE === 'off' ? 'off（三闸全关）' : '未设 off'),
        '台账：' + ledgerPath()
      ];
      return { ok: true, text: lines.join('\n') };
    }
  });
}
