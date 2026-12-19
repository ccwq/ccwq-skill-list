#!/usr/bin/env node
// 工单11 回退演练脚本（可重复、只读）：只切工具/入口，不回滚正式数据。
//
// 用法（项目根执行；项目根的 .project-self-memory/ 内须已部署旧版 psm-cli.js）：
//   node skills/psm/tests/version-coexistence-rollback-drill.mjs [项目根=当前目录]
//
// 旧版固定来源：基线 4325aa4 的 runtime blob 4dfa6121（原字节，见
// version-coexistence.test.mjs 头注）；工单 10 的产物只是未发布候选，不作回退目标。
//
// 步骤（spec §6.7 / §7.4 口径）：
//   1. validate 先行——新版或旧版任一 PSM_VALID 才继续；两侧均失败即停（exit 1），
//      不切换工具，先只读诊断。
//   2. 遗留 pending 旧候选逐条核对（cache list 只读复核），对照正式记忆与账本行数，
//      打印「重放将原样新增同正文记录、无法排除重复就不重放」的核对要求——不自动重放。
//   3. 打印切换后的旧版工具入口与边界：数据不回滚；新版无法拦截独立运行的旧工具。
//
// 本脚本只读：不写 memory.md、不追加账本、不改 cache.jsonl、不部署/覆盖任何工具。

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const newCli = path.resolve(here, '../scripts/memory.mjs');
const root = path.resolve(process.argv[2] || process.cwd());
const base = path.join(root, '.project-self-memory');
const oldCli = path.join(base, 'psm-cli.js');

if (!fs.existsSync(newCli) || !fs.existsSync(oldCli)) {
  console.error('缺少新版随包 CLI 或项目内旧 runtime 副本，停止。');
  process.exit(2);
}

const runNew = (argv) => {
  try { return { out: execFileSync(process.execPath, [newCli, '--project-root', root, ...argv], { encoding: 'utf8' }), ok: true }; }
  catch (e) { return { out: `${e.stderr ?? ''}${e.stdout ?? ''}`, ok: false }; }
};
const runOld = (argv) => {
  try { return { out: execFileSync(process.execPath, [oldCli, ...argv], { cwd: root, encoding: 'utf8' }), ok: true }; }
  catch (e) { return { out: `${e.stderr ?? ''}${e.stdout ?? ''}`, ok: false }; }
};

// 步骤 1：格式兼容验证（任一工具 PSM_VALID 即兼容；两者都失败则停）。
const vNew = runNew(['validate']);
const vOld = runOld(['validate']);
const compatible = vNew.out.trim() === 'PSM_VALID' || vOld.out.trim() === 'PSM_VALID';
console.log(`[1/3] validate 新版=${vNew.ok ? vNew.out.trim() : 'FAILED'} 旧版=${vOld.ok ? vOld.out.trim() : 'FAILED'}`);
if (!compatible) {
  console.error('格式不兼容（两侧 validate 均失败）——不切换工具，先只读诊断。');
  process.exit(1);
}

// 步骤 2：pending 旧候选逐条核对清单（只读；无法排除重复就不重放）。
console.log('[2/3] 遗留候选核对（cache list 只读复核）:');
const listed = runNew(['cache', 'list']);
if (listed.ok) {
  const parsed = JSON.parse(listed.out);
  const pending = parsed.groups.flatMap((g) => g.entries).filter((e) => e.status === 'pending');
  const ledger = fs.readFileSync(path.join(base, 'evidence.jsonl'), 'utf8').split('\n').filter(Boolean);
  console.log(`      pending 候选 ${pending.length} 条；正式账本 ${ledger.length} 行`);
  for (const e of pending) {
    console.log(`      - event_id=${e.event_id} type=${e.type} 正文=${JSON.stringify(e.payload?.content ?? null)}`);
  }
  if (pending.length) {
    console.log('      核对要求：对照 `read` 正式记忆与账本；候选重放会原样新增同正文记录、');
    console.log('      评分重复提交会重复计分（无去重）——无法排除重复就不重放。');
  }
} else {
  console.log('      cache list 失败（视作无法确认候选状态）：不得重放任何候选。');
}

// 步骤 3：切换后的入口形态与边界提示。
console.log('[3/3] 回退入口：node .project-self-memory/psm-cli.js <command>（项目根执行）');
console.log('      边界：数据不回滚；新版无法拦截独立运行的旧工具；旧版 read/写前已按步骤 1 验证兼容。');
