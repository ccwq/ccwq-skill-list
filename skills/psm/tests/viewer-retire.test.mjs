// 工单10 切片2：新版查看器退役暂存入口（spec §0「保留能力」、§6.1）。
//
// 契约：新版查看器不再显示暂存区面板；/api/cache/:id/apply、/api/cache/:id/discard、
// /api/cache/prune 三条写路由不再落库/标记/清理——POST 一律 410 明确退役报停，
// 不写入 cache.jsonl、不写 memory.md/evidence.jsonl、不动备份。快照 cache 节
// 保留只读复核（pending 分组 + stale 派生 + current 对照），正式记忆、标签、
// 检索、评分、证据及记录 PATCH 等查看器其他功能不受影响。
//
// 防回归：退役必须先于安检深读与任何锁获取；旧候选文件逐字节锁定。

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { dataBase } from './helpers/data-base.mjs';
import { normaliseEntry, payloadFingerprint } from '../scripts/memory-cache.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.resolve(here, '../scripts/memory.mjs');

const runCli = (root, ...argv) => execFileSync(process.execPath, [cli, '--project-root', root, ...argv], { encoding: 'utf8', env: { ...process.env, PSM_QUIET: '1' } });
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'psm-viewer-retire-'));
const cacheFile = (root) => path.join(dataBase(root), 'cache.jsonl');
const memory = (root) => path.join(dataBase(root), 'memory.md');

/** 记录行夹具（与 viewer-server.test 同构）。 */
const record = (id, content, status = 'active') => `<!-- <psm id="${id}" type="fact" status="${status}" positive="0" negative="0" created_at="2026-08-05T00:00:00Z" last_scored_at="" /> -->\n${content}\n`;
const store = (next = '0002') => `<!-- <psm-store version="1" next_id="${next}" group_dimension="" /> -->\n`;

function project(files) {
  const root = temp();
  runCli(root, 'init');
  if (files) fs.writeFileSync(memory(root), files);
  return root;
}

/** 种子一条合法旧库形态候选（绕过已退役的 cache add）。 */
function seedCandidate(root, entry) {
  const full = {
    target_refid: null, target_record_version: null, base_content: null,
    payload: null, evidence: {}, source: 'seed', created_at: '2026-09-01T00:00:00Z',
    processed_at: null, status: 'pending', ...entry,
  };
  const id = payloadFingerprint(entry.payload ?? {}) + entry.type + (entry.source ?? 'seed');
  const line = normaliseEntry({
    ...full,
    event_id: entry.event_id ?? createHash('sha256').update(id, 'utf8').digest('hex').slice(0, 32),
  });
  fs.appendFileSync(cacheFile(root), JSON.stringify(line) + '\n');
  return line;
}

/** 库目录逐文件 SHA-256（含备份目录），证明退役路径零字节触碰。 */
function libraryHashes(root) {
  const base = dataBase(root);
  const out = new Map();
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      const st = fs.lstatSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) out.set(path.relative(base, p).replaceAll('\\', '/'), fs.readFileSync(p).toString('hex'));
    }
  };
  walk(base);
  return out;
}

async function startViewer(root) {
  const child = spawn(process.execPath, [cli, '--project-root', root, 'preview', '--no-open'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PSM_VIEWER_OPEN: '' },
  });
  const url = await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(Error(`启动超时: ${out}`)), 15000);
    child.stdout.on('data', (chunk) => {
      out += chunk;
      const match = out.match(/PSM_VIEWER_URL: (\S+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    child.stderr.on('data', (chunk) => { out += chunk; });
    child.on('exit', (code) => { clearTimeout(timer); reject(Error(`提前退出 code=${code}: ${out}`)); });
  });
  const parsed = new URL(url);
  return {
    child, base: `http://127.0.0.1:${parsed.port}`, token: parsed.hash.replace('#token=', ''),
    stop: () => new Promise((resolve) => { child.on('exit', resolve); child.kill(); }),
  };
}

async function api(viewer, pathname, { method = 'GET', token = viewer.token, body, headers = {} } = {}) {
  const res = await fetch(viewer.base + pathname, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch { /* 非 JSON 响应留 null */ }
  return { status: res.status, body: data };
}

const snapshot = async (viewer) => (await api(viewer, '/api/snapshot')).body;
/** 页面 HTML（同一进程内服务，直 fetch 根路径）。 */
const pageHtml = async (viewer) => await (await fetch(`${viewer.base}/?token=${viewer.token}`)).text();

test('viewer staging entry is retired', async (t) => {

  await t.test('页面不再渲染暂存区面板与按钮', async () => {
    /**
     * Given：含 pending 旧候选的旧库项目，新版查看器已启动
     * When：抓取查看器页面 HTML
     * Then：无 cache-btn/cache-panel/cache-badge 等暂存区 UI（含移动端样式）；
     *       记录列表、编辑器等正式功能入口仍在
     * 背景：spec §6.1「新版查看器不再显示暂存区」；正式记忆等其余功能保留
     */
    const root = project(store('0002') + record('0001', '正式记录保留'));
    seedCandidate(root, { type: 'add', payload: { content: '旧候选仍可复核', record_type: 'fact', group: null } });
    const viewer = await startViewer(root);
    try {
      const html = await pageHtml(viewer);
      assert.doesNotMatch(html, /cache-btn|cache-panel|cache-badge|暂存区/);
      assert.match(html, /重新加载|记录/, '正式查看功能入口仍在');
    } finally { await viewer.stop(); }
  });

    await t.test('默认快照不读旧候选：cache 节恒空，点名复核走显式 CLI', async () => {
    /**
     * Given：一条 add 候选 + 一条已失效（目标被改）的 update 候选
     * When：GET /api/snapshot；随后 CLI cache list / cache show
     * Then：快照 cache 节恒 {count:0, groups:[]}（spec §6.5 默认不读旧候选）；
     *       CLI 只读复核返回 count=2 与 stale 派生；退役 POST 仍 410
     * 背景：合入阻断1——查看器页面每次加载都请求 snapshot，快照读候选等于
     *       未经点名的复核；点名复核的呈现面是显式 CLI
     */
    const root = project(store('0002') + record('0001', '复核基准正文'));
    seedCandidate(root, { type: 'add', payload: { content: '新候选待复核', record_type: 'fact', group: null } });
    const viewerA = await startViewer(root);
    let targetVersion;
    try { targetVersion = (await snapshot(viewerA)).records.find((r) => r.id === '0001').record_version; } finally { await viewerA.stop(); }
    seedCandidate(root, {
      type: 'update', target_refid: '0001', target_record_version: targetVersion,
      base_content: '复核基准正文',
      payload: { content: '过期修订待复核', record_type: null, group: null },
    });
    fs.writeFileSync(memory(root), store('0002') + record('0001', '外部改动后的现状'));
    const viewer = await startViewer(root);
    try {
      const snap = await snapshot(viewer);
      assert.deepEqual(snap.cache, { count: 0, groups: [] }, '默认快照不呈现旧候选');
      // 点名复核走显式 CLI：count 与 stale 派生照旧
      const listed = JSON.parse(runCli(root, 'cache', 'list'));
      assert.equal(listed.count, 2);
      const kinds = Object.groupBy(listed.groups, (g) => g.kind);
      assert.deepEqual(Object.keys(kinds).sort(), ['new', 'stale']);
      assert.equal(kinds.stale[0].current.exists, true);
      assert.equal(kinds.stale[0].current.content, '外部改动后的现状');
    } finally { await viewer.stop(); }
  });

  await t.test('apply/discard/prune 三条写路由一律 410 退役报停，零副作用', async () => {
    /**
     * Given：含 pending 旧候选的库，查看器已启动
     * When：POST apply（带与不带 content）、POST discard、POST prune（带/不带 older_than_days）
     * Then：全部 410 STAGING_RETIRED，报停文案指向收尾确认与只读复核；
     *       cache.jsonl 逐字节不变、memory.md 不变、无备份目录新增
     * 背景：spec §6.3 暂存移除——退役明确失败，不转换成直接写入；§6.5 不标记不删除
     */
    const root = project(store('0002') + record('0001', '退役守卫记录'));
    const entry = seedCandidate(root, {
      type: 'update', target_refid: '0001',
      target_record_version: (await (async () => {
        const viewer = await startViewer(root);
        try { return (await snapshot(viewer)).records.find((r) => r.id === '0001').record_version; } finally { await viewer.stop(); }
      })()),
      base_content: '退役守卫记录',
      payload: { content: '守卫候选', record_type: null, group: null },
    });
    const viewer = await startViewer(root);
    try {
      const rev = (await snapshot(viewer)).store_revision;
      const routes = [
        [`/api/cache/${entry.event_id}/apply`, {}],
        [`/api/cache/${entry.event_id}/apply`, { store_revision: rev, content: '绕道落库' }],
        [`/api/cache/${entry.event_id}/discard`, { store_revision: rev }],
        ['/api/cache/prune', { store_revision: rev }],
        ['/api/cache/prune', { store_revision: rev, older_than_days: 365 }],
      ];
      const before = libraryHashes(root);
      for (const [pathname, body] of routes) {
        const r = await api(viewer, pathname, { method: 'POST', body });
        assert.equal(r.status, 410, `${pathname} 应 410`);
        assert.equal(r.body.error, 'STAGING_RETIRED', `${pathname} 应报 STAGING_RETIRED`);
        assert.match(r.body.message, /退役/);
        assert.match(r.body.message, /收尾确认|复核/);
      }
      const after = libraryHashes(root);
      assert.deepEqual([...after.keys()], [...before.keys()], '无文件新增或删除');
      for (const [rel, hex] of after) assert.equal(hex, before.get(rel), `${rel} 字节不变`);
    } finally { await viewer.stop(); }
  });

  await t.test('410 先于安检深读与锁获取：坏请求同样退役报停，不读写锁文件', async () => {
    /**
     * Given：查看器已启动，外部预持 cache.lock
     * When：对已退役路由发坏请求（缺 store_revision / 未知字段 / 跨 Origin）
     * Then：全部 410（不是 400/403/503）——退役判定优先于安检链深读与锁获取；
     *       cache.lock 文件保持外部内容不变
     * 背景：退役语义单一，避免「锁忙」误导用户以为流程还在
     */
    const root = project(store('0002') + record('0001', '安检顺序记录'));
    const entry = seedCandidate(root, { type: 'add', payload: { content: '安检候选', record_type: 'fact', group: null } });
    const viewer = await startViewer(root);
    const lockFile = path.join(dataBase(root), 'cache.lock');
    const externalLock = JSON.stringify({ pid: process.pid, held_by: 'external-test' });
    fs.writeFileSync(lockFile, externalLock);
    try {
      for (const [pathname, body, headers] of [
        [`/api/cache/${entry.event_id}/apply`, {}, undefined],
        [`/api/cache/${entry.event_id}/apply`, { store_revision: 'x', weight: 9 }, undefined],
        ['/api/cache/prune', { store_revision: 'x', content: 'y' }, undefined],
        [`/api/cache/${entry.event_id}/discard`, { store_revision: 'x' }, { Origin: 'http://evil.example' }],
      ]) {
        const r = await api(viewer, pathname, { method: 'POST', body, headers });
        assert.equal(r.status, 410, `${pathname} 坏请求也应 410`);
        assert.equal(r.body.error, 'STAGING_RETIRED');
      }
      assert.equal(fs.readFileSync(lockFile, 'utf8'), externalLock, '外部锁内容不变');
    } finally {
      fs.unlinkSync(lockFile);
      await viewer.stop();
    }
  });

  await t.test('正式功能不受退役影响：记录 PATCH 与快照记录投影仍工作', async () => {
    /**
     * Given：含一条正式记录的库
     * When：PATCH /api/records/0001 改正文；再读快照
     * Then：200，磁盘 memory.md 出现新正文，快照 records 正常投影
     * 背景：spec §0 保留能力——正式记忆、评分、证据等查看器功能照旧
     */
    const root = project(store('0002') + record('0001', 'PATCH 前正文'));
    const viewer = await startViewer(root);
    try {
      const rev = (await snapshot(viewer)).store_revision;
      const patched = await api(viewer, '/api/records/0001', { method: 'PATCH', body: { store_revision: rev, content: 'PATCH 后正文', type: 'fact', status: 'active' } });
      assert.equal(patched.status, 200);
      assert.match(fs.readFileSync(memory(root), 'utf8'), /PATCH 后正文/);
      const snap = await snapshot(viewer);
      assert.equal(snap.records.find((r) => r.id === '0001').content, 'PATCH 后正文');
    } finally { await viewer.stop(); }
  });
});
