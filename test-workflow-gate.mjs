// test-workflow-gate.mjs —— 流程三道检查的回归断言（挖深收口 / 一页纸规格 / 批次 PASS）。
// 用法：node test-workflow-gate.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-gate-test-'));
process.env.DSH_WORK_GATE_ROOT = tmpRoot;
import { apply } from './index.js';
let guardFn = null;
const ctx = { logger: { info(){}, warn(){}, error(){} }, get(){ return null; }, on(){}, tools: { guard(fn){ guardFn = fn; }, register(){} } };
apply(ctx, { gateFanout: true, gateWorkflow: true });
if (!guardFn) { console.log('FAIL guard not registered'); process.exit(1); }
const call = (prompt) => guardFn({ name: 'subagent', arguments: { prompt } });
let pass = 0, fail = 0;
const ok = (cond, name, detail) => { if (cond) { pass++; console.log('  PASS ' + name); } else { fail++; console.log('  FAIL ' + name + ' :: ' + detail); } };
const SPEC = '\n挖深收口：需求已确认，只加流程闸不重构，验收跑全套桩测试\n问题：派活正文缺流程要素时无人拦\n方案：命令式补齐，不改现有闸口行为\n测试 seam：vendor/plugins/dsh-work-gate/index.js:157\n验收：桩测试全绿';
const GOAL = '目标：把流程三道检查接进派活闸并跑通回归断言，不改插件现有闸口行为';

console.log('[wf1 缺挖深收口]');
const r1 = call(GOAL + '\n问题：a\n方案：b\n测试 seam：x.js:1\n验收：c');
ok(typeof r1 === 'string' && r1.includes('挖深收口'), '缺收口被拦', String(r1));

console.log('[wf2 齐全放行]');
const r2 = call(GOAL + SPEC);
ok(r2 === undefined, '四要素齐全放行', String(r2));

console.log('[wf3 缺一页纸规格]');
const r3 = call(GOAL + '\n挖深收口：需求已确认，只加流程闸不重构，验收跑全套桩测试\n验收：c');
ok(typeof r3 === 'string' && r3.includes('一页纸规格'), '缺规格被拦', String(r3));
ok(typeof r3 === 'string' && r3.includes('测试 seam'), 'deny 里点名缺的段', String(r3));

console.log('[wf4 seam 无文件行号]');
const r4 = call(GOAL + '\n挖深收口：需求已确认，只加流程闸不重构，验收跑全套桩测试\n问题：a\n方案：b\n测试 seam：随便测一下\n验收：c');
ok(typeof r4 === 'string' && r4.includes('文件:行号'), 'seam 无坐标被拦', String(r4));

console.log('[wf5 批次缺前序 PASS]');
const st = path.join(tmpRoot, '.scratch', 'workflow', '_default', 'state.json');
const hadState = fs.existsSync(st);
const backup = hadState ? fs.readFileSync(st, 'utf8') : null;
fs.mkdirSync(path.dirname(st), { recursive: true });
fs.writeFileSync(st, JSON.stringify({ batches: { L1: { pass: false } } }));
const r5 = call(GOAL + SPEC + '\n批次：L2');
ok(typeof r5 === 'string' && r5.includes('L1') && r5.includes('PASS'), '前批无 PASS 被拦且点名 L1', String(r5));

console.log('[wf6 前批 PASS 放行]');
fs.writeFileSync(st, JSON.stringify({ batches: { L1: { pass: true, at: 'now' } } }));
const r6 = call(GOAL + SPEC + '\n批次：L2');
ok(r6 === undefined, '前批 PASS 放行', String(r6));

console.log('[wf7 无批次标记跳过批次检查]');
fs.writeFileSync(st, JSON.stringify({ batches: {} }));
const r7 = call(GOAL + SPEC);
ok(r7 === undefined, '无批次标记不查状态文件', String(r7));

if (hadState) fs.writeFileSync(st, backup); else { try { fs.unlinkSync(st); } catch {} }
console.log((fail === 0 ? '✅' : '❌') + ' workflow-gate: ' + (pass + fail) + ' assertions, ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail === 0 ? 0 : 1);