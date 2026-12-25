#!/usr/bin/env node
// validate-skill.mjs -- 按 docs/agent-skill规范.md 校验本仓库 skills/ 下的 Agent Skill
//
// 用法：
//   node scripts/validate-skill.mjs                # 校验全部 skill
//   node scripts/validate-skill.mjs git-up         # 只校验指定 skill
//   node scripts/validate-skill.mjs --strict       # 把警告也当作失败
//
// 退出码：0 = 全部通过；1 = 存在错误级问题；2 = 用法错误
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const SCRIPT_DIR = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
// 默认以脚本所在位置（仓库 scripts/）的上一级为仓库根；可用 SKILL_LIST_ROOT 覆盖
const ROOT = process.env.SKILL_LIST_ROOT
  ? path.resolve(process.env.SKILL_LIST_ROOT)
  : path.resolve(SCRIPT_DIR, '..');
const SKILLS_DIR = path.join(ROOT, 'skills');
const OFFICIAL_FIELDS = new Set(['name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools']);
const EXT_FIELDS = new Set(['argument-hint', 'disable-model-invocation', 'summary']);

// argument-hint 强制清单：这些 Skill 必须配置 argument-hint，且符合 AGENTS.md 的格式规范
// 规范见 AGENTS.md「argument-hint 规范」
const ARGUMENT_HINT_SKILLS = new Set([
  'git-up',
  'tutor-man',
  'psm',
  'reptlite',
  'subagent-router',
  'git-history-cleaner',
  'rd-mode',
  'chatgpt-web-skill',
  'advise-motion-effects',
  'agent-human-debug',
  'aria-filedown',
  'txsum',
  'deep-investigation',
  'engineering-method-selector',
  'handoff-portable',
  'pro-grilling',
  'progressive-doc',
  'prompt-refine',
  'skill-to-prompt',
  'tool-evaluator',
  'whoami',
]);

const args = process.argv.slice(2);
const strict = args.includes('--strict');
const targets = args.filter((a) => !a.startsWith('--'));

// ---------- 轻量 frontmatter 解析（避免引入 YAML 依赖） ----------
function parseFrontmatter(text) {
  const lines = text.split(/\r?\n/);
  if (lines[0].trim() !== '---') return { error: '文件首行不是 ---' };
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') { end = i; break; }
  }
  if (end === -1) return { error: '未找到结束的 --- 分隔符' };
  const fm = lines.slice(1, end);
  const top = {};
  const issues = [];
  let i = 0;
  while (i < fm.length) {
    const line = fm[i];
    if (!line.trim() || line.trim().startsWith('#')) { i += 1; continue; }
    const m = /^([A-Za-z_][A-Za-z0-9_-]*):(.*)$/.exec(line);
    if (!m) { issues.push(`无法解析的行 ${i + 1}: ${line}`); i += 1; continue; }
    const key = m[1];
    const rest = m[2].trim();
    if (Object.prototype.hasOwnProperty.call(top, key)) issues.push(`重复的顶层键: ${key}`);
    if (['|', '|-', '>', '>-', '|+', '>+'].includes(rest)) {
      const buf = [];
      let j = i + 1;
      let indent = null;
      for (; j < fm.length; j += 1) {
        const l = fm[j];
        if (!l.trim()) { buf.push(''); continue; }
        const ind = l.match(/^\s*/)[0].length;
        if (ind === 0) break;
        if (indent === null) indent = ind;
        buf.push(l.slice(indent));
      }
      top[key] = { type: 'block', value: buf.join('\n').trimEnd(), quoted: false };
      i = j;
      continue;
    }
    if (rest === '') {
      const sub = {};
      const list = [];
      let j = i + 1;
      let isList = false;
      for (; j < fm.length; j += 1) {
        const l = fm[j];
        if (!l.trim()) continue;
        if (/^\s/.test(l) === false) break;
        const t = l.trim();
        if (t.startsWith('- ')) { isList = true; list.push(t.slice(2).trim()); continue; }
        const mm = /^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/.exec(t);
        if (mm) sub[mm[1]] = mm[2].trim();
        else issues.push(`嵌套结构无法解析: ${l}`);
      }
      top[key] = isList ? { type: 'list', value: list } : { type: 'map', value: sub };
      i = j;
      continue;
    }
    const quoted = /^["'].*["']$/.test(rest);
    top[key] = { type: 'scalar', value: quoted ? rest.slice(1, -1) : rest, quoted, quoteChar: quoted ? rest[0] : '' };
    i += 1;
  }
  return { top, issues };
}

// ---------- argument-hint 格式校验 ----------
// 规范见 AGENTS.md「argument-hint 规范」：
//   一行双引号字符串；槽位形态为 <必填>、[可选]、--必填选项、[-a|--all] 可选选项。
// 这里只做结构性的机械校验，不判断参数语义，也不从 README 反推。
const ARG_HINT_FLAG_RE = /^-{1,2}[A-Za-z0-9][A-Za-z0-9_-]*$/;
const ARG_HINT_MAX_DEPTH = 3;

// 按分隔符切分，跳过括号与尖括号内部；depth 记录嵌套层数
function splitTopLevel(text, sep) {
  const parts = [];
  let depth = 0;
  let cur = '';
  for (const ch of text) {
    if (ch === '[' || ch === '<') depth += 1;
    else if (ch === ']' || ch === '>') depth -= 1;
    if (ch === sep && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  parts.push(cur);
  return parts;
}

// 校验单个候选项（可选槽位内用 | 分隔的每项，或选项后跟的取值槽位）
function parseArgumentHintAlt(alt, depth) {
  if (!alt) return '可选槽位存在空候选项';
  const m = /^(-{1,2}[A-Za-z0-9][A-Za-z0-9_-]*)(?:\s+(.+))?$/.exec(alt);
  if (m) {
    const rest = m[2];
    if (rest === undefined) return null;
    if (depth >= ARG_HINT_MAX_DEPTH) return '槽位嵌套过深';
    if (rest[0] === '<') {
      const inner = rest.slice(1, -1);
      if (!rest.endsWith('>') || !inner.trim() || inner.includes('<') || inner.includes('>')) {
        return `取值槽位格式非法: ${alt}`;
      }
      return null;
    }
    if (rest[0] === '[') {
      if (!rest.endsWith(']')) return `可选槽位未闭合: ${alt}`;
      return parseArgumentHintToken(rest, depth + 1);
    }
    return `选项后只允许取值槽位或可选槽位: ${alt}`;
  }
  if (/[<>[\]|]/.test(alt)) return `候选项含非法字符: ${alt}`;
  return null;
}

// 校验单个顶层槽位
function parseArgumentHintToken(token, depth = 0) {
  if (!token) return '存在空槽位';
  if (depth >= ARG_HINT_MAX_DEPTH) return '槽位嵌套过深';
  const c = token[0];
  if (c === '<') {
    const inner = token.slice(1, -1);
    if (!token.endsWith('>') || !inner.trim() || inner.includes('<') || inner.includes('>')) {
      return `取值槽位格式非法: ${token}`;
    }
    return null;
  }
  if (c === '[') {
    if (!token.endsWith(']')) return `可选槽位未闭合: ${token}`;
    const body = token.slice(1, -1);
    if (!body.trim()) return `可选槽位内容为空: ${token}`;
    for (const alt of splitTopLevel(body, '|')) {
      const err = parseArgumentHintAlt(alt.trim(), depth + 1);
      if (err) return err;
    }
    return null;
  }
  if (c === '-') {
    const idx = token.search(/\s/);
    const head = idx === -1 ? token : token.slice(0, idx);
    if (!ARG_HINT_FLAG_RE.test(head)) return `选项格式非法: ${token}`;
    return idx === -1 ? null : parseArgumentHintAlt(token, depth + 1);
  }
  if (/[<>[\]|]/.test(token)) return `槽位含非法字符: ${token}`;
  return null;
}

// 返回 error 列表；空数组表示通过
function validateArgumentHintFormat(value) {
  const errors = [];
  if (!value.trim()) { errors.push('argument-hint 为空字符串'); return errors; }
  if (/[\r\n]/.test(value)) errors.push('argument-hint 不得包含换行');
  if (value.includes('"')) errors.push('argument-hint 值内含双引号，必须写成一行双引号字符串');
  if (value.includes('\\')) errors.push('argument-hint 值内含反斜杠');
  // 括号配平
  let depth = 0;
  for (const ch of value) {
    if (ch === '[' || ch === '<') depth += 1;
    else if (ch === ']' || ch === '>') {
      depth -= 1;
      if (depth < 0) { errors.push('argument-hint 括号不配对'); return errors; }
    }
  }
  if (depth !== 0) { errors.push('argument-hint 括号不配对'); return errors; }
  for (const slot of splitTopLevel(value, ' ')) {
    const err = parseArgumentHintToken(slot);
    if (err) errors.push(`argument-hint ${err}`);
  }
  return errors;
}

// ---------- 单个 skill 校验 ----------
function validateSkill(dir) {
  const errors = [];
  const warnings = [];
  const file = path.join(SKILLS_DIR, dir, 'SKILL.md');
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return { errors: ['缺少 SKILL.md'], warnings }; }
  const parsed = parseFrontmatter(text);
  if (parsed.error) return { errors: [`frontmatter: ${parsed.error}`], warnings };
  parsed.issues.forEach((x) => errors.push(`frontmatter: ${x}`));
  const t = parsed.top;

  const name = t.name?.value ?? '';
  if (!name) errors.push('缺少 name');
  else {
    if (name.length > 64) errors.push(`name 超长 ${name.length} > 64`);
    if (!/^[a-z0-9-]+$/.test(name)) errors.push(`name 字符集非法: ${name}`);
    if (name.startsWith('-') || name.endsWith('-')) errors.push(`name 首尾连字符: ${name}`);
    if (name.includes('--')) errors.push(`name 含连续连字符: ${name}`);
    if (name !== dir) errors.push(`name(${name}) != 目录名(${dir})`);
  }

  const desc = t.description?.value ?? '';
  if (!desc) errors.push('缺少 description');
  else if (desc.length > 1024) errors.push(`description 超长 ${desc.length} > 1024`);

  for (const [k, v] of Object.entries(t)) {
    if (v.type === 'scalar' && !v.quoted && /:\s/.test(v.value)) {
      errors.push(`YAML 风险: ${k} 的值含未加引号的冒号`);
    }
  }

  if (t.metadata) {
    if (t.metadata.type !== 'map') errors.push(`metadata 应为映射，实际 ${t.metadata.type}`);
    else {
      for (const [k, v] of Object.entries(t.metadata.value)) {
        if (/^[[{]/.test(v)) errors.push(`metadata.${k} 是数组/对象，官方要求 string -> string`);
      }
      if (!t.metadata.value.version) errors.push('缺少 metadata.version（版本统一写在 metadata.version）');
    }
  } else {
    errors.push('缺少 metadata.version（版本统一写在 metadata.version）');
  }

  if (t.compatibility && t.compatibility.value.length > 500) {
    errors.push(`compatibility 超长 ${t.compatibility.value.length} > 500`);
  }

  // argument-hint：清单内 Skill 必填，且必须符合 AGENTS.md 的格式规范
  if (ARGUMENT_HINT_SKILLS.has(dir)) {
    if (!t['argument-hint']) {
      errors.push('缺少 argument-hint（该 Skill 在强制清单内）');
    } else {
      const hint = t['argument-hint'];
      if (hint.type !== 'scalar') {
        errors.push(`argument-hint 必须是单行标量，实际 ${hint.type}`);
      } else if (hint.quoteChar !== '"') {
        errors.push('argument-hint 必须写成一行双引号字符串');
      } else {
        validateArgumentHintFormat(hint.value).forEach((e) => errors.push(e));
      }
    }
  }

  for (const k of Object.keys(t)) {
    if (!OFFICIAL_FIELDS.has(k) && !EXT_FIELDS.has(k)) {
      warnings.push(`非官方且非白名单字段: ${k}`);
    }
  }
  if (t.version) warnings.push('顶层 version 为遗留写法，应写在 metadata.version');

  const lines = text.split(/\r?\n/).length;
  if (lines > 500) warnings.push(`SKILL.md ${lines} 行，超过建议上限 500 行`);

  // eval 用例
  const evalFile = path.join(SKILLS_DIR, dir, 'evals', 'trigger-queries.json');
  if (fs.existsSync(evalFile)) {
    try {
      const data = JSON.parse(fs.readFileSync(evalFile, 'utf8'));
      if (!Array.isArray(data)) warnings.push('evals/trigger-queries.json 顶层不是数组');
      else {
        const pos = data.filter((x) => x.should_trigger === true).length;
        const neg = data.filter((x) => x.should_trigger === false).length;
        if (pos === 0 || neg === 0) warnings.push(`触发用例缺少正例或负例 (正 ${pos} / 负 ${neg})`);
      }
    } catch (e) {
      errors.push(`evals/trigger-queries.json 不是合法 JSON: ${e.message}`);
    }
  }

  return { errors, warnings };
}

// ---------- 仓库同步校验 ----------
function validateSync(dirs) {
  const errors = [];
  const warnings = [];
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const market = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'marketplace.json'), 'utf8'));
  const marketBySource = new Map(market.plugins.map((p) => [p.source.replace(/^\.\//, ''), p]));
  for (const dir of dirs) {
    if (!readme.includes(`\`${dir}\``)) errors.push(`根 README 索引缺少 ${dir}`);
    const entry = marketBySource.get(`skills/${dir}`);
    if (!entry) errors.push(`marketplace.json 缺少 skills/${dir} 条目`);
    else if (entry.name !== dir) errors.push(`marketplace 条目名 ${entry.name} != 目录名 ${dir}`);
    else {
      const parsed = parseFrontmatter(fs.readFileSync(path.join(SKILLS_DIR, dir, 'SKILL.md'), 'utf8'));
      const rawVersion = parsed.top?.metadata?.value?.version;
      const skillVersion = rawVersion === undefined ? undefined : rawVersion.trim().replace(/^["']|["']$/g, '');
      if (!skillVersion) errors.push(`${dir}: SKILL.md 缺少 metadata.version，无法与 marketplace 比对`);
      else if (skillVersion !== entry.version) {
        errors.push(`${dir}: metadata.version(${skillVersion}) != marketplace.json version(${entry.version})`);
      }
    }
  }
  for (const p of market.plugins) {
    if (p.source === '.' || p.source === './') continue;
    const dir = p.source.replace(/^\.\//, '');
    if (!fs.existsSync(path.join(ROOT, dir))) warnings.push(`marketplace 条目 ${p.name} 的 source 不存在: ${p.source}`);
  }
  return { errors, warnings };
}

// ---------- 主流程 ----------
if (!fs.existsSync(SKILLS_DIR)) {
  console.error(`找不到 skills 目录: ${SKILLS_DIR}`);
  process.exit(2);
}
const allDirs = fs.readdirSync(SKILLS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
const skillDirs = targets.length ? targets.filter((d) => allDirs.includes(d)) : allDirs.filter((d) => fs.existsSync(path.join(SKILLS_DIR, d, 'SKILL.md')));
if (targets.length && skillDirs.length !== targets.length) {
  const missing = targets.filter((d) => !allDirs.includes(d));
  console.error(`未找到 skill 目录: ${missing.join(', ')}`);
  process.exit(2);
}

let errorCount = 0;
let warnCount = 0;
for (const dir of skillDirs) {
  const { errors, warnings } = validateSkill(dir);
  errorCount += errors.length;
  warnCount += warnings.length;
  const status = errors.length ? 'FAIL' : (warnings.length ? 'WARN' : 'OK  ');
  console.log(`${status} ${dir}`);
  errors.forEach((e) => console.log(`       错误: ${e}`));
  warnings.forEach((w) => console.log(`       警告: ${w}`));
}

if (!targets.length) {
  const sync = validateSync(skillDirs);
  errorCount += sync.errors.length;
  warnCount += sync.warnings.length;
  console.log('--- 仓库同步 ---');
  sync.errors.forEach((e) => console.log(`       错误: ${e}`));
  sync.warnings.forEach((w) => console.log(`       警告: ${w}`));
}

console.log(`\n共 ${skillDirs.length} 个 skill，${errorCount} 个错误，${warnCount} 个警告`);
process.exit(errorCount > 0 || (strict && warnCount > 0) ? 1 : 0);
