import test from 'node:test';
import assert from 'node:assert/strict';
import { renderLibraryReadme } from '../scripts/readme-template.mjs';

// 工单 14 README 模板切片窄测试：只测纯渲染函数（零 fs、零接线）。
// 实际 README 写入只在后续确认接入发生；模板不创建 Wiki、不变更 .gitignore。

test('新库模板：预览命令用 psm-cli.js preview 并解释占位，不含旧查看器命令', () => {
  // Given 选址为新槽位 .psm 的渲染上下文
  // When 渲染库内 README
  const text = renderLibraryReadme({ slot: 'new', hasLegacyViewer: false });

  // Then 预览命令是随包 CLI 的 preview 形式，且解释了 <psm-skill-dir> 占位
  assert.ok(text.includes('node <psm-skill-dir>/runtime-dist/psm-cli.js preview'), '须含随包 CLI preview 命令');
  assert.ok(text.includes('<psm-skill-dir>') && text.includes('psm 技能安装目录'), '须解释 <psm-skill-dir> 占位含义');
  // 不出现旧查看器命令（新库不部署、不引用旧脚本）
  assert.ok(!text.includes('view-memoery.js'), '新库模板不得引用旧查看器');
});

test('旧库且已有可信旧查看器：预览命令用旧脚本，且注明不部署不接管', () => {
  // Given 选址为旧槽位、调用层已确认存在可信旧查看器
  const text = renderLibraryReadme({ slot: 'legacy', hasLegacyViewer: true });

  // Then 预览命令是旧脚本路径形式（历史拼写原样保留），并注明旧脚本地位
  assert.ok(text.includes('node .project-self-memory/view-memoery.js'), '须含旧查看器命令（view-memoery.js 历史拼写）');
  assert.ok(/不部署|不升级|不接管|自行运行/.test(text), '须注明旧脚本不部署、不当新版查看器');
});

test('旧库但无可信旧脚本：预览命令回到随包 CLI preview', () => {
  // Given 选址为旧槽位，但项目内没有可信旧查看器文件
  const text = renderLibraryReadme({ slot: 'legacy', hasLegacyViewer: false });

  // Then 预览命令与无旧脚本场景一致：随包 CLI preview + 占位解释
  assert.ok(text.includes('node <psm-skill-dir>/runtime-dist/psm-cli.js preview'));
  assert.ok(!text.includes('view-memoery.js'), '无旧脚本时不得引用旧查看器命令');
});

test('模板必备条款齐全：关闭/移除/卸载保留/备份后手动删除/不建 Wiki', () => {
  // Given 任一槽位的渲染结果
  const text = renderLibraryReadme({ slot: 'legacy', hasLegacyViewer: true });

  // Then 派发与规格 §3.6 要求的说明条款逐一在场
  assert.ok(text.includes('--no-load'), '须说明单次关闭');
  assert.ok(text.includes('--no-load-session'), '须说明会话级关闭');
  assert.ok(text.includes('AGENTS.md'), '须说明移除项目触发规则');
  assert.ok(text.includes('卸载') && /保留|不删除/.test(text), '须说明卸载保留数据');
  assert.ok(text.includes('备份') && text.includes('手动删除'), '须说明备份后手动删除');
  assert.ok(!/创建 Wiki|创建 wiki/.test(text.replace('才创建，帮助与任务开始不创建', '')), '除「首次确认才创建」说明外，不得含创建 Wiki 指示');
});

test('渲染确定性：同输入同字节，与文件系统无关', () => {
  // Given 相同渲染上下文调用两次；同时验证输出只含 LF 换行（写盘前契约）
  const a = renderLibraryReadme({ slot: 'new', hasLegacyViewer: false });
  const b = renderLibraryReadme({ slot: 'new', hasLegacyViewer: false });

  // Then 两次渲染字节一致，且不含 CR（避免写盘时平台差异）
  assert.equal(a, b);
  assert.ok(!a.includes('\r'), '模板输出须为纯 LF 换行');
  // 纯函数零 fs：同一进程内无任何隐式状态变化（输出不随调用次数漂移）
  const c = renderLibraryReadme({ slot: 'legacy', hasLegacyViewer: true });
  const d = renderLibraryReadme({ slot: 'legacy', hasLegacyViewer: true });
  assert.equal(c, d);
});
