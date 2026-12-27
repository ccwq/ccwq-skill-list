import test from 'node:test';
import assert from 'node:assert/strict';
import { renderLibraryReadme } from '../scripts/readme-template.mjs';

// README 模板窄测试：只测纯渲染函数（零 fs、零接线）。
// 实际 README 写入只在后续确认接入发生；模板不创建 Wiki、不变更 .gitignore。
// 命令示例统一用 npm 客户端的 npx 写法，不再有旧查看器分支与 <psm-skill-dir> 占位。

test('命令示例统一用 npx @ccwq/psm，不含占位路径与旧查看器', () => {
  // Given 调用层渲染库内 README（无入参）
  // When 渲染库内 README
  const text = renderLibraryReadme();

  // Then 命令示例为 npx 写法，且不出现未脱敏占位与旧查看器命令
  assert.ok(text.includes('npx @ccwq/psm preview'), '预览必须以 npx preview 形式给出');
  assert.ok(text.includes('npx @ccwq/psm recall -- "问题正文"'), '召回必须以 npx recall 形式给出');
  assert.ok(!text.includes('<psm-skill-dir>'), '不得再出现 <psm-skill-dir> 占位路径');
  assert.ok(!text.includes('<skill-path>'), '不得再出现 <skill-path> 占位路径');
  assert.ok(!text.includes('view-memoery.js'), '不得再引用旧查看器文案');
  assert.ok(!text.includes('runtime-dist/psm-cli.js'), '不得再直接引用运行时文件路径');
});

test('只读常用命令清单齐全：preview / recall / read / library-status / catalog', () => {
  // Given 渲染库内 README
  // When 检查命令清单
  const text = renderLibraryReadme();

  // Then 五条只读常用命令都在场，且每条都走 npx 客户端
  for (const cmd of ['preview', 'recall -- "问题正文"', 'read', 'library-status', 'catalog --by tag']) {
    assert.ok(text.includes(`npx @ccwq/psm ${cmd}`), `须含 npx 命令：${cmd}`);
  }
});

test('模板必备条款齐全：关闭/移除/卸载保留/手动删除/不建 Wiki', () => {
  // Given 渲染库内 README
  const text = renderLibraryReadme();

  // Then 派发与规格 §3.6 要求的说明条款逐一在场
  assert.ok(text.includes('--no-load'), '须说明单次关闭');
  assert.ok(text.includes('--no-load-session'), '须说明会话级关闭');
  assert.ok(text.includes('AGENTS.md'), '须说明移除项目触发规则');
  assert.ok(text.includes('卸载') && /保留|不删除/.test(text), '须说明卸载保留数据');
  assert.ok(text.includes('手动删除') && !text.includes('备份'), '须说明由用户手动删除，不引入备份机制');
  assert.ok(!/创建 Wiki|创建 wiki/.test(text.replace('才创建，帮助与任务开始不创建', '')), '除「首次确认才创建」说明外，不得含创建 Wiki 指示');
  // 4.0.0：库目录名唯一，模板不再出现旧目录名
  assert.ok(!text.includes('.project-self-memory'), '模板不得再引用已废弃的旧目录名');
});

test('渲染确定性：同输入同字节，与文件系统无关', () => {
  // Given 连续调用两次渲染；同时验证输出只含 LF 换行（写盘前契约）
  const a = renderLibraryReadme();
  const b = renderLibraryReadme();

  // Then 两次渲染字节一致，且不含 CR（避免写盘时平台差异）
  assert.equal(a, b);
  assert.ok(!a.includes('\r'), '模板输出须为纯 LF 换行');
});
