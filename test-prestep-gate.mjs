// test-prestep-gate.mjs — agent/pre-step 只读回执对账的桩测试（2026-12-17）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prestep-gate-test-'));
process.env.DSH_WORK_GATE_LEDGER = path.join(tmp, 'ledger.jsonl');
process.env.DSH_WORK_GATE_RECEIPT_LOG = path.join(tmp, 'receipt-log.jsonl');
delete process.env.DSH_WORK_GATE; // 三闸全开

const mod = await import('./index.js');

let total = 0, passed = 0; const fails = [];
const ok = (c, l) => { total++; if (c) passed++; else fails.push(l); };

function makeCtx() {
  const guards = []; const handlers = {}; const registered = [];
  const fakeCtx = {
    tools: { guard(f) { guards.push(f); }, register(d) { registered.push(d); }, get() { return undefined; } },
    on(e, f) { (handlers[e] = handlers[e] || []).push(f); },
    effect() {}, systemPrompt: { section() {} }
  };
  return { fakeCtx, guards, handlers, registered };
}

const a = makeCtx();
mod.apply(a.fakeCtx, {});
const guardFn = a.guards[0];
const pre = a.handlers['agent/pre-step'] && a.handlers['agent/pre-step'][0];
ok(typeof pre === 'function', 'apply 挂了 agent/pre-step 处理器');

const contract = '<!-- dsh-contract:begin -->\n{"task":"T-PS-1","tier":"M","goal":"smoke","role":"exec","assumptions":[],"acceptance":[{"id":"AC1","criterion":"ok","check_cmd":"echo smoke","expect":"exit=0; contains=SMOKE_OK"}],"rollback":"none"}\n<!-- dsh-contract:end -->';
const receipt = (exit, summary) => 'closing\n<!-- dsh-receipt:begin -->\n{"task":"T-PS-1","status":"done","changes":[],"evidence":[{"acceptance_id":"AC1","cmd":"echo smoke","exit":' + exit + ',"summary":"' + summary + '"}],"deviations":[]}\n<!-- dsh-receipt:end -->';
const payload = (text) => ({ step: 3, messages: [{ role: 'user', content: [{ type: 'text', text }] }] });
const logLines = () => fs.readFileSync(path.join(tmp, 'receipt-log.jsonl'), 'utf8').trim().split('\n');

// 1. 派活前先来一条回执 → NO_CONTRACT（模块态刚初始化，recentContracts 为空）
let calls = 0;
const r1 = pre(payload('unrelated ' + Math.random() + '\n' + receipt(0, 'SMOKE_OTHER')), () => { calls++; return 'NEXT'; });
ok(r1 === 'NEXT' && calls === 1, '无合同时照样 forward（next 被调一次）');
ok(logLines().some((l) => l.includes('NO_CONTRACT')), 'NO_CONTRACT 记账');

// 2. guard 派活记住合同
const exec = { callId: 'call-ps-1', name: 'subagent', arguments: { prompt: '目标：验证 pre-step 异步回执对账钩子真实生效并记录计数留痕\n挖深收口：需求已确认只做只读扫描对账不改消息流，验收跑桩测试\n问题：异步最终回执没有机器对账\n方案：pre-step 只读扫描并记账\n测试 seam：vendor/plugins/dsh-work-gate/index.js:1\n验收：桩测试全绿\n' + contract } };
ok(guardFn(exec) === undefined, '带合同的派活放行且合同被记住');

// 3. PASS 回执
const r3 = pre(payload('done\n' + receipt(0, 'SMOKE_OK')), () => 'NEXT');
ok(r3 === 'NEXT', 'PASS 照样 forward');
ok(logLines()[logLines().length - 1].includes('"PASS"'), 'PASS 记账');

// 4. 同一条回执再来 → 去重不重记
const before = logLines().length;
pre(payload('done again\n' + receipt(0, 'SMOKE_OK')), () => 'NEXT');
const after = logLines().length;
ok(after === before, '同回执去重不重记账');

// 5. FAIL 回执（exit 不符）
const r5 = pre(payload('done\n' + receipt(1, 'SMOKE_OK')), () => 'NEXT');
ok(r5 === 'NEXT', 'FAIL 也 forward（不拦 step）');
ok(logLines()[logLines().length - 1].includes('"FAIL"'), 'FAIL 记账');

// 6. 坏 JSON
const r6 = pre(payload('bad\n<!-- dsh-receipt:begin -->\n{broken json\n<!-- dsh-receipt:end -->'), () => 'NEXT');
ok(r6 === 'NEXT', '坏 JSON 照样 forward');
ok(logLines()[logLines().length - 1].includes('PARSE_ERROR'), 'PARSE_ERROR 记账');

function dispatchVariant(id, from, to) {
  guardFn({...exec, callId:id, arguments:{...exec.arguments,prompt:exec.arguments.prompt.replace(from,to)}});
}
dispatchVariant('second','T-PS-1','T-PS-2');
pre(payload(receipt(0,'SMOKE_OK delayed')),()=> 'NEXT');
ok(JSON.parse(logLines().at(-1)).verdict==='PASS','迟到回执按任务号找合同');
pre(payload(receipt(0,'SMOKE_OK unknown').replace('T-PS-1','T-MISSING')),()=> 'NEXT');
ok(JSON.parse(logLines().at(-1)).verdict==='NO_CONTRACT','未命中不借用其他合同');
dispatchVariant('revision','"goal":"smoke"','"goal":"other"');
pre(payload(receipt(0,'SMOKE_OK ambiguous')),()=> 'NEXT');
ok(JSON.parse(logLines().at(-1)).verdict==='AMBIGUOUS_CONTRACT','同号多版本转人工');

// 7. 状态工具露出
const st = a.registered[0];
const v = await st.execute();
ok(v && v.ok === true && v.text.includes('异步回执对账'), 'status 文本含异步回执对账行');

// 8. 无 next 时的 forward 形状
const r8 = pre({ step: 4, messages: [] }, undefined);
ok(r8 && r8.kind === 'enter' && Array.isArray(r8.messages) && r8.messages.length === 0, '无 next 时返回 enter+原 messages');

fs.rmSync(tmp, { recursive: true, force: true });
if (fails.length) {
  console.log('失败项：');
  for (const f of fails) console.log('  ✗ ' + f);
  console.log('❌ test-prestep-gate: ' + total + ' assertions, ' + passed + ' passed, ' + fails.length + ' failed');
  process.exit(1);
}
console.log('✅ test-prestep-gate: ' + total + ' assertions, ' + passed + ' passed, 0 failed');
