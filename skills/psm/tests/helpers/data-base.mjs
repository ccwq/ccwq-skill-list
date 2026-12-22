// 单槽测试夹具（4.0.0）。
//
// 4.0.0 起库目录唯一为 .psm/；旧目录名 .project-self-memory/ 已废弃，只在
// .psm/ 缺失时被探测一次用于迁移提示。夹具因此不再需要「按实际落点解析」——
// 路径是固定的。
//
// 迁移、待迁移等契约用例必须用独立显式路径断言，不以生产选择器当 oracle
// （见 data-root-wiring.test.mjs）。

import fs from 'node:fs';
import path from 'node:path';

export const SLOT = '.psm';
/** 已废弃的旧目录名：仅迁移与待迁移用例使用。 */
export const UNMIGRATED_SLOT = '.project-self-memory';

/** 库目录（4.0.0 起固定）。 */
export function dataBase(root) {
  return path.join(root, SLOT);
}

/** 库内文件路径 helper。 */
export const dataFile = (root, name) => path.join(dataBase(root), name);
export const dataMemory = (root) => dataFile(root, 'memory.md');
export const dataConfig = (root) => dataFile(root, 'config.yaml');
export const dataLedger = (root) => dataFile(root, 'evidence.jsonl');
export const dataTags = (root) => dataFile(root, 'tags.json');

/** 固定 Wiki 根：.psm/wiki/（目录不存在时按即将由确认写入创建的位置给出）。 */
export function wikiBase(root) {
  return path.join(dataBase(root), 'wiki');
}

/** 项目根下新旧两个目录路径（迁移与待迁移契约用例用）。 */
export function slots(root) {
  return {
    fresh: path.join(root, SLOT),
    legacy: path.join(root, UNMIGRATED_SLOT),
  };
}

/** 仅供迁移用例：判断目录是否存在。 */
export const exists = (target) => fs.existsSync(target);
