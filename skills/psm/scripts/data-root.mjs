// data-root.mjs — PSM 项目数据目录选址（4.0.0 单槽）。
//
// 数据目录唯一为 `.psm/`。旧目录名 `.project-self-memory/` 已彻底废弃：不再被
// 识别为活动库、不再参与优先级仲裁、不再被读取或写入。
//
// 旧目录只在「`.psm/` 不存在」时才被探测一次，且仅用于给出迁移提示——正常有库
// 的项目不付出任何兼容开销。探测到旧目录时返回 `slot: 'unmigrated'`，由调用层
// 停用全部读、写与召回，并指引用户运行一次性迁移命令 `migrate-slot`。
//
// 本模块只做选址与只读诊断，不做任何写入。调用层负责把「选址/诊断」与「实际
// 写入、审批绑定、锁」区分开：写入前须复核所选目录及文件状态，预览后选址变化
// 则拒绝受影响写入并重新预览。

import fs from 'node:fs';
import path from 'node:path';

/** 活动库目录名（4.0.0 起唯一）。 */
export const SLOT = '.psm';
/** 已废弃的旧库目录名：仅用于迁移提示，永不作为活动库。 */
export const UNMIGRATED_SLOT = '.project-self-memory';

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
 * 单槽选址。
 *
 * @param {string} projectRoot 项目根（调用方给定的项目目录）
 * @returns 选址结果对象：
 *   - slot: 'new' | 'unmigrated'   实际选中的槽位
 *   - dir:  绝对路径               所选数据目录（可能尚不存在，创建由调用层把关）
 *   - legacyDir: 旧目录绝对路径     仅 slot === 'unmigrated' 时非 null
 *   - diagnostics: 槽位诊断数组     目录异常或待迁移时非空，说明原因与处理范围
 *
 * 本函数零写入：只读探测，从不创建、修改或删除任何路径。
 */
export function selectDataRoot(projectRoot) {
  const root = path.resolve(projectRoot || process.cwd());
  const dir = path.join(root, SLOT);
  const diagnostics = [];

  const kind = classifySlot(dir);

  // 1) 活动库是普通目录 → 直接使用。零额外探测。
  if (kind === 'dir') return { slot: 'new', dir, legacyDir: null, diagnostics };

  // 2) 活动库路径是符号链接或非常规文件 → 不可安全使用，只诊断不写入。
  if (kind === 'symlink' || kind === 'unusable') {
    diagnostics.push({
      slot: 'new', dir, severity: 'unusable',
      issue: kind === 'symlink'
        ? '库路径是符号链接，不是普通目录，不能安全当库目录使用'
        : '库路径存在但不是普通目录',
      handling: '停用记忆、只读诊断；不补缺、不重置。',
    });
    return { slot: 'new', dir, legacyDir: null, diagnostics };
  }

  // 3) 活动库缺失 → 此时才探测已废弃的旧目录，用于区分「真缺库」与「待迁移」。
  //    有库的项目永远走不到这里，因此不付出兼容开销。
  const legacyDir = path.join(root, UNMIGRATED_SLOT);
  if (classifySlot(legacyDir) !== 'missing') {
    diagnostics.push({
      slot: 'unmigrated', dir: legacyDir, severity: 'unmigrated',
      issue: `检测到已废弃的旧库目录 ${UNMIGRATED_SLOT}/；4.0.0 起不再识别该目录名`,
      handling: '读、写与召回全部停用；运行 `migrate-slot --preview` 查看迁移计划，确认后 `--apply` 搬迁到 .psm/。',
    });
    return { slot: 'unmigrated', dir, legacyDir, diagnostics };
  }

  // 4) 两者都不存在：按缺库处理，由调用层的 libraryState 判定并提示接入。
  return { slot: 'new', dir, legacyDir: null, diagnostics };
}

/** 确认绑定：同名目录被换掉不能复用旧授权；缺库绑定实际父目录。 */
export function dataRootIdentity(projectRoot) {
  const { dir } = selectDataRoot(projectRoot);
  try {
    const stat = fs.lstatSync(dir, { bigint: true });
    if (!stat.isDirectory()) return null;
    return JSON.stringify([dir, fs.realpathSync(dir), String(stat.dev), String(stat.ino)]);
  } catch (error) {
    if (error.code !== 'ENOENT') return null;
    try {
      const parent = path.dirname(dir);
      const stat = fs.statSync(parent, { bigint: true });
      return JSON.stringify([dir, path.join(fs.realpathSync(parent), path.basename(dir)), String(stat.dev), String(stat.ino), 'missing']);
    } catch { return null; }
  }
}
