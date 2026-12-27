import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { extractRuleBlock, normalizeTemplateText, renderRuleBlock } from '../scripts/inject-template.mjs';

/**
 * Given：模板原文含 BOM、CRLF 行尾与行内标签示例
 * When：调用 extractRuleBlock 提取注入块
 * Then：只取独占成行的第一个完整 <psm>…</psm> 块，行内示例不被误认，结果无 BOM/CR
 * 防回归：Windows 编辑导致标签块提取失败或误取说明区里的示例
 */
test('模板提取：归一化 BOM/CRLF 并只取独占成行的第一个块', () => {
  const tpl = '﻿说明 `<psm>…</psm>` 示例\r\n\r\n<psm>\r\n第一块\r\n</psm>\r\n<psm>\r\n第二块\r\n</psm>\r\n\r\n';
  assert.equal(extractRuleBlock(tpl), '<psm>\n第一块\n</psm>');
  assert.equal(normalizeTemplateText('﻿a\r\nb  \r\n'), 'a\nb');
});

test('模板内容：增量召回规则要求跨问题传递 NEXT_KNOWN', () => {
  // Given：实际注入模板包含 PSM 规则块
  // When：读取并提取规则块
  // Then：规则明确要求 NEXT_KNOWN、跨问题传递和上下文失效时清空
  const template = fs.readFileSync(fileURLToPath(new URL('../assets/psm-inject-tpl.md', import.meta.url)), 'utf8');
  const rule = extractRuleBlock(template);
  assert.match(rule, /NEXT_KNOWN/u);
  assert.match(rule, /跨问题原样传递/u);
  assert.match(rule, /省略即清空/u);
});

/**
 * Given：模板原文没有独占成行的完整标签块
 * When：调用 extractRuleBlock
 * Then：抛出中文错误信息
 * 防回归：模板缺块时静默产出空规则
 */
test('模板提取：缺完整标签块时抛错', () => {
  assert.throws(() => extractRuleBlock('只有说明，没有块'), /缺少独占成行的完整 <psm>/);
  assert.throws(() => extractRuleBlock('<psm>行内不成块</psm>'), /缺少独占成行的完整 <psm>/);
});

/**
 * Given：标签块内支持 [[var]] 占位
 * When：渲染时提供/不提供变量
 * Then：有定义则替换，未定义或未闭合占位抛错
 * 防回归：未定义变量残留或静默为空
 */
test('模板渲染：替换 [[var]]，未定义或未闭合报错', () => {
  assert.equal(renderRuleBlock('<psm>\n值=[[x]]\n</psm>', { x: '甲' }), '<psm>\n值=甲\n</psm>');
  assert.throws(() => renderRuleBlock('<psm>\n[[missing]]\n</psm>', {}), /未定义变量 \[\[missing\]\]/);
  assert.throws(() => renderRuleBlock('<psm>\n[[未闭合\n</psm>', {}), /未闭合的 \[\[var\]\]/);
});
