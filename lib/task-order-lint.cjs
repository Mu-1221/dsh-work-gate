#!/usr/bin/env node
/**
 * task-order-lint —— 任务书「事实与判据必须带可执行证据」静态检查
 *
 * 用法：
 *   node "./tools/task-order-lint.js" <任务书.md>
 *   node "./tools/task-order-lint.js" fact <关键词>
 *   node "./tools/task-order-lint.js" prompt <派活正文.md>
 *
 * 规则（错误台账 E-01 / E-03 / E-04 / E-06 合并口径）：
 *   MISSING_CMD     出现「应为 N」「N 个」「N 项」「N 条」的句子，同行或紧邻下一行
 *                   必须含反引号命令或「验证：」+命令，否则报。
 *   MISSING_PROOF   「已确认事实」段里每行必须含「文件:行号」或反引号命令。
 *   MISSING_RUNTIME 验收段里至少一条含「运行证据」，或同时含命令与「期望」。
 *   BAK_DUP / BAK_NO_ID  全文 .bak- 名重复报 DUP；不含票号或子智能体名报 NO_ID。
 *   MISSING_SCALE   有含「需求已确认」的标题时，该段必须有「放大口径：yes/no」结论行；
 *                   值为 yes 时第 1 节要有「目标值」、第 2 节要有 gap。
 *   MISSING_JUDGMENT 有含「需求已确认」的标题时，该段必须有一行带「判断：」标签
 *                   且同时含「会动」「收得回」「证据」。
 *   MISSING_STOP    有含「需求已确认」的标题时，该段必须有「停法：<非空内容>」行。
 *   MISSING_PENDING 有含「需求已确认」的标题时，该段必须有「待确认：<非空内容>」行
 *                   （写「无」也算过）。
 *   HOW_BEFORE_WHY  有含「根因」的标题时，它必须晚于含「机制」或 how 的标题，
 *                   且该段内至少一行含「文件:行号」或反引号命令。
 *   CONFIRM_PENDING 出现「人已确认：待答」即报——人没确认不许派。
 *   MISSING_GOAL_LINE  （prompt 子命令）派活正文缺「目标：<至少 20 字>」行。
 *
 * 只读检查：本脚本不写任何文件，只用 Node 内置模块。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const TICK = String.fromCharCode(96);
const DSH_ASAR = process.env.DSH_ASAR || 'D:/DSH/resources/app.asar';
const DSH_PREFIX = 'dsh';
const PLUGIN_ROOT = path.join(process.cwd(), 'vendor', 'plugins');

const TEXT_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.cts', '.mts', '.jsx',
  '.json', '.md', '.txt', '.yml', '.yaml', '.py', '.ps1', '.psm1',
  '.css', '.html', '.htm', '.toml', '.ini', '.cfg', '.sh', '.bat', '.cmd',
]);

const INLINE_CMD_RE = new RegExp(TICK + '[^' + TICK + '\\n]+' + TICK);
const PATH_LINE_RE = /[A-Za-z0-9_\u4e00-\u9fa5@./\\-]+\.[A-Za-z0-9]{1,8}\s*[:：]\s*\d+/;
const COMMAND_HINT_RE = /\b(?:node|npx|pnpm|npm|python3?|py|pwsh|powershell|cmd|git|curl|wget|schtasks|sc|rg|grep|Get-[A-Za-z]+|Test-[A-Za-z]+|Select-[A-Za-z]+|Measure-[A-Za-z]+|Set-[A-Za-z]+|Start-[A-Za-z]+|Stop-[A-Za-z]+)\b/i;
const COUNT_PATTERNS = [
  { re: /应为\s*\d+/g, label: '应为 N' },
  { re: /\d+\s*个/g, label: 'N 个' },
  { re: /\d+\s*项/g, label: 'N 项' },
  { re: /\d+\s*条/g, label: 'N 条' },
];
const BAK_RE = /[A-Za-z0-9_\u4e00-\u9fa5.-]*\.bak-[A-Za-z0-9_.-]+/g;
const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const FENCE_RE = new RegExp('^\\s*(?:' + TICK + TICK + TICK + '|~~~)');
const JUDGMENT_RE = /^(?:[-*+]\s+)?判断\s*[:：]/;
const STOP_RE = /^(?:[-*+]\s+)?停法\s*[:：]\s*(.*)$/;
const PENDING_RE = /^(?:[-*+]\s+)?待确认\s*[:：]\s*(.*)$/;

function hasInlineCommand(line) {
  return INLINE_CMD_RE.test(line);
}

function hasEvidence(line) {
  if (!line) return false;
  if (hasInlineCommand(line)) return true;
  return /验证\s*[:：]/.test(line) && COMMAND_HINT_RE.test(line);
}

function hasPathLine(line) {
  return PATH_LINE_RE.test(line);
}

function truncate(text, max = 60) {
  const s = String(text).replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max) + '…' : s;
}

function stripHeadingNumber(text) {
  return text.replace(/^[\s\d.、．)）]+/, '');
}

/**
 * 收集一个标题下的正文行（到下一个同级或更高级标题为止）。
 * 返回 [{ lineNo, text }]，lineNo 从 1 开始。
 */
function collectSection(lines, startIndex) {
  const start = HEADING_RE.exec(lines[startIndex]);
  if (!start) return [];
  const level = start[1].length;
  const out = [];
  for (let i = startIndex + 1; i < lines.length; i += 1) {
    const h = HEADING_RE.exec(lines[i]);
    if (h && h[1].length <= level) break;
    out.push({ lineNo: i + 1, text: lines[i] });
  }
  return out;
}

/**
 * 找到编号为 num 的顶层小节标题（如「## 1. 任务」「## 2. 验收标准」）的下标，找不到返回 -1。
 */
function findSectionByNumber(lines, num) {
  const re = new RegExp('^' + num + '(?![0-9])[.、．)）\\s]');
  for (let i = 0; i < lines.length; i += 1) {
    const h = HEADING_RE.exec(lines[i]);
    if (!h) continue;
    if (re.test(h[2].trim())) return i;
  }
  return -1;
}

/**
 * 取某个下标标题下的正文，拼成一段文本；下标无效时返回空串。
 */
function sectionText(lines, index) {
  if (index < 0) return '';
  return collectSection(lines, index).map((o) => o.text).join('\n');
}

/**
 * 两趟选标题：先找标题正文（去掉编号后）以关键词开头的那一行，找不到再退化为「包含关键词」。
 * 文档标题（H1）常写成「任务书：根因与机制一起看」，只该在退化那趟里被选，不能抢真正的小节。
 * skip 用于排除已经选成另一头的那一行；找不到返回 -1。
 */
function pickHeadingIndex(lines, startsWithRe, containsRe, skip) {
  for (let i = 0; i < lines.length; i += 1) {
    if (i === skip) continue;
    const h = HEADING_RE.exec(lines[i]);
    if (h && startsWithRe.test(stripHeadingNumber(h[2]).trim())) return i;
  }
  for (let i = 0; i < lines.length; i += 1) {
    if (i === skip) continue;
    const h = HEADING_RE.exec(lines[i]);
    if (h && containsRe.test(h[2])) return i;
  }
  return -1;
}

/**
 * 判断 text 里 index 处的计数是不是条款引用（「第 1/4/5 条」「第 3 条」），而不是数量。
 * 从命中位置向左走：碰到「第」算引用；只允许数字/空格/分隔符，先碰到别的字符就不算。
 */
function isOrdinalRef(text, index) {
  for (let k = index - 1; k >= 0; k -= 1) {
    const ch = text[k];
    if (ch === '第') return true;
    if (/[0-9\s/、,，\-~至到及和]/.test(ch)) continue;
    return false;
  }
  return false;
}

function isTableSeparator(text) {
  return /^\s*\|?[\s:|-]*-{2,}[\s:|-]*\|?\s*$/.test(text);
}

function isTableHeader(lines, index) {
  const text = lines[index] || '';
  if (!/^\s*\|/.test(text)) return false;
  return isTableSeparator(lines[index + 1] || '');
}

/**
 * 主检查：返回 [{ code, line, message }]。
 */
function lintMarkdown(content) {
  const lines = String(content).replace(/\r\n?/g, '\n').split('\n');
  const violations = [];
  const seen = new Set();
  const add = (code, line, message) => {
    const key = code + '|' + line + '|' + message;
    if (seen.has(key)) return;
    seen.add(key);
    violations.push({ code, line, message });
  };

  // ---- 规则 1：MISSING_CMD ----
  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    const text = lines[i];
    if (FENCE_RE.test(text)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (HEADING_RE.test(text)) continue; // 标题里的数字不是断言
    let hit = null;
    for (const { re } of COUNT_PATTERNS) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(text)) !== null) {
        if (isOrdinalRef(text, m.index)) continue; // 「第 N 条」是条款引用，不是数量
        hit = m[0].trim();
        break;
      }
      if (hit) break;
    }
    if (!hit) continue;
    const next = lines[i + 1] || '';
    if (hasEvidence(text) || hasEvidence(next)) continue;
    add('MISSING_CMD', i + 1, '出现「' + hit + '」，同行与下一行都没有反引号命令或「验证：」+命令');
  }

  // ---- 规则 2：MISSING_PROOF ----
  for (let i = 0; i < lines.length; i += 1) {
    const h = HEADING_RE.exec(lines[i]);
    if (!h || !/已确认(?:的)?事实/.test(h[2])) continue;
    const section = collectSection(lines, i);
    for (const { lineNo, text } of section) {
      const t = text.trim();
      if (!t) continue;
      if (HEADING_RE.test(t)) continue;
      if (isTableSeparator(text)) continue;
      if (isTableHeader(lines, lineNo - 1)) continue;
      if (hasPathLine(text) || hasInlineCommand(text)) continue;
      add('MISSING_PROOF', lineNo, '「已确认事实」行缺少「文件:行号」或反引号命令：' + truncate(t, 40));
    }
  }

  // ---- 规则 3：MISSING_RUNTIME ----
  let acceptanceSections = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const h = HEADING_RE.exec(lines[i]);
    if (!h) continue;
    if (!stripHeadingNumber(h[2]).includes('验收')) continue;
    acceptanceSections += 1;
    const section = collectSection(lines, i);
    const ok = section.some(({ text }) => {
      if (text.includes('运行证据')) return true;
      return hasInlineCommand(text) && /期望/.test(text);
    });
    if (!ok) {
      add('MISSING_RUNTIME', i + 1, '验收段缺少运行证据（需含「运行证据」，或同时含命令与「期望」）');
    }
  }
  if (acceptanceSections === 0) {
    add('MISSING_RUNTIME', 1, '未找到验收段（需有含「验收」的标题，如 ## 验收 / ## 2. 验收标准）');
  }

  // ---- 规则 4：BAK_DUP / BAK_NO_ID ----
  const firstSeen = new Map();
  for (let i = 0; i < lines.length; i += 1) {
    BAK_RE.lastIndex = 0;
    let m;
    while ((m = BAK_RE.exec(lines[i])) !== null) {
      const name = m[0].replace(/[.、，,;；]+$/, '');
      const normalized = name.toLowerCase();
      if (firstSeen.has(normalized)) {
        add('BAK_DUP', i + 1, '备份名重复：' + name + '（首次在第 ' + firstSeen.get(normalized) + ' 行）');
      } else {
        firstSeen.set(normalized, i + 1);
        const suffix = name.split(/\.bak-/i)[1] || '';
        const hasId =
          /(?:^|[-_.])t\d{1,5}(?=$|[-_.])/i.test(suffix) ||
          /(?:^|[-_.])p\d{1,5}(?=$|[-_.])/i.test(suffix) ||
          /agent/i.test(suffix) ||
          /(?:ticket|issue)[-_.]?\d+/i.test(suffix) ||
          /票[-_.]?\d+/i.test(suffix);
        if (!hasId) {
          add('BAK_NO_ID', i + 1, '备份名缺票号或子智能体名（如 t22、-agent-）：' + name);
        }
      }
    }
  }

  // ---- 规则 5：MISSING_SCALE ----
  // 模板第 0 节原话是「要不要按更大口径做一版：no」，两种写法都要认（中间允许有限字符）
  const SCALE_RE = /(?:放大口径|更大口径)[^\n]{0,24}?[:：]\s*(yes|no)/i;
  let scaleIndex = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const h = HEADING_RE.exec(lines[i]);
    if (h && h[2].includes('需求已确认')) { scaleIndex = i; break; }
  }
  if (scaleIndex >= 0) {
    let verdict = null;
    for (const { text } of collectSection(lines, scaleIndex)) {
      const m = SCALE_RE.exec(text);
      if (m) { verdict = m[1].toLowerCase(); break; }
    }
    if (!verdict) {
      add('MISSING_SCALE', scaleIndex + 1, '「需求已确认」段缺「放大口径：yes/no」结论行（写「待答」不算结论）');
    } else if (verdict === 'yes') {
      const index1 = findSectionByNumber(lines, 1);
      const index2 = findSectionByNumber(lines, 2);
      if (!sectionText(lines, index1).includes('目标值')) {
        add('MISSING_SCALE', (index1 >= 0 ? index1 : scaleIndex) + 1, '放大口径=yes，但第 1 节没有「目标值」');
      }
      if (!/gap/i.test(sectionText(lines, index2))) {
        add('MISSING_SCALE', (index2 >= 0 ? index2 : scaleIndex) + 1, '放大口径=yes，但第 2 节没有 gap');
      }
    }
  }

  // ---- 规则 5b：MISSING_JUDGMENT / MISSING_STOP / MISSING_PENDING ----
  // 触发条件与 MISSING_SCALE 相同：文档里有含「需求已确认」的标题；只看该段内的行。
  if (scaleIndex >= 0) {
    const confirmLines = collectSection(lines, scaleIndex).map(({ text }) => text.trim());
    const hasJudgment = confirmLines.some(
      (t) => JUDGMENT_RE.test(t) && t.includes('会动') && t.includes('收得回') && t.includes('证据'),
    );
    const hasStop = confirmLines.some((t) => {
      const m = STOP_RE.exec(t);
      return Boolean(m && m[1].trim());
    });
    const hasPending = confirmLines.some((t) => {
      const m = PENDING_RE.exec(t);
      return Boolean(m && m[1].trim());
    });
    if (!hasJudgment) {
      add('MISSING_JUDGMENT', scaleIndex + 1, '「需求已确认」段缺判断行（需一行带「判断：」标签并同时含「会动」「收得回」「证据」）');
    }
    if (!hasStop) {
      add('MISSING_STOP', scaleIndex + 1, '「需求已确认」段缺「停法：<非空内容>」行');
    }
    if (!hasPending) {
      add('MISSING_PENDING', scaleIndex + 1, '「需求已确认」段缺「待确认：<非空内容>」行（没有就写「无」）');
    }
  }

  // ---- 规则 6：HOW_BEFORE_WHY ----
  const rootIndex = pickHeadingIndex(lines, /^根因/, /根因/, -1);
  if (rootIndex >= 0) {
    const howIndex = pickHeadingIndex(lines, /^(?:机制|how)/i, /机制|how/i, rootIndex);
    if (howIndex < 0 || rootIndex < howIndex) {
      add('HOW_BEFORE_WHY', rootIndex + 1, '根因段出现在机制段之前');
    }
    const rooted = collectSection(lines, rootIndex);
    const hasEvidenceLine = rooted.some(({ text }) => hasPathLine(text) || hasInlineCommand(text));
    if (!hasEvidenceLine) {
      add('HOW_BEFORE_WHY', rootIndex + 1, '根因段没有任何 文件:行号 或命令证据');
    }
  }

  // ---- 规则 7：CONFIRM_PENDING ----
  for (let i = 0; i < lines.length; i += 1) {
    if (/人已确认\s*[:：]\s*待答/.test(lines[i])) {
      add('CONFIRM_PENDING', i + 1, '人还没确认（「人已确认：待答」），不许派活');
    }
  }

  violations.sort((a, b) => a.line - b.line || a.code.localeCompare(b.code));
  return violations;
}

function lintFile(filePath) {
  const abs = path.resolve(filePath);
  const content = fs.readFileSync(abs, 'utf8');
  const violations = lintMarkdown(content);
  if (violations.length === 0) {
    process.stdout.write('OK 无违规\n');
    return 0;
  }
  for (const v of violations) {
    process.stdout.write(v.code + ' ' + v.line + ' ' + v.message + '\n');
  }
  process.stderr.write('task-order-lint: ' + violations.length + ' 条违规\n');
  return 1;
}

// ---------------- prompt 子命令 ----------------

/**
 * 派活正文检查：正文里必须有一行「目标：<至少 20 字>」。
 * 返回 [{ code, line, message }]。
 */
function lintPrompt(content) {
  const text = String(content).replace(/\r\n?/g, '\n');
  if (/^\s*目标\s*[:：]\s*(.{20,})/m.test(text)) return [];
  return [{ code: 'MISSING_GOAL_LINE', line: 1, message: '派活正文缺「目标：<至少 20 字>」行' }];
}

function promptFile(filePath) {
  const abs = path.resolve(filePath);
  const content = fs.readFileSync(abs, 'utf8');
  const violations = lintPrompt(content);
  if (violations.length === 0) {
    process.stdout.write('OK 无违规\n');
    return 0;
  }
  for (const v of violations) {
    process.stdout.write(v.code + ' ' + v.line + ' ' + v.message + '\n');
  }
  process.stderr.write('task-order-lint: ' + violations.length + ' 条违规\n');
  return 1;
}

// ---------------- fact 子命令 ----------------

function isTextCandidate(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return TEXT_EXTS.has(ext);
}

function looksBinary(buf) {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i += 1) if (buf[i] === 0) return true;
  return false;
}

function readTextFile(abs, sizeLimit) {
  const st = fs.statSync(abs);
  if (!st.isFile() || st.size === 0 || st.size > sizeLimit) return null;
  const buf = fs.readFileSync(abs);
  if (looksBinary(buf)) return null;
  return buf.toString('utf8');
}

function walkDirectory(root, limitBytes) {
  const files = [];
  let total = 0;
  const stack = [{ dir: root, rel: '', depth: 0 }];
  while (stack.length && total < limitBytes) {
    const { dir, rel, depth } = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const name = ent.name;
      if (name === 'node_modules' || name === '.git' || name === '.scratch') continue;
      const abs = path.join(dir, name);
      const relPath = rel ? rel + '/' + name : name;
      if (ent.isDirectory()) {
        if (depth < 12) stack.push({ dir: abs, rel: relPath, depth: depth + 1 });
      } else if (ent.isFile() && isTextCandidate(name)) {
        let st;
        try { st = fs.statSync(abs); } catch { continue; }
        if (st.size > 0 && st.size <= 2 * 1024 * 1024) {
          files.push({ abs, rel: PLUGIN_ROOT.replace(/\\/g, '/') + '/' + relPath, size: st.size });
          total += st.size;
        }
      }
    }
  }
  return { files, truncated: total >= limitBytes };
}

function parseAsarHeader(asarPath) {
  const fd = fs.openSync(asarPath, 'r');
  const prefix = Buffer.alloc(8);
  fs.readSync(fd, prefix, 0, 8, 0);
  const headerSize = prefix.readUInt32LE(4);
  if (!headerSize || headerSize > 64 * 1024 * 1024) {
    fs.closeSync(fd);
    throw new Error('asar 头大小异常: ' + headerSize);
  }
  const headerBuf = Buffer.alloc(headerSize);
  fs.readSync(fd, headerBuf, 0, headerSize, 8);
  const strLen = headerBuf.readUInt32LE(4);
  const json = headerBuf.toString('utf8', 8, 8 + strLen);
  const header = JSON.parse(json);
  return { fd, header, headerSize };
}

function walkAsarNode(node, rel, out) {
  if (!node) return;
  if (node.files) {
    for (const [name, child] of Object.entries(node.files)) {
      walkAsarNode(child, rel ? rel + '/' + name : name, out);
    }
  } else if (typeof node.size === 'number') {
    out.push({
      rel,
      size: node.size,
      offset: node.offset === undefined ? null : Number(node.offset),
      unpacked: Boolean(node.unpacked),
    });
  }
}

function collectAsarFiles(header, prefix) {
  const out = [];
  let node = header;
  for (const part of prefix.split('/')) {
    node = node && node.files ? node.files[part] : null;
  }
  if (node) walkAsarNode(node, '', out);
  return out;
}

function readAsarEntry(archive, entry) {
  if (entry.size === 0 || entry.size > 2 * 1024 * 1024) return null;
  if (entry.unpacked) {
    const abs = path.join(DSH_ASAR + '.unpacked', DSH_PREFIX, entry.rel);
    try { return readTextFile(abs, 2 * 1024 * 1024); } catch { return null; }
  }
  if (entry.offset === null) return null;
  const buf = Buffer.alloc(entry.size);
  try {
    fs.readSync(archive.fd, buf, 0, entry.size, 8 + archive.headerSize + entry.offset);
  } catch {
    return null;
  }
  if (looksBinary(buf)) return null;
  return buf.toString('utf8');
}

function scanText(text, displayPath, keywordLower) {
  const hits = [];
  if (!text) return hits;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].toLowerCase().includes(keywordLower)) continue;
    hits.push(displayPath + ':' + (i + 1) + ': ' + truncate(lines[i], 200));
    if (hits.length >= 10) break;
  }
  return hits;
}

function fact(keyword) {
  const kw = String(keyword || '').trim();
  if (!kw) {
    process.stderr.write('用法：node task-order-lint.js fact <关键词>\n');
    return 3;
  }
  const keywordLower = kw.toLowerCase();
  const hits = [];
  const notes = [];
  const LIMIT = 10;

  let pluginResult = { files: [], truncated: false };
  if (fs.existsSync(PLUGIN_ROOT)) {
    pluginResult = walkDirectory(PLUGIN_ROOT, 64 * 1024 * 1024);
    for (const f of pluginResult.files) {
      if (hits.length >= LIMIT) break;
      let text = null;
      try { text = readTextFile(f.abs, 2 * 1024 * 1024); } catch { text = null; }
      const found = scanText(text, f.rel, keywordLower);
      for (const line of found) {
        if (hits.length >= LIMIT) break;
        hits.push(line);
      }
    }
    if (pluginResult.truncated) notes.push('插件目录扫描达到 64MB 上限，提前停止');
  } else {
    notes.push('跳过（不存在）：' + PLUGIN_ROOT);
  }

  if (hits.length < LIMIT && fs.existsSync(DSH_ASAR)) {
    let archive = null;
    try {
      archive = parseAsarHeader(DSH_ASAR);
      const entries = collectAsarFiles(archive.header, DSH_PREFIX);
      let scannedBytes = 0;
      for (const entry of entries) {
        if (hits.length >= LIMIT) break;
        if (scannedBytes > 400 * 1024 * 1024) { notes.push('asar 扫描达到 400MB 上限，提前停止'); break; }
        if (!isTextCandidate(entry.rel)) continue;
        const text = readAsarEntry(archive, entry);
        if (!text) continue;
        scannedBytes += entry.size;
        const found = scanText(text, DSH_PREFIX + '/' + entry.rel, keywordLower);
        for (const line of found) {
          if (hits.length >= LIMIT) break;
          hits.push(line);
        }
      }
    } catch (err) {
      notes.push('读取 app.asar 失败：' + err.message);
    } finally {
      if (archive && archive.fd !== undefined) {
        try { fs.closeSync(archive.fd); } catch { /* ignore */ }
      }
    }
  } else if (!fs.existsSync(DSH_ASAR)) {
    notes.push('跳过（不存在）：' + DSH_ASAR);
  }

  for (const line of hits) process.stdout.write(line + '\n');
  if (hits.length === 0) {
    process.stdout.write('未找到「' + kw + '」。已搜索：D:/DSH/resources/app.asar/dsh、' + PLUGIN_ROOT + '\n');
    for (const note of notes) process.stderr.write('  ' + note + '\n');
    return 2;
  }
  for (const note of notes) process.stderr.write('  ' + note + '\n');
  return 0;
}

function main(argv) {
  const [, , cmd, ...rest] = argv;
  if (!cmd) {
    process.stderr.write('用法：\n  node task-order-lint.js <任务书.md>\n  node task-order-lint.js fact <关键词>\n  node task-order-lint.js prompt <派活正文.md>\n');
    return 3;
  }
  if (cmd === 'fact') return fact(rest.join(' '));
  if (cmd === 'prompt') {
    if (!rest[0]) {
      process.stderr.write('用法：node task-order-lint.js prompt <派活正文.md>\n');
      return 3;
    }
    try {
      return promptFile(rest[0]);
    } catch (err) {
      process.stderr.write('读取失败：' + err.message + '\n');
      return 3;
    }
  }
  if (cmd === '--help' || cmd === '-h') {
    process.stdout.write('用法：\n  node task-order-lint.js <任务书.md>\n  node task-order-lint.js fact <关键词>\n  node task-order-lint.js prompt <派活正文.md>\n');
    return 0;
  }
  try {
    return lintFile(cmd);
  } catch (err) {
    process.stderr.write('读取失败：' + err.message + '\n');
    return 3;
  }
}

if (require.main === module) {
  process.exitCode = main(process.argv);
}

module.exports = { lintMarkdown, main };
