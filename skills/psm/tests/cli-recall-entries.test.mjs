// CLI recall 的双入口契约回归（召回迁移工单）。
//
// 背景：单文件产物 runtime-dist/psm-cli.js 是实际交付面（npm 包、项目副本、
// 已安装副本都跑它），源码入口 scripts/memory.mjs 是维护面。两者必须共用同一份
// 召回实现；产物一旦漏接召回链路（曾出现过：产物里根本没有 recall），错误只在
// 交付面暴露，维护面的全量用例却全绿。
//
// 因此本文件把 recall 的核心契约在两个入口上各验一遍：
//   - cli-recall.test.mjs 保留源码入口的全量用例（不改动）；
//   - 本文件只挑核心契约点，两个入口同跑，产物漂移当场暴露。
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// 选址感知夹具（工单 14）：库文件与固定 Wiki 根跟随统一选址。
import { dataMemory, dataConfig, wikiBase } from './helpers/data-base.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

/** 两个交付面：源码入口与单文件产物。 */
const CLI_ENTRIES = [
  { label: '源码入口 scripts/memory.mjs', cli: path.resolve(here, '../scripts/memory.mjs') },
  { label: '单文件产物 runtime-dist/psm-cli.js', cli: path.resolve(here, '../runtime-dist/psm-cli.js') },
];

/**
 * 为一个入口搭好调用夹具。
 * @param {string} cli 入口文件路径
 */
function harness(cli) {
  const tempRoots = new Set();
  const temp = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'psm-recall-entries-'));
    tempRoots.add(root);
    return root;
  };
  const cleanup = () => {
    for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true });
    tempRoots.clear();
  };
  const env = { ...process.env, PSM_QUIET: '1' };
  const run = (root, ...argv) => execFileSync(process.execPath, [cli, '--project-root', root, ...argv], { encoding: 'utf8', env });
  const json = (root, command, ...argv) => JSON.parse(run(root, command, '--json', ...argv));
  const fail = (root, ...argv) => {
    const result = spawnSync(process.execPath, [cli, '--project-root', root, ...argv], { encoding: 'utf8', env });
    assert.equal(result.status, 1, `应退出 1：${result.stdout}${result.stderr}`);
    return String(result.stderr || result.stdout);
  };
  const store = (next = '0001') => `<!-- <psm-store version="1" next_id="${next}" group_dimension="" /> -->\n`;
  const record = (id, content) => `<!-- <psm id="${id}" type="fact" status="active" positive="0" negative="0" created_at="2026-08-05T00:00:00Z" last_scored_at="" /> -->\n${content}\n`;
  const init = (root, values = {}) => {
    run(root, 'init', '--no-gitignore');
    const lines = fs.readFileSync(dataConfig(root), 'utf8').split(/\r?\n/);
    for (const [key, value] of Object.entries(values)) {
      const index = lines.findIndex((line) => new RegExp(`^${key}:`).test(line));
      if (index >= 0) lines[index] = `${key}: ${value}`;
      else lines.push(`${key}: ${value}`);
    }
    fs.writeFileSync(dataConfig(root), lines.join('\n'));
  };
  /** 有效库 + 一条相关短记忆 + 固定根 Wiki（索引 + 两页）。 */
  const fixture = (root) => {
    init(root, { auto_load: 'true' });
    fs.writeFileSync(dataMemory(root), store('0002') + record('0001', 'RECALL_SENTINEL_A 部署前先跑 smoke test'));
    const wiki = wikiBase(root);
    fs.mkdirSync(wiki, { recursive: true });
    fs.writeFileSync(path.join(wiki, 'index.md'),
      '# 项目 Wiki 索引\n\n- [部署 runbook](deploy-runbook.md) — 发布前检查单\n- [回滚步骤](rollback.md) — 紧急恢复\n');
    fs.writeFileSync(path.join(wiki, 'deploy-runbook.md'), '# 部署 runbook\n\n1. 停流量\n2. 交换产物\n');
    fs.writeFileSync(path.join(wiki, 'rollback.md'), '# 回滚步骤\n\n1. 恢复备份\n');
  };
  return { temp, cleanup, run, json, fail, init, fixture, store, record };
}

for (const entry of CLI_ENTRIES) {
  const h = harness(entry.cli);

  /**
   * Given：有效库，任务正文经 `--` 哨兵安全传入（正文含开关样词）
   * When：`recall --json -- <query>` 执行只读召回
   * Then：stdout 为纯 JSON；memoryContext 含相关短记忆；相关命中时零命中回退不触发
   * 防回归：入口漏接召回链路（无 recall 命令 / 非 JSON 输出），或正文被当选项解析
   */
  test(`recall 在${entry.label}上交付纯 JSON 与相关短记忆`, (t) => {
    t.after(h.cleanup);
    const root = h.temp();
    h.fixture(root);
    const out = h.run(root, 'recall', '--json', '--', '-g --setup 部署前 smoke');
    assert.doesNotMatch(out, /^PSM_/m, 'stdout 只能是纯 JSON');
    const payload = JSON.parse(out);
    assert.match(payload.memoryContext, /RECALL_SENTINEL_A/);
    assert.equal(payload.selectionAudit.mode, 'relevant');
    assert.equal(payload.library.state, 'valid');
    assert.deepEqual(payload.wiki.candidates, [], '相关命中时零命中回退不触发');
  });

  /**
   * Given：有效库但查询与短记忆零相关
   * When：`recall --json -- <query>` 完成相关召回
   * Then：wiki.candidates 至多 3 条，每条只有 label 与 link，无正文与真实路径；
   *       相关候选居首
   * 防回归：产物里零命中回退缺失，候选为空或把页正文塞进主输出
   */
  test(`零命中回退在${entry.label}上最多给三条无正文候选`, (t) => {
    t.after(h.cleanup);
    const root = h.temp();
    h.fixture(root);
    const payload = h.json(root, 'recall', '--', '发布检查单');
    assert.equal(payload.memoryContext, '');
    assert.ok(payload.wiki.candidates.length > 0, '零命中应回退到固定根索引');
    assert.ok(payload.wiki.candidates.length <= 3, '候选不得超过 3 条');
    for (const item of payload.wiki.candidates) {
      assert.ok(item.label && typeof item.label === 'string');
      assert.ok(item.link && typeof item.link === 'string');
      assert.ok(!('content' in item), '候选不携带正文');
      assert.ok(!('realTarget' in item), '候选不携带真实路径');
    }
    assert.equal(payload.wiki.candidates[0].link, 'deploy-runbook.md', '相关候选居首');
  });

  /**
   * Given：第一次 recall 返回 Wiki 候选
   * When：同 query 再次调用 recall 并带 `--wiki-page <link>` 读页
   * Then：重跑同一 selection 校验成员资格后交付该页正文；executionAuthorized 恒 false
   * 防回归：产物里读页链路缺失，或交付了执行授权
   */
  test(`读页在${entry.label}上重跑同一 selection 并拒绝执行授权`, (t) => {
    t.after(h.cleanup);
    const root = h.temp();
    h.fixture(root);
    const query = '发布检查单';
    const first = h.json(root, 'recall', '--', query);
    const link = first.wiki.candidates[0].link;
    const page = h.json(root, 'recall', '--wiki-page', link, '--', query);
    assert.equal(page.status, 'read');
    assert.equal(page.path, link);
    assert.match(page.content, /部署 runbook/);
    assert.equal(page.executionAuthorized, false, '历史步骤不构成执行授权');
  });

  /**
   * Given：`--wiki-page` 给出的链接不在本轮候选内
   * When：请求读取
   * Then：拒绝（stale-candidate），不按路径越权直读固定根内页
   * 防回归：--wiki-page 变成任意路径读取入口
   */
  test(`非候选链接在${entry.label}上被拒绝读页`, (t) => {
    t.after(h.cleanup);
    const root = h.temp();
    h.fixture(root);
    h.json(root, 'recall', '--', '发布检查单');
    const message = h.fail(root, 'recall', '--json', '--wiki-page', 'rollback.md', '--', '发布检查单');
    assert.match(message, /stale-candidate|候选/);
  });

  /**
   * Given：`--no-load` 任务
   * When：`recall --json --no-load -- <query>`
   * Then：跳过库探测与自动召回：memoryContext 为空、wiki.skipped 为 true、无候选；缺库不建库
   * 防回归：recall 顺带建库，或对 --no-load 仍做 Wiki 工作
   */
  test(`--no-load 在${entry.label}上不建库也不交付`, (t) => {
    t.after(h.cleanup);
    const root = h.temp();
    const payload = h.json(root, 'recall', '--no-load', '--', '任意任务');
    assert.equal(payload.memoryContext, '');
    assert.equal(payload.wiki.skipped, true);
    assert.deepEqual(payload.wiki.candidates, []);
    assert.equal(payload.library, null);
    assert.equal(fs.existsSync(path.join(root, '.psm')), false, '不得顺带建库');
    assert.equal(fs.existsSync(path.join(root, '.project-self-memory')), false);
  });

  /**
   * Given：缺库项目（目录不存在）
   * When：`recall --json -- <query>`
   * Then：如实报告 library state missing，memoryContext 空，不建任何文件
   * 防回归：recall 把检查变成 init
   */
  test(`缺库时${entry.label}如实报告且零写入`, (t) => {
    t.after(h.cleanup);
    const root = h.temp();
    const payload = h.json(root, 'recall', '--', '查询');
    assert.equal(payload.library.state, 'missing');
    assert.equal(payload.memoryContext, '');
    assert.deepEqual(payload.wiki.candidates, []);
    assert.equal(fs.readdirSync(root).length, 0, '零文件写入');
  });

  /**
   * Given：任务正文本身包含 `--project-root` 样词
   * When：正文经 `--` 哨兵传入
   * Then：哨兵后正文恒为 query 的一部分，绝不改变项目根解析
   * 防回归：全局 opt 扫描把哨兵后的旗标样词当成真选项
   */
  test(`哨兵后的旗标样词在${entry.label}上不被当选项`, (t) => {
    t.after(h.cleanup);
    const root = h.temp();
    h.fixture(root);
    const payload = h.json(root, 'recall', '--', '检查 --project-root E:/elsewhere 部署');
    assert.match(payload.query, /--project-root/);
    assert.equal(payload.library.state, 'valid');
    assert.match(payload.memoryContext, /RECALL_SENTINEL_A/);
  });

  /**
   * Given：短判断直达链接指向固定根内的页，该页带有取代记录
   * When：`recall --json --wiki-need major-change -- <query>`
   * Then：交付索引线索并保留取代记录线索；正文仍不随候选交付
   * 防回归：产物丢失 major-change 语义（取代线索被吞）
   */
  test(`major-change 语义在${entry.label}上保留索引与取代线索`, (t) => {
    t.after(h.cleanup);
    const root = h.temp();
    h.init(root, { auto_load: 'true' });
    fs.writeFileSync(dataMemory(root), h.store('0002')
      + h.record('0001', 'SSH 排查见 [SSH 排查步骤](wiki/runbook-ssh.md)。'));
    const wiki = wikiBase(root);
    fs.mkdirSync(wiki, { recursive: true });
    fs.writeFileSync(path.join(wiki, 'runbook-ssh.md'),
      '# SSH 排查\n\n1. ssh -v\n\n> 已被 [新版排查](runbook-ssh-v2.md) 取代。\n');
    fs.writeFileSync(path.join(wiki, 'runbook-ssh-v2.md'), '# SSH 排查 v2\n');
    fs.writeFileSync(path.join(wiki, 'index.md'), '# 索引\n- [SSH 排查步骤](runbook-ssh.md)\n');

    const payload = h.json(root, 'recall', '--wiki-need', 'major-change', '--', 'SSH');
    assert.equal(payload.wiki.need, 'major-change');
    assert.ok(payload.wiki.index && payload.wiki.index.length >= 1, 'major-change 仍交付索引线索');
    assert.ok(payload.wiki.supersession, '取代记录线索保留');
    for (const item of payload.wiki.candidates) assert.ok(!('content' in item), '候选不携带正文');
  });
}
