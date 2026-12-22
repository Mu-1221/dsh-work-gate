#!/usr/bin/env node
/**
 * rules-ledger —— 规则台账：改提示词之前先登记「这条规则能用什么命令判」。
 *
 * 用法：
 *   node "./tools/rules-ledger.js" add <绝对路径> <checker 或 "无法判:理由">
 *   node "./tools/rules-ledger.js" list [N]
 *   node "./tools/rules-ledger.js" check <绝对路径>
 *
 * 台账落在 ./notes/规则台账.jsonl（可用 DSH_WORK_GATE_LEDGER 覆盖，桩测试用）。
 * 只写 UTF-8 无 BOM，只追加，不改已有行。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const DEFAULT_LEDGER = path.join(process.cwd(), 'notes', 'rules-ledger.jsonl');
const WINDOW_MS = 30 * 60 * 1000;

function ledgerPath() {
  const env = process.env.DSH_WORK_GATE_LEDGER;
  if (typeof env === 'string' && env.trim()) return env.trim();
  return DEFAULT_LEDGER;
}

// 小写、反斜杠转正斜杠、去掉重复斜杠——和插件里的归一化必须一致。
function normalizePath(p) {
  if (typeof p !== 'string') return '';
  const s = p.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  return s.toLowerCase();
}

function whoami() {
  const env = process.env.DSH_WORK_GATE_BY;
  if (typeof env === 'string' && env.trim()) return env.trim();
  if (process.env.USERNAME) return process.env.USERNAME;
  try {
    return os.userInfo().username;
  } catch (e) {
    return 'unknown';
  }
}

function readEntries() {
  let raw = '';
  try {
    raw = fs.readFileSync(ledgerPath(), 'utf8');
  } catch (e) {
    return [];
  }
  const out = [];
  for (const line of raw.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      const obj = JSON.parse(t);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) out.push(obj);
    } catch (e) {
      // 坏行跳过，不影响其它行
    }
  }
  return out;
}

function cmdAdd(file, checkerParts) {
  if (!file) {
    process.stderr.write('用法：node rules-ledger.js add <绝对路径> <checker 或 "无法判:理由">\n');
    return 3;
  }
  const checker = (checkerParts || []).join(' ').trim() || '无法判:未写判据';
  const entry = {
    file: normalizePath(file),
    at: new Date().toISOString(),
    checker: checker,
    by: whoami()
  };
  const target = ledgerPath();
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.appendFileSync(target, JSON.stringify(entry) + '\n', { encoding: 'utf8' });
  } catch (e) {
    process.stderr.write('写入台账失败：' + e.message + '\n');
    return 2;
  }
  process.stdout.write(JSON.stringify(entry) + '\n');
  return 0;
}

function cmdList(n) {
  const limit = Number.isFinite(Number(n)) && Number(n) > 0 ? Number(n) : 20;
  const entries = readEntries();
  if (entries.length === 0) {
    process.stdout.write('台账是空的：' + ledgerPath() + '\n');
    return 0;
  }
  const recent = entries.slice(-limit);
  for (const e of recent) {
    process.stdout.write(String(e.at || '?') + '  ' + String(e.file || '?') + '  ' + String(e.checker || '?') + '\n');
  }
  return 0;
}

function cmdCheck(file) {
  if (!file) {
    process.stderr.write('用法：node rules-ledger.js check <绝对路径>\n');
    return 3;
  }
  const want = normalizePath(file);
  const now = Date.now();
  let hit = null;
  for (const e of readEntries()) {
    if (typeof e.file !== 'string') continue;
    if (normalizePath(e.file) !== want) continue;
    const at = Date.parse(e.at);
    if (!Number.isFinite(at)) continue;
    if (Math.abs(now - at) <= WINDOW_MS) hit = e;
  }
  if (hit) {
    process.stdout.write('OK 已登记\n');
    return 0;
  }
  process.stdout.write('未登记\n');
  return 1;
}

function main(argv) {
  const cmd = argv[2];
  const rest = argv.slice(3);
  if (!cmd) {
    process.stderr.write('用法：\n  node rules-ledger.js add <绝对路径> <checker 或 "无法判:理由">\n  node rules-ledger.js list [N]\n  node rules-ledger.js check <绝对路径>\n');
    return 3;
  }
  if (cmd === 'add') return cmdAdd(rest[0], rest.slice(1));
  if (cmd === 'list') return cmdList(rest[0]);
  if (cmd === 'check') return cmdCheck(rest[0]);
  if (cmd === '--help' || cmd === '-h') {
    process.stdout.write('用法：\n  node rules-ledger.js add <绝对路径> <checker 或 "无法判:理由">\n  node rules-ledger.js list [N]\n  node rules-ledger.js check <绝对路径>\n');
    return 0;
  }
  process.stderr.write('未知子命令：' + cmd + '\n');
  return 3;
}

if (require.main === module) {
  process.exitCode = main(process.argv);
}

module.exports = { main, normalizePath, readEntries, ledgerPath, WINDOW_MS };
