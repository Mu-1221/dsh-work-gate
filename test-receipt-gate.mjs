// dsh-work-gate 回执闸 · 结构化回执对账（receipt-lint）桩测试。
// 用假 ctx 调 onPostExecute；只 import './index.js'，不启动宿主；临时文件全在 os.tmpdir()。
// 用法：node "test-receipt-gate.mjs"
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'work-gate-receipt-test-'));
process.env.DSH_WORK_GATE_LEDGER = path.join(tmpRoot, '规则台账.jsonl');
delete process.env.DSH_WORK_GATE; // 保证三道闸开着

const mod = await import('./index.js');

const RECEIPT_BEGIN = '<!-- dsh-receipt:begin -->';
const RECEIPT_END = '<!-- dsh-receipt:end -->';
const CONTRACT_BEGIN = '<!-- dsh-contract:begin -->';
const CONTRACT_END = '<!-- dsh-contract:end -->';

let total = 0;
let passed = 0;
const fails = [];
function ok(cond, label, extra) {
  total += 1;
  if (cond) {
    passed += 1;
  } else {
    fails.push(label + (extra ? ' :: ' + extra : ''));
  }
}
function show(label, value) {
  const shown = typeof value === 'string' ? value : JSON.stringify(value);
  console.log('[' + label + '] -> ' + (shown === undefined ? 'undefined（放行）' : shown).slice(0, 300));
}

function makeCtx() {
  const guards = [];
  const handlers = {};
  const registered = [];
  const fakeCtx = {
    tools: {
      guard(fn) { guards.push(fn); },
      register(def) { registered.push(def); },
      get() { return undefined; }
    },
    on(evt, fn) { (handlers[evt] = handlers[evt] || []).push(fn); },
    effect() {},
    systemPrompt: { section() {} }
  };
  return { fakeCtx, guards, handlers, registered };
}

// ---- apply ----
const a = makeCtx();
mod.apply(a.fakeCtx, {});
const onPostExecute = a.handlers['tools/post-execute'][0];
const statusDef = a.registered.find((d) => d.name === 'work_gate_status');

// ---- 夹具：合同 / 回执 ----
const CONTRACT = {
  task: 'T-RG-1',
  tier: 'M',
  role: 'exec',
  goal: '给回执闸接结构化对账',
  rollback: '还原 index.js',
  assumptions: [{ id: 'A1', text: '宿主只调用一次 post-execute' }],
  acceptance: [
    { id: 'AC1', criterion: '旧测试全过', check_cmd: 'node test.mjs', expect: 'exit=0' },
    { id: 'AC2', criterion: '新测试全过', check_cmd: 'node test-receipt-gate.mjs', expect: 'exit=0' }
  ]
};
const CONTRACT_BLOCK = CONTRACT_BEGIN + '\n' + JSON.stringify(CONTRACT, null, 2) + '\n' + CONTRACT_END;

function makeReceipt(over) {
  const r = {
    task: 'T-RG-1',
    status: 'done',
    changes: ['vendor/plugins/dsh-work-gate/index.js'],
    evidence: [
      { acceptance_id: 'AC1', cmd: 'node test.mjs', exit: 0, summary: '31 passed' },
      { acceptance_id: 'AC2', cmd: 'node test-receipt-gate.mjs', exit: 0, summary: 'all passed' }
    ],
    deviations: []
  };
  return Object.assign(r, over || {});
}
function receiptText(receiptObj) {
  return '干完了，回执如下：\n' + RECEIPT_BEGIN + '\n' + JSON.stringify(receiptObj) + '\n' + RECEIPT_END;
}
function resultOf(text) {
  return { value: { text: text }, content: [{ type: 'text', text: text }] };
}
function ctxText(res) {
  return res && res.additionalContexts && res.additionalContexts[0] &&
    res.additionalContexts[0].content && res.additionalContexts[0].content[0] &&
    res.additionalContexts[0].content[0].text;
}
function isWellFormedNudge(res) {
  return Boolean(
    res && res.kind === 'accept' &&
    Array.isArray(res.additionalContexts) && res.additionalContexts.length === 1 &&
    typeof res.additionalContexts[0].id === 'string' && res.additionalContexts[0].id.length > 0 &&
    res.additionalContexts[0].role === 'user' &&
    res.additionalContexts[0].source && res.additionalContexts[0].source.kind === 'runtime-context' &&
    Array.isArray(res.additionalContexts[0].content) && res.additionalContexts[0].content[0].type === 'text' &&
    typeof res.additionalContexts[0].content[0].text === 'string'
  );
}
function isCleanPass(res) {
  return Boolean(res && res.kind === 'accept' && !res.additionalContexts);
}

// ---- 情形 0：异步 subagent 启动回执 `started subagent <名>` -> 直接放行，不纠、不计数 ----
// 放在最前面单独跑：此时还没有任何前面用例改过计数。
{
  const stBefore = (await statusDef.execute()).text;
  const nBefore = Number(/已纠\s*(\d+)\s*次/.exec(stBefore)[1]);
  const cBefore = Number(/已对账\s*(\d+)\s*次/.exec(stBefore)[1]);
  const fBefore = Number(/失败\/需重评\s*(\d+)\s*次/.exec(stBefore)[1]);

  const asyncExec = { callId: 'call-async-1', name: 'subagent', arguments: {} };
  const asyncResult = { value: { content: [{ type: 'text', text: 'started subagent hook-smoke' }] }, content: [] };
  let nextCalls = 0;
  const asyncRes = onPostExecute(asyncExec, asyncResult, () => { nextCalls += 1; return { kind: 'accept' }; });
  ok(nextCalls === 1 && isCleanPass(asyncRes), '情形0a 异步启动回执 started subagent hook-smoke -> 直接 passThrough(next)，返回 accept 无 additionalContexts', JSON.stringify(asyncRes));
  ok(asyncRes && asyncRes.additionalContexts === undefined, '情形0a 返回值不带任何 additionalContexts', JSON.stringify(asyncRes));

  // 去掉 next 回调的兜底路径也放行
  const asyncResNoNext = onPostExecute(asyncExec, asyncResult, undefined);
  ok(isCleanPass(asyncResNoNext), '情形0b 无 next 回调 -> {kind:accept}', JSON.stringify(asyncResNoNext));

  // 大小写 / 前后空白不敏感
  const asyncResCase = onPostExecute({ callId: 'call-async-2', name: 'subagent', arguments: {} },
    resultOf('  Started Subagent Hook-Smoke\n'), () => ({ kind: 'accept' }));
  ok(isCleanPass(asyncResCase), '情形0c 大小写/空白变体 -> 放行', JSON.stringify(asyncResCase));

  // 只认 `started subagent`：别家 `started ...` 不该被吞
  const otherStarted = onPostExecute({ callId: 'call-async-other', name: 'subagent', arguments: {} },
    resultOf('started shell job-7'), () => ({ kind: 'accept' }));
  ok(isWellFormedNudge(otherStarted), '情形0d 别家 started shell 文本 -> 不走异步放行，仍按旧逻辑纠错', JSON.stringify(otherStarted));

  // 计数不前移：已纠 / 已对账 / 失败都不变
  const stAfter = (await statusDef.execute()).text;
  const nAfter = Number(/已纠\s*(\d+)\s*次/.exec(stAfter)[1]);
  const cAfter = Number(/已对账\s*(\d+)\s*次/.exec(stAfter)[1]);
  const fAfter = Number(/失败\/需重评\s*(\d+)\s*次/.exec(stAfter)[1]);
  // 前 0；期间只有 0d 那条别家 started 文本按旧逻辑纠了 1 次，两条异步启动各 0 次。
  ok(nBefore === 0 && nAfter === 1, '情形0e 异步启动不增加 receiptNudged（前 ' + nBefore + ' 后 ' + nAfter + '，唯一一次来自 0d 旧路径）', stAfter);
  ok(cAfter === cBefore && fAfter === fBefore, '情形0e 异步启动不增加 结构化对账/失败 计数（前 ' + cBefore + '/' + fBefore + ' 后 ' + cAfter + '/' + fAfter + '）', stAfter);
  ok(stAfter.includes('已纠 1 次，记住 callId 1 条'), '情形0e 仅 0d 写入 nudgedCallIds，异步启动 callId 未入表（记住 1 条）', stAfter);
  show('情形0 状态(前)', stBefore);
  show('情形0 状态(后)', stAfter);
}

// ---- 情形 1：合同块内嵌在 exec.arguments.prompt，回执全过 -> 放行 ----
{
  const exec = {
    callId: 'rg-case1',
    name: 'subagent',
    arguments: { prompt: '目标：给回执闸接结构化对账并跑通全部桩测试\n' + CONTRACT_BLOCK }
  };
  const res = onPostExecute(exec, resultOf(receiptText(makeReceipt())), () => ({ kind: 'accept' }));
  ok(isCleanPass(res), '情形1 内嵌合同 + 全过回执 -> 放行无 additionalContexts', JSON.stringify(res));
  const st = await statusDef.execute();
  const m = /已对账\s*(\d+)\s*次/.exec(st.text);
  ok(m !== null && Number(m[1]) >= 1, '情形1 状态工具显示已对账至少 1 次', st.text);
  ok(st.text.includes('结构化回执闸：开'), '情形1 状态工具显示结构化回执闸开', st.text);
  show('情形1', { res: res, contractLine: (st.text.split('\n').find((l) => l.includes('结构化回执闸')) || '') });
}

// ---- 情形 2：合同块不在 prompt，而是 prompt 引用真实临时任务书 .md ----
{
  const book = path.join(tmpRoot, '任务书-T-RG-2.md');
  fs.writeFileSync(book, '# 任务书 T-RG-2\n\n## 合同\n' + CONTRACT_BLOCK + '\n', 'utf8');
  const exec = {
    callId: 'rg-case2',
    name: 'subagent',
    arguments: { prompt: '目标：按任务书执行并交结构化回执，验收全部通过\n读 ' + book + ' 再开工。' }
  };
  const res = onPostExecute(exec, resultOf(receiptText(makeReceipt())), () => ({ kind: 'accept' }));
  ok(isCleanPass(res), '情形2 prompt 引用带合同块的任务书 .md -> 放行', JSON.stringify(res));
  show('情形2', res);

  // 合同块坏掉也要点名：新开一个引用坏合同任务书的 callId
  const badBook = path.join(tmpRoot, '任务书-坏合同.md');
  fs.writeFileSync(badBook, '# 坏合同\n' + CONTRACT_BEGIN + '\n{ 不是 JSON\n' + CONTRACT_END + '\n', 'utf8');
  const execBad = {
    callId: 'rg-case2-badcontract',
    name: 'subagent',
    arguments: { prompt: '目标：按任务书执行并交结构化回执，验收全部通过\n读 ' + badBook + ' 再开工。' }
  };
  const resBad = onPostExecute(execBad, resultOf(receiptText(makeReceipt())), () => ({ kind: 'accept' }));
  const tBad = ctxText(resBad);
  ok(isWellFormedNudge(resBad) && typeof tBad === 'string' && tBad.includes('合同块解析失败'), '情形2b 合同块 JSON 坏 -> 纠错含「合同块解析失败」', JSON.stringify(resBad));
}

// ---- 情形 3：缺一条 evidence -> FAIL，点名缺证据 ----
{
  const receipt = makeReceipt();
  receipt.evidence = receipt.evidence.filter((e) => e.acceptance_id !== 'AC2');
  const exec = {
    callId: 'rg-case3',
    name: 'subagent',
    arguments: { prompt: '目标：给回执闸接结构化对账并跑通全部桩测试\n' + CONTRACT_BLOCK }
  };
  const res = onPostExecute(exec, resultOf(receiptText(receipt)), () => ({ kind: 'accept' }));
  const t = ctxText(res);
  ok(isWellFormedNudge(res), '情形3 形状 {kind:accept, additionalContexts[0]{id,role,user,source.kind:runtime-context}}', JSON.stringify(res));
  ok(typeof t === 'string' && t.includes('回执对账 FAIL'), '情形3 文本含「回执对账 FAIL」', String(t));
  ok(typeof t === 'string' && t.includes('缺证据'), '情形3 文本含「缺证据」', String(t));
  ok(typeof t === 'string' && t.includes('AC2'), '情形3 文本点名缺证据的 AC2', String(t));
  ok(typeof t === 'string' && t.includes('修完把回执按 markers 重交'), '情形3 FAIL 末尾带重交提示', String(t));
  ok(res.additionalContexts[0].role === 'user' && res.additionalContexts[0].source.kind === 'runtime-context', '情形3 role=user 且 source.kind=runtime-context');
  ok(res.additionalContexts[0].id === 'gate-receipt-rg-case3', '情形3 id=gate-receipt-<callId>', res.additionalContexts[0].id);
  show('情形3', t);
}

// ---- 情形 4：evidence exit 不符（合同 exit=0，回执 exit=1）-> FAIL 证据不符 ----
{
  const receipt = makeReceipt();
  receipt.evidence[0].exit = 1;
  const exec = {
    callId: 'rg-case4',
    name: 'subagent',
    arguments: { prompt: '目标：给回执闸接结构化对账并跑通全部桩测试\n' + CONTRACT_BLOCK }
  };
  const res = onPostExecute(exec, resultOf(receiptText(receipt)), () => ({ kind: 'accept' }));
  const t = ctxText(res);
  ok(isWellFormedNudge(res), '情形4 返回带 additionalContexts', JSON.stringify(res));
  ok(typeof t === 'string' && t.includes('回执对账 FAIL'), '情形4 文本含「回执对账 FAIL」', String(t));
  ok(typeof t === 'string' && t.includes('证据不符'), '情形4 文本含「证据不符」', String(t));
  ok(typeof t === 'string' && t.includes('exit=1，期望 0'), '情形4 文本点名 exit=1 期望 0', String(t));
  show('情形4', t);
}

// ---- 情形 5：验收全过但 deviations 命中 assumptions -> NEED_REVIEW ----
{
  const receipt = makeReceipt({
    deviations: [{ assumption_id: 'A1', finding: '实测宿主会调两次 post-execute' }]
  });
  const exec = {
    callId: 'rg-case5',
    name: 'subagent',
    arguments: { prompt: '目标：给回执闸接结构化对账并跑通全部桩测试\n' + CONTRACT_BLOCK }
  };
  const res = onPostExecute(exec, resultOf(receiptText(receipt)), () => ({ kind: 'accept' }));
  const t = ctxText(res);
  ok(isWellFormedNudge(res), '情形5 返回带 additionalContexts', JSON.stringify(res));
  ok(typeof t === 'string' && t.includes('回执对账 NEED_REVIEW'), '情形5 文本含「回执对账 NEED_REVIEW」', String(t));
  ok(typeof t === 'string' && t.includes('先重评'), '情形5 文本含「先重评」', String(t));
  ok(typeof t === 'string' && t.includes('主脑确认后才能放行'), '情形5 末尾带主脑确认提示', String(t));
  show('情形5', t);
}

// ---- 情形 6：解析失败 / 找不到合同块 ----
{
  // 6a：只有 begin 标记
  const onlyBegin = {
    callId: 'rg-case6a',
    name: 'subagent',
    arguments: { prompt: '目标：给回执闸接结构化对账并跑通全部桩测试\n' + CONTRACT_BLOCK }
  };
  const resA = onPostExecute(onlyBegin, resultOf('回执：' + RECEIPT_BEGIN + '\n' + JSON.stringify(makeReceipt())), () => ({ kind: 'accept' }));
  const tA = ctxText(resA);
  ok(isWellFormedNudge(resA) && typeof tA === 'string' && tA.startsWith('结构化回执解析失败：'), '情形6a 只有 begin 标记 -> 纠错以「结构化回执解析失败：」开头', String(tA));
  ok(typeof tA === 'string' && tA.includes('第 8 节') && tA.includes('markers'), '情形6a 提示按任务书模板第 8 节 markers 格式重交', String(tA));
  show('情形6a 只有 begin', tA);

  // 6b：JSON 写坏
  const broken = {
    callId: 'rg-case6b',
    name: 'subagent',
    arguments: { prompt: '目标：给回执闸接结构化对账并跑通全部桩测试\n' + CONTRACT_BLOCK }
  };
  const resB = onPostExecute(broken, resultOf(RECEIPT_BEGIN + '\n{ "task": "T-RG-1", 写坏了 }\n' + RECEIPT_END), () => ({ kind: 'accept' }));
  const tB = ctxText(resB);
  ok(isWellFormedNudge(resB) && typeof tB === 'string' && tB.includes('结构化回执解析失败'), '情形6b JSON 写坏 -> 纠错含「结构化回执解析失败」', String(tB));
  show('情形6b JSON 坏', tB);

  // 6c：有 markers 但派活正文里没有合同块
  const noContract = {
    callId: 'rg-case6c',
    name: 'subagent',
    arguments: { prompt: '目标：给回执闸接结构化对账并跑通全部桩测试\n正文里没有任何合同块。' }
  };
  const resC = onPostExecute(noContract, resultOf(receiptText(makeReceipt())), () => ({ kind: 'accept' }));
  const tC = ctxText(resC);
  ok(isWellFormedNudge(resC) && typeof tC === 'string' && tC.includes('找不到合同块'), '情形6c 有 markers 无合同块 -> 纠错含「找不到合同块」', String(tC));
  show('情形6c 无合同块', tC);

  // 6d：没有 callId + 结构化解析失败 -> 无法纠错就放行（与原逻辑一致）
  const noCallId = {
    name: 'subagent',
    arguments: { prompt: '目标：给回执闸接结构化对账并跑通全部桩测试\n正文里没有任何合同块。' }
  };
  const resD = onPostExecute(noCallId, resultOf(receiptText(makeReceipt())), () => ({ kind: 'accept' }));
  ok(isCleanPass(resD), '情形6d 无 callId 的结构化纠错 -> 放行不抛', JSON.stringify(resD));
}

// ---- 情形 7：同一 callId 只纠一次；旧回执行为不变 ----
{
  const receipt = makeReceipt();
  receipt.evidence = receipt.evidence.filter((e) => e.acceptance_id !== 'AC2');
  const exec = {
    callId: 'rg-case7',
    name: 'subagent',
    arguments: { prompt: '目标：给回执闸接结构化对账并跑通全部桩测试\n' + CONTRACT_BLOCK }
  };
  const r1 = onPostExecute(exec, resultOf(receiptText(receipt)), () => ({ kind: 'accept' }));
  ok(isWellFormedNudge(r1), '情形7a 首次 FAIL -> 追加纠错', JSON.stringify(r1));
  const r2 = onPostExecute(exec, resultOf(receiptText(receipt)), () => ({ kind: 'accept' }));
  ok(r2 && r2.kind === 'accept' && !r2.additionalContexts, '情形7b 同一 callId 第二次 -> 不再追加纠错', JSON.stringify(r2));

  // 7c：不含 markers 且无证据 -> 旧 NUDGE_TEXT
  const oldExec = { callId: 'rg-case7-old', name: 'subagent', arguments: {} };
  const oldRes = onPostExecute(oldExec, resultOf('干完了，一切顺利。'), () => ({ kind: 'accept' }));
  const oldT = ctxText(oldRes);
  ok(isWellFormedNudge(oldRes) && typeof oldT === 'string' && oldT.includes('没有任何运行证据'), '情形7c 无 markers 无证据 -> 旧 NUDGE_TEXT 含「没有任何运行证据」', String(oldT));
  const oldAgain = onPostExecute(oldExec, resultOf('干完了，一切顺利。'), () => ({ kind: 'accept' }));
  ok(oldAgain && oldAgain.kind === 'accept' && !oldAgain.additionalContexts, '情形7c 旧路径同 callId 第二次也不纠', JSON.stringify(oldAgain));

  // 7d：不含 markers 但有命令 / exit 证据 -> 放行
  const ev1 = onPostExecute({ callId: 'rg-case7-ev1', name: 'subagent', arguments: {} },
    resultOf('跑了 `node test.mjs`，exit code 0'), () => ({ kind: 'accept' }));
  ok(isCleanPass(ev1), '情形7d 无 markers 有命令+exit 证据（反引号命令）-> 放行', JSON.stringify(ev1));
  const ev2 = onPostExecute({ callId: 'rg-case7-ev2', name: 'subagent', arguments: {} },
    resultOf('node --check index.js 完事，exit 0'), () => ({ kind: 'accept' }));
  ok(isCleanPass(ev2), '情形7d 无 markers 有 exit 证据 -> 放行', JSON.stringify(ev2));

  // 状态工具：已对账次数 > 0、失败/需重评次数 > 0，且原四行仍在
  const st = await statusDef.execute();
  const checked = Number((/已对账\s*(\d+)\s*次/.exec(st.text) || [])[1]);
  const failed = Number((/失败\/需重评\s*(\d+)\s*次/.exec(st.text) || [])[1]);
  ok(checked === 7, '状态工具 已对账 7 次（1,2,2b,3,4,5,7）', st.text);
  ok(failed === 5, '状态工具 失败/需重评 5 次（2b 合同块坏 + 3,4,5,7）', st.text);
  ok(st.text.includes('gateFanout') && st.text.includes('gateReceipt') && st.text.includes('已拦') && st.text.includes('已纠'), '状态工具 原四行关键字仍在', st.text);
  show('状态工具', st.text);
}

// ---- 收尾 ----
try {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
} catch (e) {
  console.log('临时目录清理失败：' + e.message);
}

if (fails.length > 0) {
  console.log('失败项：');
  for (const f of fails) console.log('  ✗ ' + f);
  console.log('❌ test-receipt-gate: ' + total + ' assertions, ' + passed + ' passed, ' + fails.length + ' failed');
  process.exit(1);
}
console.log('✅ test-receipt-gate: ' + total + ' assertions, ' + passed + ' passed, 0 failed');
