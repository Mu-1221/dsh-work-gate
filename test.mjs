// dsh-work-gate 桩测试：造一个假 ctx，apply() 后直接喂合成的 exec / result。
// 不启动真宿主，不 import 任何 @deepseek-ai 包。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'work-gate-test-'));
process.env.DSH_WORK_GATE_LEDGER = path.join(tmpRoot, 'ledger.jsonl');
process.env.DSH_WORK_GATE_ROOT = tmpRoot;
const PROMPT_FILE = path.join(tmpRoot, 'notes', '工作原则.md');
const PROMPT_FILE_WIN = PROMPT_FILE.replace(/\//g, '\\');
process.env.DSH_WORK_GATE_PROMPT_FILES = PROMPT_FILE;
delete process.env.DSH_WORK_GATE; // 保证三闸开着

const BT = String.fromCharCode(96);
const mod = await import('./index.js');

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
ok(a.guards.length === 1, 'apply 注册了一个 guard');
ok(typeof a.handlers['tools/post-execute'] === 'object' && a.handlers['tools/post-execute'].length === 1, 'apply 挂了 tools/post-execute');
ok(a.registered.length === 1 && a.registered[0].name === 'work_gate_status', 'apply 注册了 work_gate_status');

const guardFn = a.guards[0];
const onPostExecute = a.handlers['tools/post-execute'][0];

function show(label, value) {
  const shown = typeof value === 'string' ? value : JSON.stringify(value);
  console.log('[' + label + '] -> ' + (shown === undefined ? 'undefined（放行）' : shown).slice(0, 400));
}

// ---- 用例 1：无目标行 -> deny ----
const exec1 = {
  callId: 'call-1',
  name: 'subagent',
  arguments: { prompt: '帮我查一下这个插件的加载顺序，然后告诉我结论。' }
};
const r1 = guardFn(exec1);
ok(typeof r1 === 'string', '用例1 返回字符串（拒绝原因）', String(r1));
ok(typeof r1 === 'string' && r1.includes('目标：<至少 20 字>'), '用例1 reason 含「目标：<至少 20 字>」', String(r1));
show('case1 无目标行', r1);

// ---- 用例 2：有目标行 -> 放行 ----
const exec2 = {
  callId: 'call-2',
  name: 'subagent',
  arguments: { prompt: '目标：把 dsh-work-gate 三道闸接进宿主并跑通桩测试\n先看一遍现有代码。\n挖深收口：需求已确认，只加闸不重构，验收跑 31 条桩测试\n问题：派活正文缺流程要素时无人拦\n方案：命令式补齐，不改插件行为\n测试 seam：vendor/plugins/dsh-work-gate/index.js:157\n验收：桩测试全绿' }
};
const r2 = guardFn(exec2);
ok(r2 === undefined, '用例2 有目标行放行（undefined）', JSON.stringify(r2));
show('case2 有目标行', r2);

// ---- 用例 3：任务书 lint 失败 -> deny 且 reason 含行号 ----
const badBook = path.join(tmpRoot, '任务书-bad.md');
fs.writeFileSync(
  badBook,
  [
    '# 任务书：故意写坏的一份',
    '',
    '## 0. 需求已确认',
    '',
    '- 人已确认：待答',
    ''
  ].join('\n'),
  'utf8'
);
const exec3 = {
  callId: 'call-3',
  name: 'subagent',
  arguments: {
    prompt: '目标：拿这份任务书跑一遍看看闸会不会拦住，验证 lint 结果是否原样带出来\n读 ' + badBook + ' 再回报。\n挖深收口：需求已确认，只加闸不重构，验收跑 31 条桩测试\n问题：派活正文缺流程要素时无人拦\n方案：命令式补齐，不改插件行为\n测试 seam：vendor/plugins/dsh-work-gate/index.js:157\n验收：桩测试全绿'
  }
};
const r3 = guardFn(exec3);
const hasLineNo = typeof r3 === 'string' && /CONFIRM_PENDING\s+\d+/.test(r3);
ok(typeof r3 === 'string', '用例3 返回拒绝原因', String(r3));
ok(hasLineNo, '用例3 reason 原样带 lint stdout 且含行号（CONFIRM_PENDING <行号>）', String(r3));
show('case3 lint 失败', typeof r3 === 'string' ? r3.split('\n')[0] : r3);

// ---- 用例 4：提示词未登记 -> deny ----
const exec4 = {
  callId: 'call-4',
  name: 'write',
  arguments: { file_path: PROMPT_FILE }
};
const r4 = guardFn(exec4);
ok(typeof r4 === 'string' && r4.includes('近 30 分钟没有登记'), '用例4 未登记 -> 拒绝且 reason 含「近 30 分钟没有登记」', String(r4));
show('case4 提示词未登记', r4);

// ---- 用例 5：提示词已登记（带路径归一化：反斜杠 + 大写盘符）-> 放行 ----
const ledger = process.env.DSH_WORK_GATE_LEDGER;
fs.writeFileSync(
  ledger,
  JSON.stringify({ file: PROMPT_FILE, at: new Date().toISOString(), checker: '无法判:桩测试', by: 'test' }) + '\n',
  'utf8'
);
const exec5 = {
  callId: 'call-5',
  name: 'write',
  arguments: { file_path: PROMPT_FILE_WIN }
};
const r5 = guardFn(exec5);
ok(r5 === undefined, '用例5 已登记放行（且路径归一化生效）', JSON.stringify(r5));
show('case5 提示词已登记', r5);

// 闸 2 不误伤：不在白名单 / 工具名不对，都放行
ok(guardFn({ callId: 'x', name: 'write', arguments: { file_path: path.join(tmpRoot, 'notes', '别的.md') } }) === undefined, '闸2 不拦白名单外文件');
ok(guardFn({ callId: 'x', name: 'read', arguments: { file_path: PROMPT_FILE } }) === undefined, '闸2 不拦非 edit/write 工具');
ok(guardFn({ callId: 'x', name: 'subagent', arguments: {} }) === undefined, '闸1 取不到 prompt 正文 -> 放行');

// ---- 用例 6：回执无证据 -> 纠一次；第二次不纠 ----
const exec6 = { callId: 'call-6', name: 'subagent', arguments: {} };
const result6 = { value: { ok: true, text: '干完了，一切顺利。' }, content: [{ type: 'text', text: '干完了。' }] };
const h1 = onPostExecute(exec6, result6);
const isNudge =
  h1 && h1.kind === 'accept' &&
  Array.isArray(h1.additionalContexts) && h1.additionalContexts.length === 1 &&
  h1.additionalContexts[0].role === 'user' &&
  Array.isArray(h1.additionalContexts[0].content) &&
  h1.additionalContexts[0].content[0].type === 'text' &&
  h1.additionalContexts[0].content[0].text.includes('未验证');
ok(isNudge, '用例6a 无证据 -> accept + 一条 additionalContexts（user/text）', JSON.stringify(h1));
const h2 = onPostExecute(exec6, result6);
ok(h2 && h2.kind === 'accept' && !h2.additionalContexts, '用例6b 同 callId 第二次 -> accept 且不再纠', JSON.stringify(h2));
show('case6a 首次无证据', { kind: h1 && h1.kind, nudge: h1 && h1.additionalContexts && h1.additionalContexts[0].content[0].text.slice(0, 40) });
show('case6b 同 callId 第二次', h2);

// 有证据不纠：命令 / exit 码 / 文件:行号 / 媒体路径 四种各测一次
const evidenceCases = [
  { label: '反引号命令', text: '跑了 ' + BT + 'node --check index.js' + BT },
  { label: 'exit 码', text: 'node --check index.js 完事，exit code 0' },
  { label: '文件:行号', text: '问题在 index.js:42 那一行' },
  { label: '截图路径', text: '截了 work/shot-1.png' },
  { label: '未验证', text: '未验证: 宿主没装，跑不了' }
];
for (const c of evidenceCases) {
  const res = onPostExecute(
    { callId: 'call-ev-' + c.label, name: 'subagent', arguments: {} },
    { value: { text: c.text }, content: [] }
  );
  ok(res && res.kind === 'accept' && !res.additionalContexts, '用例6c 有证据不纠（' + c.label + '）', JSON.stringify(res));
}

// 非派活工具不走回执闸
const hOther = onPostExecute({ callId: 'call-7', name: 'read', arguments: {} }, { value: { text: '什么都没干' }, content: [] });
ok(hOther && hOther.kind === 'accept' && !hOther.additionalContexts, '用例6d 非派活工具不纠');

// ---- 状态工具 ----
const statusDef = a.registered[0];
ok(statusDef.output && statusDef.output.schema && Array.isArray(statusDef.output.schema.required), '状态工具 output.schema.required 是数组');
ok(statusDef.output.schema.required.includes('ok') && statusDef.output.schema.required.includes('text'), '状态工具 required 含 ok/text');
ok(typeof statusDef.output.render === 'function', '状态工具带 render');
const rendered = statusDef.output.render({}, { ok: true, text: 'x' });
ok(Array.isArray(rendered) && rendered[0].type === 'text' && rendered[0].text === 'x', 'render 返回 [{type:text,text}]');
const statusValue = await statusDef.execute();
ok(statusValue.ok === true && statusValue.text.includes('gateFanout'), '状态工具 execute 返回 ok:true 且含 gateFanout', JSON.stringify(statusValue));
ok(statusValue.text.includes('已拦'), '状态文本含计数');

// ---- 三个预设：关掉闸就放行 ----
const b = makeCtx();
mod.apply(b.fakeCtx, { gateFanout: false, gatePromptFiles: false, gateReceipt: false, gateWorkflow: false });
ok(b.guards[0](exec1) === undefined, 'config gateFanout:false -> 派活闸放行');
ok(b.guards[0](exec4) === undefined, 'config gatePromptFiles:false -> 提示词闸放行');
const hOff = b.handlers['tools/post-execute'][0](exec6, result6);
ok(hOff && hOff.kind === 'accept' && !hOff.additionalContexts, 'config gateReceipt:false -> 回执闸放行');

// ---- 环境逃生门 ----
process.env.DSH_WORK_GATE = 'off';
const c = makeCtx();
mod.apply(c.fakeCtx, {});
ok(c.guards[0](exec1) === undefined, 'DSH_WORK_GATE=off -> 三闸全关（派活放行）');
delete process.env.DSH_WORK_GATE;

// ---- 收尾 ----
try {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
} catch (e) {
  console.log('临时目录清理失败：' + e.message);
}

if (fails.length > 0) {
  console.log('失败项：');
  for (const f of fails) console.log('  ✗ ' + f);
  console.log('❌ test: ' + total + ' assertions, ' + passed + ' passed, ' + fails.length + ' failed');
  process.exit(1);
}
console.log('✅ test: ' + total + ' assertions, ' + passed + ' passed, 0 failed');
