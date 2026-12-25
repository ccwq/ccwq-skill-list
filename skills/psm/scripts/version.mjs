/**
 * PSM 产品版本（唯一来源）。
 *
 * Skill、npm 包与运行时产物都跟随此值：
 * - 构建运行时产物时内联（见 scripts/build-runtime.mjs）
 * - 打包 npm 包时与 clients/psm/package.json 的 version 核对
 *
 * 升级版本只改这一处；其余位置的版本由构建与校验环节同步，不手写。
 */
export const VERSION = '5.1.2';
