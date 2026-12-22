#!/usr/bin/env node
/**
 * dispatch-guard —— 派活正文的流程检查（唯一一份实现）。
 *
 * 为什么抽出来：2026-12-13 发现两条派工路径保护不等价——guard 拦 subagent 有流程三查，
 * tools/wb-batch.js 只有 lint，走 WB 能绕过闸。检查逻辑只能有一份，两处都调它。
 *
 * 检查四项（顺序固定，先报先改）：
 *   1 目标行：『目标：』后至少 20 个非空字符
 *   2 挖深收口：『挖深收口：』或『复述收口：』后至少 15 字
 *   3 一页纸规格：问题 / 方案 / 测试 seam / 验收 四段齐全，seam 带 文件:行号 或反引号命令
 *   4 批次前序 PASS：正文含『批次：Lx』时，前一批在 <stateRoot>/<task>/state.json 里 pass:true
 *
 * 用法：
 *   const { checkDispatchBody, taskOf, statePathOf } = require('./dispatch-guard.js');
 *   const deny = checkDispatchBody(body, { stateRoot: path.join(process.cwd(), '.scratch', 'workflow') });
 *
 * 只读：本模块不写任何文件。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const GOAL_RE = /^\s*目标\s*[:：]\s*\S.{19,}/m;
const RECAP_RE = /^\s*(?:挖深收口|复述收口)\s*[:：]\s*\S{15,}/m;
const SPEC_KEYS = ['问题', '方案', '测试 seam', '验收'];
const SEAM_WITH_LOC_RE = /测试\s*seam\s*[:：][^\n]*(?:[^\s:：]+:\d+|\x60[^\x60\n]+\x60)/i;
const BATCH_RE = /批次\s*[:：]\s*L([1-4])/i;
const TASK_RE = /^\s*任务\s*[:：]\s*(\S+)/m;

function taskOf(body) {
  const m = TASK_RE.exec(String(body || ''));
  return m ? m[1].replace(/[\\/:*?"<>|]/g, '_') : '_default';
}

function statePathOf(stateRoot, task) {
  return path.join(stateRoot, task || '_default', 'state.json');
}

function readState(stateRoot, task) {
  try {
    const raw = fs.readFileSync(statePathOf(stateRoot, task), 'utf8');
    const j = JSON.parse(raw);
    return j && typeof j === 'object' ? j : {};
  } catch (e) {
    return {};
  }
}

function batchPassed(state, batch) {
  const b = state && state.batches ? state.batches[batch] : undefined;
  return Boolean(b && b.pass === true);
}

function checkDispatchBody(body, opts) {
  const text = typeof body === 'string' ? body : '';
  if (text.trim() === '') return undefined;
  const o = opts && typeof opts === 'object' ? opts : {};
  const stateRoot = typeof o.stateRoot === 'string' && o.stateRoot ? o.stateRoot : path.join(process.cwd(), '.scratch', 'workflow');

  if (!GOAL_RE.test(text)) {
    return '派活被拦：正文缺一行「目标：<至少 20 字>」。先复述你要什么，再派。';
  }
  if (!RECAP_RE.test(text)) {
    return '派活被拦：缺「挖深收口：<≥15 字>」行。先复述需求与挖深结论，再派。';
  }
  const missing = SPEC_KEYS.filter(function (k) { return text.indexOf(k + '：') < 0 && text.indexOf(k + ':') < 0; });
  if (missing.length > 0) {
    return '派活被拦：一页纸规格缺 ' + missing.join(' / ') + '。四段写全：问题 / 方案 / 测试 seam / 验收。';
  }
  if (!SEAM_WITH_LOC_RE.test(text)) {
    return '派活被拦：「测试 seam」要带 文件:行号 或反引号命令，写清在哪个接口/边界测。';
  }
  if (!o.skipBatch) {
    const bm = BATCH_RE.exec(text);
    if (bm) {
      const cur = Number(bm[1]);
      const prev = cur - 1;
      if (prev >= 1) {
        const task = o.task || taskOf(text);
        const state = readState(stateRoot, task);
        if (!batchPassed(state, 'L' + prev)) {
          return '派活被拦：这批是 L' + cur + '，但 L' + prev + ' 没有 PASS 记录（' + statePathOf(stateRoot, task) + '）。先补上批验收，再开工。';
        }
      }
    }
  }
  return undefined;
}

module.exports = { checkDispatchBody, taskOf, statePathOf };