// test-inject-source.mjs —— 回归断言：回执闸注入的消息必须带 id 与 source。
// 2026-12-13 事故：additionalContexts 缺 id/source → 宿主原样 splice 落盘 → 下次加载会话抛
// 「V4 source.kind 缺失」→ 界面白屏。这条断言防它复发。
// 用法：node "test-inject-source.mjs"
import { apply } from './index.js';
let post = null;
const ctx = { logger: { info(){}, warn(){}, error(){} }, tools: { guard(){}, register(){} }, get(){ return null; },
  on(name, fn){ if(name === 'tools/post-execute') post = fn; } };
apply(ctx, { gateReceipt: true });
const fail = (msg) => { console.log('FAIL: ' + msg); process.exit(1); };
if(!post) fail('post-execute handler not registered');
const out = post({ name: 'subagent', callId: 'call-regress-1' }, { value: '做好了' }, () => ({ kind: 'accept' }));
const ctxs = (out && out.additionalContexts) || [];
if(ctxs.length !== 1) fail('expected exactly 1 additionalContext, got ' + ctxs.length);
const c = ctxs[0];
if(typeof c.id !== 'string' || !c.id) fail('injected context has no id');
if(!c.source || typeof c.source.kind !== 'string' || !c.source.kind) fail('injected context has no source.kind');
if(c.role !== 'user') fail('injected context role must be user, got ' + c.role);
if(!Array.isArray(c.content) || !c.content[0] || typeof c.content[0].text !== 'string') fail('injected context has no text content');
console.log('PASS 1 assertion: id=' + c.id + ' source.kind=' + c.source.kind);