// 选址感知测试夹具（工单 14）。
//
// 统一选址后，CLI 会在「已有旧目录 → 沿用旧槽」与「无旧目录 → .psm/」之间
// 选择实际库目录；测试夹具不得假设固定路径，否则 init 落 .psm 而夹具写旧目录
// 会读到「半初始化」。本模块按实际落点解析库目录。
//
// 只用于一般用例；新旧/并存/异常/审批切换等契约用例必须用独立显式路径断言，
// 不以生产选择器当 oracle（见 data-root-wiring.test.mjs）。

import fs from 'node:fs';
import path from 'node:path';

export const LEGACY_SLOT = '.project-self-memory';
export const NEW_SLOT = '.psm';

/**
 * 解析项目根下实际生效的库目录。
 * 规则：哪个槽位含 memory.md 就用哪个；两者都没有（init 之前）回退旧槽，
 * 因为旧槽是「目录已存在即沿用」口径下的默认落点。
 */
export function dataBase(root) {
  const legacy = path.join(root, LEGACY_SLOT);
  const fresh = path.join(root, NEW_SLOT);
  if (fs.existsSync(path.join(fresh, 'memory.md'))) return fresh;
  if (fs.existsSync(path.join(legacy, 'memory.md'))) return legacy;
  return legacy;
}

/** 库内文件路径 helper：跟随实际生效的库目录。 */
export const dataFile = (root, name) => path.join(dataBase(root), name);
export const dataMemory = (root) => dataFile(root, 'memory.md');
export const dataConfig = (root) => dataFile(root, 'config.yaml');
export const dataLedger = (root) => dataFile(root, 'evidence.jsonl');
export const dataTags = (root) => dataFile(root, 'tags.json');

/**
 * 固定 Wiki 根（工单 14）：跟随同一选址——新库 .psm/wiki/，沿用旧库
 * .project-self-memory/wiki/。库目录不存在时按新库位置给出（即将由确认写入创建）。
 */
export function wikiBase(root) {
  const legacy = path.join(root, LEGACY_SLOT);
  const fresh = path.join(root, NEW_SLOT);
  if (fs.existsSync(fresh)) return path.join(fresh, 'wiki');
  if (fs.existsSync(legacy)) return path.join(legacy, 'wiki');
  return path.join(fresh, 'wiki');
}

/** 项目根下两个槽位是否同时存在（并存契约用例用）。 */
export function slots(root) {
  return {
    legacy: path.join(root, LEGACY_SLOT),
    fresh: path.join(root, NEW_SLOT),
  };
}
