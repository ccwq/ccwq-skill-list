// data-root.mjs — PSM 项目数据目录统一选址模块（工单 14 第一切片，未接线）。
//
// 规格 §2.1：项目内已有 .project-self-memory/ 就继续用旧槽位；没有旧目录才选
// .psm/（仅显式接入时创建）。两者并存时明示所用旧路径与未使用的新路径，不合并。
// 旧路径不可读取、不可安全使用、半初始化或损坏时，只诊断说明原因，不静默回退
// 到 .psm/——两名槽位的路径安全检查不因优先级被绕过。
//
// 本模块只做选址与只读诊断，不做任何写入。调用层负责把「选址/诊断」与「实际
// 写入、审批绑定、锁」区分开：写入前须复核所选目录及文件状态，预览后选址变化
// 则拒绝受影响写入并重新预览。

import fs from 'node:fs';
import path from 'node:path';

export const LEGACY_SLOT = '.project-self-memory';
export const NEW_SLOT = '.psm';

/**
 * 判断目录形态（不跟随符号链接，拒绝把链接、非常规目录当成库目录）。
 * 返回 'dir' | 'symlink' | 'missing' | 'unusable'。
 */
function classifySlot(dir) {
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink()) return 'symlink';
    if (st.isDirectory()) return 'dir';
    return 'unusable';
  } catch (error) {
    if (error.code === 'ENOENT') return 'missing';
    return 'unusable'; // 权限等探测异常按不可用处理
  }
}

/**
 * 只读盘点一个槽位目录的内容：普通文件 / 子目录 / 其他（链接、设备等非常规项）。
 * 探测失败（如权限不足）时返回 { error, entries: [] }，不抛出。
 */
function inventorySlot(dir) {
  const inv = { files: [], dirs: [], others: [], error: null };
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    inv.error = `${error.code ?? 'EUNKNOWN'}: ${error.message}`;
    return inv;
  }
  for (const e of entries) {
    try {
      if (e.isSymbolicLink()) inv.others.push(e.name);
      else if (e.isFile()) inv.files.push(e.name);
      else if (e.isDirectory()) inv.dirs.push(e.name);
      else inv.others.push(e.name);
    } catch { /* 单项类型探测失败归入 others */ }
  }
  return inv;
}

/**
 * 判断旧库是否处于「半初始化」：目录存在且非空，但核心文件不全。
 * 核心文件按现行 CLI 的最小集：memory.md / config.yaml / evidence.jsonl。
 * 只读判定，不写任何文件。
 */
function legacyCoreCompleteness(dir) {
  const required = ['memory.md', 'config.yaml', 'evidence.jsonl'];
  const missing = required.filter((f) => {
    try {
      const st = fs.statSync(path.join(dir, f));
      return !st.isFile();
    } catch {
      return true;
    }
  });
  return { complete: missing.length === 0, missing };
}

/**
 * 统一选址：有旧库用旧库，无旧库才选 .psm。
 *
 * @param {string} projectRoot 项目根（调用方给定的项目目录）
 * @returns 选址结果对象：
 *   - slot: 'legacy' | 'new'   实际选中的槽位
 *   - dir:  绝对路径            所选数据目录（可能尚不存在，创建由调用层把关）
 *   - coexistence: 并存报告（仅旧槽位被选中且新槽位也存在时非 null）
 *   - diagnostics: 槽位诊断数组（旧路径异常时必须非空，说明原因与处理范围）
 *
 * 本函数零写入：只读探测，从不创建、修改或删除任何路径。
 */
export function selectDataRoot(projectRoot) {
  const root = path.resolve(projectRoot || process.cwd());
  const legacyDir = path.join(root, LEGACY_SLOT);
  const newDir = path.join(root, NEW_SLOT);
  const diagnostics = [];

  const legacyKind = classifySlot(legacyDir);
  const newKind = classifySlot(newDir);

  // 1) 旧槽位是普通目录 → 沿用旧库；新槽位若同时存在则报告并存。
  if (legacyKind === 'dir') {
    const inv = inventorySlot(legacyDir);
    const empty = inv.files.length === 0 && inv.dirs.length === 0 && inv.others.length === 0 && !inv.error;
    if (inv.error) {
      // 目录可分类但内容不可读：按 §2.1 诊断说明，不回退、不切 .psm。
      diagnostics.push({
        slot: 'legacy', dir: legacyDir, severity: 'unusable',
        issue: `旧库目录不可读取（${inv.error}）`,
        handling: '按 §2.2 停用记忆、只读诊断；不静默切换到 .psm。',
      });
    } else if (!empty) {
      const core = legacyCoreCompleteness(legacyDir);
      if (!core.complete) {
        diagnostics.push({
          slot: 'legacy', dir: legacyDir, severity: 'half-initialized',
          issue: `旧库非空但核心文件不全（缺 ${core.missing.join('、')}）`,
          handling: '按 §2.2 半初始化处理：停用记忆、只读诊断；仅 --setup 符合续建条件时补缺，不静默切换到 .psm。',
        });
      }
    }
    // 空旧目录：§2「缺库：目录不存在或完全为空」→ 没有旧库，选 .psm。
    if (empty && !inv.error) {
      const coexistence = newKind === 'dir' ? reportCoexistence(root, newDir, newKind) : null;
      return {
        slot: 'new', dir: newDir,
        diagnostics: newKind === 'dir'
          ? [{ slot: 'new', dir: newDir, severity: 'info', issue: '存在空旧目录与新库并存', handling: '空旧目录视为缺库，选 .psm。' }]
          : [],
        coexistence,
      };
    }

    const coexistence = newKind === 'dir' ? reportCoexistence(root, newDir, newKind) : null;
    return {
      slot: 'legacy', dir: legacyDir,
      diagnostics,
      coexistence,
    };
  }

  // 2) 旧槽位是符号链接或非常规文件 → 不可安全使用，只诊断不回退。
  //    选中槽位仍固定为旧路径（不切 .psm），供调用层固定诊断、审批与锁目标。
  if (legacyKind === 'symlink' || legacyKind === 'unusable') {
    diagnostics.push({
      slot: 'legacy', dir: legacyDir, severity: 'unusable',
      issue: legacyKind === 'symlink'
        ? '旧库路径是符号链接，不是普通目录，不能安全当库目录使用'
        : '旧库路径存在但不是普通目录',
      handling: '按 §2.2 停用记忆、只读诊断；不静默切换到 .psm。',
    });
    return { slot: 'legacy', dir: legacyDir, diagnostics, coexistence: null };
  }

  // 3) 旧槽位不存在 → 缺旧库，选 .psm；新槽位若也异常则如实诊断。
  const coexistence = null;
  return { slot: 'new', slotReason: 'legacy-missing', dir: newDir, diagnostics, coexistence };
}

/**
 * 并存报告对象：明示所用旧路径与未使用的新路径，不合并、不搬动、不删除。
 */
function reportCoexistence(root, newDir, newKind) {
  return {
    used: path.join(root, LEGACY_SLOT),
    unused: newDir,
    note: '两库并存：继续使用旧库，不动 .psm/。不合并、不搬动、不删除数据。',
  };
}
