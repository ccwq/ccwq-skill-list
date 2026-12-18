import test from 'node:test';
import assert from 'node:assert/strict';
import { planWikiPreview, createWikiConfirmHandle, applyConfirmedWikiWrites } from '../scripts/wiki-confirm.mjs';

/**
 * Given：收尾预览只提交一页 Wiki 候选（工单 09：独立 wiki-confirm.mjs 模块，
 *       planWikiPreview 产出 kind 'wiki' 条目，复用 07 勾选信封与 handle 语义），
 *       没有任何短判断候选
 * When：宿主只勾选该 Wiki 条目并 applyConfirmedWikiWrites；
 *       Wiki IO 为注入 mock（applyWikiPage 写页正文，verifyWikiPage 写后校验），
 *       不经 CLI 子命令、不改 runtime
 * Then：注入 IO 恰收到一次 applyWikiPage（携带页面路径与正文）与一次
 *       verifyWikiPage；条目状态 written；全程无短判断写入通道
 * 防回归：Wiki 条目被误走短判断 add/revise 写错目标，或未校验就报 written
 */
test('checking only a wiki page writes the selected page via injected wiki IO, never a short judgment', async () => {
  // Given：只有一页 Wiki 候选（path + content + evidence，预览列明索引更新授权位）
  const plan = planWikiPreview({
    pages: [{
      path: 'wiki/ssh-runbook.md',
      content: '# SSH 排查\n\n适用环境：生产 Linux。',
      evidence: '任务实测：新增排查页',
    }],
  });
  // Then：预览恰一条 kind 'wiki' 条目
  assert.equal(plan.items.length, 1, '只应有一条预览条目');
  const wikiItem = plan.items[0];
  assert.equal(wikiItem.kind, 'wiki', '条目 kind 应为 wiki');

  // When：只勾选该页；注入 Wiki IO 记录全部调用（无任何短判断写入通道）
  const calls = [];
  const io = {
    applyWikiPage: (page) => { calls.push(['applyWikiPage', page]); return { ok: true }; },
    verifyWikiPage: (page) => { calls.push(['verifyWikiPage', page]); return { ok: true, body: true, index: true }; },
  };
  const handle = createWikiConfirmHandle(plan);
  // 宿主实际收到的预览条目内嵌 confirm_token（与 07 savePreview.items 同契约）。
  const wikiEnvelope = handle.items[0];
  assert.equal(wikiEnvelope.kind, 'wiki');
  const result = await applyConfirmedWikiWrites(handle, io, { confirmed: [wikiEnvelope] });

  // Then：写后校验通过才 written；applyWikiPage 恰一次且带路径+正文
  assert.equal(result.items[0].status, 'written', `Wiki 条目应写入：${JSON.stringify(result.items)}`);
  const applies = calls.filter((c) => c[0] === 'applyWikiPage');
  assert.equal(applies.length, 1, `应恰有一次 applyWikiPage，实际：${JSON.stringify(calls)}`);
  assert.equal(applies[0][1].path, 'wiki/ssh-runbook.md', '应携带页面路径');
  assert.ok(String(applies[0][1].content).includes('SSH 排查'), '应携带页面正文');
  const verifies = calls.filter((c) => c[0] === 'verifyWikiPage');
  assert.equal(verifies.length, 1, '写入后应恰好校验一次（Wiki-first verified before links）');
});

/**
 * Given：同轮预览含一页 Wiki，applyWikiPage 成功但 verifyWikiPage 首轮报索引失败
 *       （正文 ok、index false——故障注入：正文成功、索引失败）
 * When：首轮确认 → 分项结果；宿主修复索引后同轮用原信封重试
 * Then：首轮报 partial-failure（不是 failed、不是 written），分项 detail 说明
 *       正文已写、索引未过；重试先查现场（verify 仍索引未过 → 不误报
 *       already-done），重试只补索引（applyWikiPage 不重写正文，verify 通过后
 *       报 written）
 * 防回归：索引失败被误报整体失败掩盖正文已写，或重试整页重写造成覆盖
 */
test('index-verify failure reports partial-failure and in-round retry completes only the authorized index', async () => {
  // Given：一页 Wiki，注入 IO：首轮 apply 成功，verify 首轮索引失败、之后通过；
  //        applyWikiPage 记录每次正文写入与其 retryIndexOnly 标记
  const plan = planWikiPreview({
    pages: [{ path: 'wiki/net.md', content: '# 网络', evidence: '实测' }],
  });
  const handle = createWikiConfirmHandle(plan);
  const envelope = handle.items[0];

  let verifyIndexOk = false;
  const applyBodies = [];
  const io = {
    applyWikiPage: (page) => { applyBodies.push({ path: page.path, content: page.content, retryIndexOnly: page.retryIndexOnly === true }); return { ok: true }; },
    verifyWikiPage: () => ({ ok: true, body: true, index: verifyIndexOk }),
  };

  // When：首轮确认（索引失败注入生效）
  const first = await applyConfirmedWikiWrites(handle, io, { confirmed: [envelope] });
  // Then：分项报告 partial-failure，正文成功与索引失败分开说明
  const firstRow = first.items.find((r) => r.key === envelope.key);
  assert.equal(firstRow.status, 'partial-failure', `首轮应报部分失败：${JSON.stringify(first.items)}`);
  assert.ok(String(firstRow.detail).includes('索引'), 'detail 应说明索引未完成');
  assert.equal(first.counts['partial-failure'], 1);
  assert.equal(first.counts.written, 0);

  // When：宿主修复索引（verify 通过），同轮原信封重试
  verifyIndexOk = true;
  const second = await applyConfirmedWikiWrites(handle, io, { confirmed: [envelope] });
  // Then：重试复核后补索引并 written；正文完整重写只发生首轮一次，
  //       重试调用必须带 retryIndexOnly 标记（只补索引，不重写正文）
  const secondRow = second.items.find((r) => r.key === envelope.key);
  assert.equal(secondRow.status, 'written', `重试应补索引后完成：${JSON.stringify(second.items)}`);
  assert.equal(applyBodies.filter((b) => !b.retryIndexOnly).length, 1, `正文重写只应首轮一次，实际：${JSON.stringify(applyBodies)}`);
  assert.equal(applyBodies[1].retryIndexOnly, true, '重试调用应带 retryIndexOnly 标记');
  assert.equal(second.counts['partial-failure'], 0, '重试完成项不再累计部分失败');
});
