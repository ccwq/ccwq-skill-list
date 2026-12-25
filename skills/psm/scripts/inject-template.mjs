// inject-template.mjs — 根规则注入模板（assets/psm-inject-tpl.md）的提取与渲染。
//
// 规格：只注入模板文件中第一个完整 <psm>…</psm> 标签块及其内部内容；块外 md 说明
// 不注入。渲染前归一化 BOM / CRLF / 末尾空白；块内支持 [[var]] 占位替换，
// 出现未定义变量或找不到完整标签块一律抛错，由 setup-preflight 在模块加载时
// 暴露并阻断接入（零写入）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/** 模板文件的默认位置：skill 根下的 assets/psm-inject-tpl.md。 */
export const INJECT_TEMPLATE_FILE = path.join(here, '..', 'assets', 'psm-inject-tpl.md');

const DEFAULT_VARS = Object.freeze({});

/**
 * 归一化模板原文：去 BOM、CRLF→LF、去末尾空白（含文件末尾换行）。
 * @param {string} text 模板原文
 * @returns {string}
 */
export function normalizeTemplateText(text) {
  return String(text).replace(/^﻿/, '').replace(/\r\n/g, '\n').replace(/\s+$/, '');
}

/**
 * 从模板原文提取第一个完整 <psm>…</psm> 标签块（含标签本身）。
 * 只认独占一行的开闭标签（`^<psm>$` … `^</psm>$`），块外说明里的行内
 * 标签示例（如反引号里的 `<psm>…</psm>`）不会被误当成注入块。
 * @param {string} text 模板原文
 * @returns {string} 归一化后的标签块
 */
export function extractRuleBlock(text) {
  const normalized = normalizeTemplateText(text);
  const match = normalized.match(/^<psm>\n[\s\S]*?\n<\/psm>$/m);
  if (!match) {
    throw new Error(`注入模板缺少独占成行的完整 <psm>…</psm> 标签块：${INJECT_TEMPLATE_FILE}`);
  }
  return match[0];
}

/**
 * 渲染标签块中的 [[var]] 占位；出现未定义变量或未闭合占位即抛错。
 * @param {string} block 已提取的标签块
 * @param {Record<string, string>} vars 变量表
 * @returns {string}
 */
export function renderRuleBlock(block, vars = DEFAULT_VARS) {
  // 先校验未闭合占位，避免 [[x 这类残缺写法被静默保留。
  if (block.includes('[[') && block.replace(/\[\[[^\]]+\]\]/g, '').includes('[[')) {
    throw new Error('注入模板存在未闭合的 [[var]] 占位');
  }
  return block.replace(/\[\[([^\]]+)\]\]/g, (match, name) => {
    const key = name.trim();
    if (!Object.prototype.hasOwnProperty.call(vars, key)) {
      throw new Error(`注入模板使用了未定义变量 [[${key}]]`);
    }
    return String(vars[key]);
  });
}

/**
 * 读取模板文件并渲染出最终注入的标签块。
 * @param {string} [templateFile] 模板文件路径，默认 INJECT_TEMPLATE_FILE
 * @param {Record<string, string>} [vars] 变量表
 * @returns {string}
 */
export function loadInjectTemplate(templateFile = INJECT_TEMPLATE_FILE, vars = DEFAULT_VARS) {
  let text;
  try {
    text = fs.readFileSync(templateFile, 'utf8');
  } catch (error) {
    throw new Error(`无法读取注入模板 ${templateFile}：${error.message}`);
  }
  return renderRuleBlock(extractRuleBlock(text), vars);
}
