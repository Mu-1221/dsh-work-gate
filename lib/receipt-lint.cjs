#!/usr/bin/env node
/**
 * receipt-lint —— 任务书机读合同 + 子智能体结构化回执的对账哨兵（2026-12-16，三档工作逻辑第一批）
 *
 * 用法：
 *   node "./tools/receipt-lint.js" contract <任务书.md|contract.json>
 *   node "./tools/receipt-lint.js" receipt  <任务书.md|contract.json> <回执.md|receipt.json>
 *
 * 合同/回执可以是纯 JSON，也可以用 HTML 注释包起来：
 *   <!-- dsh-contract:begin --> ... <!-- dsh-contract:end -->
 *   <!-- dsh-receipt:begin  --> ... <!-- dsh-receipt:end  -->
 *
 * 回执退出码：0 = PASS（每条验收都有对得上的运行证据）
 *             1 = FAIL（缺证据 / 退出码不符 / 期望文本不符 / status 非 done / 形状不合法）
 *             2 = 参数错或 JSON 解析失败 / 合同本身不合法
 *             3 = NEED_REVIEW（验收全过，但 deviations 推翻了合同里的 assumptions，先重评）
 *
 * 只读：本模块不写任何文件，只用 Node 内置模块。
 */
'use strict';

const fs = require('node:fs');

const BLOCK = {
  contract: { begin: '<!-- dsh-contract:begin -->', end: '<!-- dsh-contract:end -->' },
  receipt: { begin: '<!-- dsh-receipt:begin -->', end: '<!-- dsh-receipt:end -->' },
};
const STATUSES = ['done', 'partial', 'blocked', 'failed'];

function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function nonEmpty(v) { return typeof v === 'string' && v.trim().length > 0; }

/** 从纯 JSON 或带标记的 markdown 里取出 JSON 对象 */
function extractJson(text, kind) {
  const raw = String(text == null ? '' : text).replace(/^\uFEFF/, '');
  let body = raw.trim();
  const b = BLOCK[kind];
  if (b) {
    const i = raw.indexOf(b.begin);
    const j = raw.indexOf(b.end);
    if (i >= 0 && j > i) body = raw.slice(i + b.begin.length, j).trim();
    else if (i >= 0 || j >= 0) throw new Error('标记不成对：' + kind + ' begin/end 缺一边');
  }
  // 容忍 ```json 围栏
  const fence = /^```(?:json)?\s*\n([\s\S]*?)\n```\s*$/.exec(body);
  if (fence) body = fence[1].trim();
  let obj;
  try { obj = JSON.parse(body); } catch (e) { throw new Error('JSON 解析失败：' + e.message); }
  if (!isObj(obj)) throw new Error('顶层必须是 JSON 对象');
  return obj;
}

/** expect 语法：exit=N [; contains=文本]。返回 {exit, contains, errors} */
function parseExpect(expect) {
  const out = { exit: undefined, contains: undefined, errors: [] };
  if (!nonEmpty(expect)) { out.errors.push('expect 为空'); return out; }
  const parts = String(expect).split(/[;；]/).map(function (s) { return s.trim(); }).filter(Boolean);
  for (const p of parts) {
    let m = /^exit\s*=\s*(\d+)$/i.exec(p);
    if (m) { out.exit = Number(m[1]); continue; }
    m = /^contains\s*=\s*([\s\S]+)$/i.exec(p);
    if (m) { out.contains = m[1]; continue; }
    out.errors.push('expect 看不懂的项「' + p + '」（只认 exit=N 和 contains=文本）');
  }
  if (parts.length === 0) out.errors.push('expect 为空');
  else if (out.exit === undefined && out.contains === undefined) out.errors.push('expect 没给 exit=N 或 contains=文本');
  return out;
}

/** 校验合同形状。返回 {ok, errors} */
function validateContract(c) {
  const errors = [];
  if (!isObj(c)) return { ok: false, errors: ['合同不是对象'] };
  if (!nonEmpty(c.task)) errors.push('task 必填');
  if (c.tier !== 'M' && c.tier !== 'L') errors.push('tier 只能是 M 或 L（S 快活不写合同）');
  if (!nonEmpty(c.goal)) errors.push('goal 必填');
  if (c.role !== undefined && !['exec', 'decision'].includes(c.role)) errors.push('role 只能是 exec 或 decision');
  if (!nonEmpty(c.rollback)) errors.push('rollback 必填（没有就写 none）');
  if (c.assumptions !== undefined && !Array.isArray(c.assumptions)) errors.push('assumptions 必须是数组');
  const aIds = new Set();
  for (const a of Array.isArray(c.assumptions) ? c.assumptions : []) {
    if (!isObj(a) || !nonEmpty(a.id) || !nonEmpty(a.text)) { errors.push('assumptions 每项要有非空 id 和 text'); continue; }
    if (aIds.has(a.id)) errors.push('assumption id 重复：' + a.id);
    aIds.add(a.id);
  }
  if (!Array.isArray(c.acceptance) || c.acceptance.length === 0) {
    errors.push('acceptance 必须是非空数组');
  } else {
    const ids = new Set();
    for (const a of c.acceptance) {
      if (!isObj(a)) { errors.push('acceptance 每项必须是对象'); continue; }
      const tag = nonEmpty(a.id) ? a.id : '(无 id)';
      if (!nonEmpty(a.id)) errors.push('acceptance 某项缺 id');
      else if (ids.has(a.id)) errors.push('acceptance id 重复：' + a.id);
      else ids.add(a.id);
      if (!nonEmpty(a.criterion)) errors.push(tag + ' 缺 criterion');
      if (!nonEmpty(a.check_cmd)) errors.push(tag + ' 缺 check_cmd（验收必须能被一条命令判）');
      const pe = parseExpect(a.expect);
      for (const e of pe.errors) errors.push(tag + ' ' + e);
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * 对账：逐条 acceptance 找对得上的 evidence。纯函数。
 * 返回 {verdict:'PASS'|'FAIL'|'NEED_REVIEW', lines:[], checks:[{id,ok,reason}], reviewNeeded, errors}
 */
function lintReceipt(contract, receipt) {
  const lines = [];
  const checks = [];
  const vc = validateContract(contract);
  if (!vc.ok) return { verdict: 'FAIL', exitCode: 2, lines: vc.errors.map(function (e) { return '合同不合法：' + e; }), checks, reviewNeeded: false, errors: vc.errors };
  const errors = [];
  if (!isObj(receipt)) return { verdict: 'FAIL', exitCode: 1, lines: ['回执不是 JSON 对象'], checks, reviewNeeded: false, errors: ['回执不是对象'] };

  if (receipt.task !== contract.task) errors.push('任务号对不上：回执 ' + JSON.stringify(receipt.task) + ' ≠ 合同 ' + JSON.stringify(contract.task));
  if (!STATUSES.includes(receipt.status)) errors.push('status 非法：' + JSON.stringify(receipt.status) + '（只认 ' + STATUSES.join('/') + '）');
  else if (receipt.status !== 'done') errors.push('status=' + receipt.status + '，不是 done');
  if (receipt.changes !== undefined && !Array.isArray(receipt.changes)) errors.push('changes 必须是数组');
  if (receipt.evidence !== undefined && !Array.isArray(receipt.evidence)) errors.push('evidence 必须是数组');
  if (receipt.deviations !== undefined && !Array.isArray(receipt.deviations)) errors.push('deviations 必须是数组');
  const evidence = Array.isArray(receipt.evidence) ? receipt.evidence : [];
  const deviations = Array.isArray(receipt.deviations) ? receipt.deviations : [];

  const known = new Set(contract.acceptance.map(function (a) { return a.id; }));
  for (const a of contract.acceptance) {
    const pe = parseExpect(a.expect);
    const mine = evidence.filter(function (e) { return isObj(e) && e.acceptance_id === a.id; });
    if (mine.length === 0) {
      const reason = a.id + ' 缺证据：回执里没有 acceptance_id=' + a.id + ' 的 evidence';
      checks.push({ id: a.id, ok: false, reason }); errors.push(reason); lines.push('FAIL  ' + reason); continue;
    }
    let pass = null; const why = [];
    for (const e of mine) {
      if (!nonEmpty(e.cmd)) { why.push('cmd 为空'); continue; }
      if (typeof e.exit !== 'number' || !Number.isInteger(e.exit)) { why.push('exit 不是整数'); continue; }
      if (pe.exit !== undefined && e.exit !== pe.exit) { why.push('exit=' + e.exit + '，期望 ' + pe.exit); continue; }
      if (pe.contains !== undefined) {
        const hay = [typeof e.summary === 'string' ? e.summary : '', typeof e.output === 'string' ? e.output : ''].join('\n');
        if (!hay.includes(pe.contains)) { why.push('输出摘要不含期望文本「' + pe.contains + '」'); continue; }
      }
      pass = e; break;
    }
    if (pass) {
      checks.push({ id: a.id, ok: true, reason: 'exit=' + pass.exit });
      lines.push('PASS  ' + a.id + ' | `' + pass.cmd + '` exit=' + pass.exit + (pass.summary ? ' | ' + String(pass.summary).replace(/\s+/g, ' ').slice(0, 80) : ''));
    } else {
      const reason = a.id + ' 证据不符：' + (why.join('；') || '无可用 evidence');
      checks.push({ id: a.id, ok: false, reason }); errors.push(reason); lines.push('FAIL  ' + reason);
    }
  }
  for (const e of evidence) {
    if (isObj(e) && nonEmpty(e.acceptance_id) && !known.has(e.acceptance_id)) lines.push('NOTE  回执多出一条未对合同的 evidence：' + e.acceptance_id);
  }

  const hit = deviations.filter(function (d) { return isObj(d) && nonEmpty(d.assumption_id); });
  for (const d of hit) {
    const a = (contract.assumptions || []).find(function (x) { return x.id === d.assumption_id; });
    lines.push('REVIEW 假设 ' + d.assumption_id + (a ? '（' + a.text + '）' : '（合同里没这条假设，仍按需重评）') + ' 被挑战：' + (nonEmpty(d.finding) ? d.finding : '(未写 finding)'));
  }
  const reviewNeeded = hit.length > 0;
  let verdict, exitCode;
  if (errors.length > 0) { verdict = 'FAIL'; exitCode = 1; }
  else if (reviewNeeded) { verdict = 'NEED_REVIEW'; exitCode = 3; }
  else { verdict = 'PASS'; exitCode = 0; }
  lines.unshift('任务 ' + contract.task + ' → ' + verdict + '（' + checks.filter(function (c) { return c.ok; }).length + '/' + checks.length + ' 条验收有对得上的证据' + (reviewNeeded ? '；' + hit.length + ' 条偏差需重评' : '') + '）');
  return { verdict, exitCode, lines, checks, reviewNeeded, errors };
}

function readArg(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch (e) { throw new Error('读不到 ' + p + '：' + e.message); }
}

function main(argv) {
  const cmd = argv[0];
  try {
    if (cmd === 'contract') {
      if (!argv[1]) { console.error('用法: receipt-lint.js contract <任务书.md|contract.json>'); return 2; }
      const c = extractJson(readArg(argv[1]), 'contract');
      const v = validateContract(c);
      if (v.ok) { console.log('PASS  合同合规：' + c.task + '（' + c.tier + '，' + c.acceptance.length + ' 条验收，' + (c.assumptions || []).length + ' 条假设）'); return 0; }
      console.log('FAIL  合同不合规：'); for (const e of v.errors) console.log('  - ' + e); return 1;
    }
    if (cmd === 'receipt') {
      if (!argv[1] || !argv[2]) { console.error('用法: receipt-lint.js receipt <合同> <回执>'); return 2; }
      const c = extractJson(readArg(argv[1]), 'contract');
      const r = extractJson(readArg(argv[2]), 'receipt');
      const res = lintReceipt(c, r);
      for (const l of res.lines) console.log(l);
      return res.exitCode;
    }
    console.error('用法:\n  receipt-lint.js contract <任务书.md|contract.json>\n  receipt-lint.js receipt <合同> <回执>');
    return 2;
  } catch (e) {
    console.error('receipt-lint: ' + e.message);
    return 2;
  }
}

module.exports = { BLOCK, extractJson, parseExpect, validateContract, lintReceipt, STATUSES };

if (require.main === module) process.exitCode = main(process.argv.slice(2));
