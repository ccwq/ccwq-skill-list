#!/usr/bin/env node
/**
 * PSM CLI 核心实现（源码维护版）。
 *
 * 本文件只导出 createCli 工厂：所有依赖（Node 内建模块、同目录存储模块、
 * 查看器服务与页面、发行信息）都由调用方显式注入，因此同一份业务实现既能
 * 被源码入口 scripts/memory.mjs 直接使用，也能被单文件产物 runtime-dist/psm-cli.js
 * 内联打包，不产生第二套存储逻辑。
 *
 * 交付形态与契约见 references/cli-contract.md。
 */
export function createCli(deps) {
  // Node 内建模块。
  const { fs, path, crypto, process, http } = deps;
  // 统一选址（spec §2.1 / 工单 14，用户确认口径）：已有 .project-self-memory/
  // 就沿用（含空目录——空是所选库的缺库状态，归 §2 状态表，不是改选理由）；
  // 没有旧目录才选 .psm/；两者并存用旧并报告；旧路径异常固定诊断目标为旧路径、
  // 不回退 .psm。选址器由调用方注入（scripts/data-root.mjs），核心零 import
  // 可被单文件打包；缺省用内置只读实现，保证独立调用方行为一致。
  const selectDataRoot = deps.selectDataRoot || builtinSelectDataRoot;
  // 同目录存储模块（命名空间直传，便于 preview 复用同一套核心）。
  const { store, lock, ledger, tags, cache } = deps;
  // 查看器服务与页面：preview 直接复用，不另造一套读写核心。
  const { server, page } = deps;
  // 发行信息：已知官方产物哈希与版本。
  const { release } = deps;
  // 运行形态：bundle 表示当前进程跑的是单文件产物。
  const { bundle, selfPath } = deps;
  // 任务召回 selection（recall 命令）：与 MemorySession 同一份语义。缺省由
  // 调用方注入 memory-retrieval / wiki-recall / memory-tokenizer 的组合，源码
  // 入口与单文件产物各自接线，保证 CLI 召回不出现第二套排序或边界实现。
  const {
    selectMemoryContext, parseStructuredStore, compileQuery,
    extractWikiLink, resolveWikiLink, locateWikiIndex, buildWikiRecall,
  } = deps.recall || {};
  // 显式 Wiki 写入（wiki save 命令）：提案绑定与落盘 IO 由调用方注入，
  // 核心零 import，源码入口与单文件产物共用同一份实现。
  const { createWikiSave } = deps.wikiSave || {};
  // 存储模块的具体导出：与源码入口的 import 列表一一对应。
  const {
    appendEvent, initializeLedger, inspectLedger, migrateLegacyScores,
    projectEvents, projectRecord, readLedger, recordVersion, validateLedger,
  } = ledger;
  const {
    GROUP_KEYS, RECORD_KEYS, STATUS, STORE_KEYS, TYPE_LABEL, TYPES,
    assertContentContract, canonicalId, contentContractErrors, escapeXml, issue,
    parseStore, serialize, timestamp, validateModel, writeErrors,
  } = store;
  const { acquireLockSync, acquireMemoryLockSync, atomicReplace, backupMemoryFile } = lock;
  const { loadTagTaxonomy, normaliseTaxonomy, tagRecords, suggestTaxonomy } = tags;
  const {
    AUTOMATIC_EVIDENCE_KINDS, CACHE_OPS, CACHE_VERSION, PENDING_WARNING_THRESHOLD,
    cacheEventId, cachePaths, deriveStale, groupEntries, normaliseEntry,
    normaliseEvidence, payloadFingerprint, readCache, writeCache,
  } = cache;

  // 参数解析状态：由 run(argv) 每次调用重置。
  let raw = [];
  let args = [];
  let opt = () => null;
  let has = () => false;
  // recall 会话内最近一次 query：needCandidates 的索引排名复用（单命令单进程，
  // 不跨调用缓存成员资格——成员资格每次由 runRecallSelection 全量重算）。
  let lastQuery = '';

  const CONFIG_DEFAULT = {
    version: 1, auto_load: true, auto_save: true, auto_rate: true,
    load_mode: 'relevant', max_context_tokens: 4096, max_records: 24,
    min_confidence: 0, min_utility: 0, min_freshness: 0,
  };
  const die = (message) => { console.error(`PSM_ERROR: ${message}`); process.exit(1); };
  const json = (data) => console.log(JSON.stringify(data, null, 2));
  /**
   * 运行时绑定：单文件产物落在某项目的库目录内时（.project-self-memory/ 或
   * 新槽 .psm/，工单 14），该项目就是默认记忆库。用真实路径判定，指向全局
   * 产物的链接不会伪装成项目独立副本。
   */
  let boundRootCache;
  function boundProjectRoot() {
    if (boundRootCache !== undefined) return boundRootCache;
    boundRootCache = null;
    try {
      const real = fs.realpathSync(selfPath);
      const dir = path.dirname(real);
      const slot = path.basename(dir);
      if (slot === '.project-self-memory' || slot === '.psm') boundRootCache = path.dirname(dir);
    } catch { /* 运行时文件不可读：按未绑定处理 */ }
    return boundRootCache;
  }
  /**
   * 项目解析优先级：显式 --project-root → 运行时绑定所属项目 → 启动 cwd。
   * 相对 --project-root 按启动 cwd 解析。
   * 数据目录统一选址（spec §2.1 / 工单 14）：有旧库用旧库，无旧库才选 .psm/；
   * 两者并存沿用旧库，旧路径异常只诊断、不静默回退（诊断目标固定旧路径）。
   * root 仍是项目根；base 是选中的库目录，memory/config 等全部派生自 base，
   * 保证从根状态到实际文件、锁同一库。
   */
  function paths() {
    const root = path.resolve(opt('--project-root') || boundProjectRoot() || process.cwd());
    const picked = selectDataRoot(root);
    const expected = opt('--expect-data-root');
    if (expected !== null && (deps.dataRootIdentity?.(root) !== expected || picked.dir !== JSON.parse(expected)[0])) {
      throw Error('PSM_CONFLICT: 所选库目录已变化，须重新预览并确认');
    }
    const base = picked.dir;
    return {
      root, base,
      slot: picked.slot, dataRootDiagnostics: picked.diagnostics, dataRootCoexistence: picked.coexistence,
      memory: path.join(base, 'memory.md'), config: path.join(base, 'config.yaml'),
      legacy: path.join(root, 'self-memory', 'memory.md'),
    };
  }
  /** 存储模块统一经 baseDir 覆盖使用同一选址库目录（锁/账本/cache/标签同库）。 */
  const baseOpt = () => ({ baseDir: paths().base });
  function contentInput() {
    const file = opt('--content-file');
    const value = file ? fs.readFileSync(path.resolve(file), 'utf8') : !process.stdin.isTTY ? fs.readFileSync(0, 'utf8') : null;
    if (!value?.trim()) throw Error('正文必须通过 --content-file 或标准输入提供');
    // 契约只约束“新正文”：去除外围空白（含文本文件末尾换行）后必须单行。
    // 历史多行正文与磁盘字节一致地重新提交时走 unchangedFor 路径豁免。
    assertContentContract(value);
    return value.trim();
  }

  /** Same as contentInput but allows resubmitting a record's own on-disk body verbatim. */
  function contentInputFor(model, recordId) {
    const file = opt('--content-file');
    const value = file ? fs.readFileSync(path.resolve(file), 'utf8') : !process.stdin.isTTY ? fs.readFileSync(0, 'utf8') : null;
    if (!value?.trim()) throw Error('正文必须通过 --content-file 或标准输入提供');
    const record = model.records.find((item) => item.id === recordId);
    const next = value.trim();
    if (record && next === String(record.content || '').trim()) return next; // no-op metadata-style update
    assertContentContract(value);
    return next;
  }

  function loadStore() { const file = paths().memory; if (!fs.existsSync(file)) throw Error('缺少 memory.md；先运行 init'); const model = withBaseline(parseStore(fs.readFileSync(file, 'utf8'))); model.records = tagRecords(model.records, loadTagTaxonomy(paths().root, baseOpt())); return model; }
  function mustWritable(model) { const errors = writeErrors(model); try { validateLedger(paths().root, baseOpt()); } catch (error) { errors.push(issue('evidence', error.message, { impact: 'fatal' })); } if (errors.length) throw Error(`拒绝写入损坏库: ${errors.map((x) => x.message).join('；')}`); }

  /**
   * Durable write path shared by every CLI command and (via the same factory
   * sources) the viewer server: lock → re-read → optimistic check → validate →
   * backup → atomic replace. A model that no longer matches the file on disk is
   * rejected as PSM_CONFLICT instead of silently overwriting another writer.
   */
  function save(model) {
    mustWritable(model);
    // 写前复核：真正落盘前重新判定库状态。库在检查之后被替换或损坏时拒绝写入，
    // 不落任何文件，也不补缺、不重置。
    requireWritableLibrary();
    syncProjections(model);
    const p = paths();
    const root = p.root;
    const file = p.memory;
    const lease = acquireMemoryLockSync(root, baseOpt());
    try {
      const onDisk = fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0);
      const fresh = onDisk.length ? parseStore(onDisk.toString('utf8')) : null;
      if (!fresh || !fresh.store) throw Error('拒绝写入损坏库: 加锁后重读失败');
      // Optimistic concurrency: the model the caller edited must have been read
      // from this exact file. Compare next_id and per-record identity+content;
      // a mismatch means an external writer won the race.
      const before = new Map((fresh.records || []).map((r) => [r.id, `${r.type}|${r.status}|${r.content}`]));
      const edited = new Map(model.records.map((r) => [r.id, `${r.type}|${r.status}|${r.content}`]));
      const overlap = [...edited.keys()].filter((id) => before.has(id));
      const changedOverlap = overlap.filter((id) => before.get(id) !== edited.get(id));
      const removed = [...before.keys()].filter((id) => !edited.has(id));
      const baselineKnown = model.__baseline === shaBytes(onDisk);
      if (!baselineKnown) {
        // 保守策略（规格）：基线外任何字段（next_id、分组、分配、其他记录）被外部
        // 改动都返回冲突，而不是自动合并。
        const diverged = [];
        if (String(fresh.store.next_id) !== String(model.store.next_id)) diverged.push('next_id');
        const groupShape = (m) => JSON.stringify(m.groups || []) + '|' + (m.store.group_dimension || '');
        if (groupShape(fresh) !== groupShape(model)) diverged.push('groups');
        const freshAssign = new Map((fresh.records || []).map((r) => [r.id, r.group || null]));
        const assignChanged = model.records.filter((r) => freshAssign.has(r.id) && freshAssign.get(r.id) !== (r.group || null)).map((r) => r.id);
        if (assignChanged.length) diverged.push(`分组归属 ${assignChanged.join(', ')}`);
        if (diverged.length || changedOverlap.length || removed.length) {
          throw Error(`PSM_CONFLICT: memory.md 已被外部修改（${changedOverlap.concat(removed, diverged).join(', ') || '?'}）；重读后重试`);
        }
      }
      const bytes = Buffer.from(serialize(model), 'utf8');
      if (onDisk.equals(bytes)) return false; // no change: no backup, no rewrite
      const backup = backupMemoryFile(root, onDisk, baseOpt());
      atomicReplace(file, bytes);
      process.env.PSM_QUIET || console.error(`PSM_BACKUP: ${backup.file}`);
      return true;
    } finally {
      lease.release();
    }
  }

  /** Stamp the baseline digest on a freshly loaded model (see save). */
  function withBaseline(model) { model.__baseline = shaBytes(fs.readFileSync(paths().memory)); return model; }

  /**
   * 乐观并发预检：模型基线必须仍与磁盘一致。
   * 用于「先写账本、后写记忆库」这类顺序：先在这里挡住并发改动，
   * 避免校验失败时账本已被改写。
   */
  function assertBaselineFresh(model) {
    const file = paths().memory;
    if (!fs.existsSync(file)) throw Error('PSM_CONFLICT: memory.md 已不存在；重读后重试');
    if (model.__baseline !== shaBytes(fs.readFileSync(file))) {
      throw Error('PSM_CONFLICT: memory.md 已被外部修改；重读后重试');
    }
  }
  function shaBytes(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }
  function find(model, id) { const record = model.records.find((x) => x.id === id); if (!record) throw Error(`不存在记录: ${id}`); return record; }
  function newId(model) { const id = model.store.next_id; model.store.next_id = (BigInt(id) + 1n).toString().padStart(id.length, '0'); return id; }
  /**
   * CAS 预检（工单 07）：调用方声明「我读到的版本」，loadStore 之后立即比对；
   * 实际写入仍在 save() 的 memory.lock 内做基线复核。两个检查合起来保证
   * 「读取 → 确认 → 提交」窗口内的并发改动不会被旧预览覆盖。
   */
  function expectRecordVersion(model, id) {
    const expected = opt('--expect-version');
    if (expected === null) return;
    const record = find(model, id);
    const current = recordVersion(record);
    if (current !== expected) {
      throw Error(`PSM_VERSION_CONFLICT: 记录 ${id} 已并发变更（期望 ${expected}，现状 ${current}）；请重新预览确认`);
    }
  }

  // positive/negative/last_scored_at are compatibility projections.  The ledger
  // remains the only source of truth, including when an unrelated record is
  // written after an external evidence append.
  function syncProjections(model) {
    const ledger = readLedger(paths().root, baseOpt());
    for (const record of model.records) {
      const projection = projectEvents(ledger.events, record.id, recordVersion(record));
      record.positive = projection.positive;
      record.negative = projection.negative;
      record.last_scored_at = projection.last_scored_at;
    }
    return model;
  }

  function configText(config) { return `# project-self-memory 自动化配置，仅控制行为，不保存经验。
# 请通过 memory.mjs config 命令修改；未知、重复或非法值会使自动行为 fail-closed。

# Given：配置格式需要与当前运行时兼容。
# When：init、config reset 或 config repair 生成文件。
# Then：必须为 1；其他版本拒绝自动加载、保存和评分。
# 防回归：旧/未来 schema 被静默当作可用配置。
# 取值：固定为 1。参考值：1。
version: ${config.version}

# Given：任务开始且 store/ledger 校验通过。
# When：auto_load 为 true。
# Then：按 load_mode 和预算选择记忆；false 时不读取正文、不注入上下文。
# 防回归：关闭加载后 sentinel 仍进入 Agent payload。
# 取值：true | false。参考值：true；敏感或零上下文任务用 false。
auto_load: ${config.auto_load}

# Given：宿主显式提交且已确认的保存候选。
# When：auto_save 为 true。
# Then：仅把 verified、isNew、conflictFree 的 host 候选暂存到 cache；不直接写记忆库。
# 防回归：Agent 自报 conclusion 或未验证内容被自动写入。
# 取值：true | false。参考值：true；只读任务用 false。
auto_save: ${config.auto_save}

# Given：当前任务已加载某条记忆，宿主提交直接、可归因的结果。
# When：auto_rate 为 true。
# Then：把带方向的证据暂存为 cache 投票候选；不直接追加 evidence。
# 防回归：重试刷分、Agent 自述或旧版本证据改变当前分数。
# 取值：true | false。参考值：true；人工审核优先时用 false。
auto_rate: ${config.auto_rate}

# Given：auto_load 为 true。
# When：开始选择记忆。
# Then：off 不加载；relevant 仅加载相关记录；all 仅允许显式 maintenance/diagnostic 任务。
# 防回归：损坏配置或普通任务静默退回全量加载。
# off 特点：上下文占用为 0；适合敏感、纯业务或明确禁用记忆的任务。
# relevant 特点：先做相关性、质量和预算筛选；适合绝大多数日常任务，能减少无关历史。
# all 特点：读取所有 active 记录，排障/人工维护可完整查看；上下文成本最高，普通任务不可隐式启用。
# 取值：off | relevant | all。参考值：relevant。
load_mode: ${config.load_mode}

# Given：相关候选多于上下文可容纳内容。
# When：生成最终 Agent payload。
# Then：估算 token 总量不得超过此上限。
# 防回归：单次任务把全部历史记忆塞进上下文。
# 取值：正整数。参考值：4096；紧凑任务可用 1024 或 2048。
max_context_tokens: ${config.max_context_tokens}

# Given：通过相关性和质量门槛的记录多于需要。
# When：选择最终记忆列表。
# Then：选中记录数不得超过此上限。
# 防回归：短记录绕过 token 限制造成上下文主题过多。
# 取值：正整数。参考值：24；小任务可用 8 或 12。
max_records: ${config.max_records}

# Given：记录与当前任务相关。
# When：判断其当前版本是否有足够验证支持。
# Then：confidence 低于此阈值时排除并写入 selection audit。
# 防回归：低样本偶然成功压过长期已验证记录。
# 取值：0..1。参考值：0；需要更保守筛选时可用 0.25 或 0.5。
min_confidence: ${config.min_confidence}

# Given：记录与当前任务相关且具有当前版本评分。
# When：判断其历史实际使用价值。
# Then：utility 低于此阈值时排除并写入 selection audit。
# 防回归：历史上无效的记忆仅因相关而持续占用上下文。
# 取值：0..1。参考值：0；需要效果门槛时可用 0.25 或 0.5。
min_utility: ${config.min_utility}

# Given：记录属于会随时间变化的事实、经验或避坑。
# When：判断其是否仍可能有效。
# Then：freshness 低于此阈值时排除或进入复核；决策/约束不会仅因时间自动失效。
# 防回归：过时高分事实持续进入任务上下文。
# 取值：0..1。参考值：0；易变项目可用 0.25 或 0.5。
min_freshness: ${config.min_freshness}
  `; }
  function parseConfig(text, allowMissing = false) {
    const out = {}; const errors = [];
    const integerKeys = new Set(['max_context_tokens', 'max_records']);
    const floatKeys = new Set(['min_confidence', 'min_utility', 'min_freshness']);
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      const s = line.trim(); if (!s || s.startsWith('#')) continue;
      const m = s.match(/^([a-z_]+):\s*(\S+)\s*$/);
      if (!m || !Object.hasOwn(CONFIG_DEFAULT, m[1]) || Object.hasOwn(out, m[1])) {
        errors.push(issue('config', `配置非法、重复或未知键: ${s}`, { line: index + 1, impact: 'fatal' })); continue;
      }
      const [key, value] = [m[1], m[2]];
      if (key === 'version') out[key] = Number(value);
      else if (key.startsWith('auto_')) {
        if (value !== 'true' && value !== 'false') errors.push(issue('config', `布尔值只能为 true/false: ${key}`, { line: index + 1, impact: 'fatal' }));
        else out[key] = value === 'true';
      } else if (key === 'load_mode') {
        if (!['off', 'relevant', 'all'].includes(value)) errors.push(issue('config', `load_mode 只能为 off/relevant/all`, { line: index + 1, impact: 'fatal' }));
        else out[key] = value;
      } else if (integerKeys.has(key)) {
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 10000000) errors.push(issue('config', `${key} 必须是 1..10000000 的安全整数`, { line: index + 1, impact: 'fatal' }));
        else out[key] = parsed;
      } else if (floatKeys.has(key)) {
        const parsed = Number(value);
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) errors.push(issue('config', `${key} 必须是 0..1 的数字`, { line: index + 1, impact: 'fatal' }));
        else out[key] = parsed;
      }
    }
    if (out.version !== undefined && out.version !== 1) errors.push(issue('config', 'version 必须为 1', { impact: 'fatal' }));
    const missing = Object.keys(CONFIG_DEFAULT).filter((key) => !Object.hasOwn(out, key));
    if (!allowMissing && missing.length) errors.push(issue('config', `缺少配置键: ${missing.join(', ')}`, { impact: 'repairable' }));
    return { config: { ...CONFIG_DEFAULT, ...out }, errors, missing };
  }
  function loadConfig() { const file = paths().config; if (!fs.existsSync(file)) return { config: CONFIG_DEFAULT, errors: [issue('config', '缺少 config.yaml', { impact: 'repairable' })], missing: Object.keys(CONFIG_DEFAULT) }; return parseConfig(fs.readFileSync(file, 'utf8')); }

  // --- 库状态判定（只读）--------------------------------------------------
  // 普通路径既不建库也不修库：判定只读取已存在的文件，不创建目录、不写文件。
  // 状态供读路径降级（说明「未使用项目记忆」或只读诊断）与写路径门禁使用。
  const LIBRARY_CORE_FILES = ['config.yaml', 'memory.md', 'evidence.jsonl'];
  // 记忆库目录里允许出现的已知产物；其余条目视为「来源不明」。
  const LIBRARY_KNOWN_ENTRIES = new Set([
    'config.yaml', 'memory.md', 'evidence.jsonl', 'tags.json',
    'cache.jsonl', 'cache.lock', 'memory.lock', 'evidence.lock',
    'backups', 'psm-cli.js', 'view-memoery.js',
    // 库内说明文件（spec §3.5，工单 14）：README 是可选文档，不是核心文件；
    // 它的存在不得把有效库判为来源不明，也不得被当成核心库。
    'README.md',
    // 接入中断凭据（工单 05）：存在即代表同一次接入未完成；成功后由执行阶段清除。
    'setup-resume.json',
    // 固定根 Wiki 目录（工单 13，spec §3.1）：正常 wiki/ 是有效库的可选目录，
    // 不因它的存在把有效库判为来源不明；核心缺失、损坏与真正不明条目仍按原门禁。
    'wiki',
  ]);
  const LIBRARY_LABELS = {
    missing: '缺库',
    half_initialized: '半初始化',
    corrupt: '核心损坏',
    valid: '有效库',
  };
  const LIBRARY_NEXT_STEP = {
    missing: '接入方法：显式运行 init 完成接入；本次任务继续独立进行，不猜测历史结论。',
    half_initialized: '只读诊断：记忆库不完整，维护操作停止；请显式修复或清理该目录。',
    corrupt: '停用整库读写：不补缺、不重置；请用 diagnose 查看失败点。',
    valid: '记忆库可用。',
  };

  // 原子写入（memory-lock atomicReplace、memory-cache writeCache、saveTaxonomy）
  // 在库目录留下的瞬态临时文件形如 <正文目标>.psm-<pid>-<毫秒>.tmp。并发场景下
  // 另一个写入方的门禁扫描会看到它；归属只认「精确文件名形态 + 登记属主仍持有
  // 对应活跃锁」：文件名里的活 pid 本身不构成归属，无活跃锁背书的同形文件
  // （崩溃残留、无主文件）一律保持来源不明，fail closed。
  // runtime install/update 的 pid-only 形态（无 -<毫秒> 段）不匹配本形态，保持来源不明。
  const TEMP_SHAPE = /^(memory\.md|cache\.jsonl|tags\.json)\.psm-(\d{1,10})-(\d{1,16})\.tmp$/;

  /**
   * 判断一个同形临时文件是否被登记属主的活跃锁覆盖。
   * 锁映射：memory.md / tags.json → memory.lock，cache.jsonl → cache.lock。
   * 锁缺失、不可读或属主 pid 不匹配都判「无归属」；读锁不创建、不写入任何文件。
   */
  function tempCoveredByLock(base, match) {
    const lockName = match[1] === 'cache.jsonl' ? 'cache.lock' : 'memory.lock';
    let meta;
    try { meta = JSON.parse(fs.readFileSync(path.join(base, lockName), 'utf8')); }
    catch { return false; }
    if (String(meta.pid) !== match[2]) return false;
    try { process.kill(meta.pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
  }

  /**
   * 判定当前项目的记忆库状态。
   * - missing：目录不存在或完全为空（两者都表示「未使用项目记忆」）。
   * - half_initialized：必要文件不全、配置键不全，或目录含来源不明的内容。
   * - corrupt：配置、正文或证据账本损坏；指出失败点，不补缺、不重置。
   * - valid：核心校验通过（零记录也算有效）；仅标签异常时只停用标签检索。
   */
  function libraryState() {
    const p = paths();
    const state = {
      state: 'missing', label: LIBRARY_LABELS.missing, failure_point: null,
      reasons: [], missing_files: [], unknown_entries: [],
      tags_enabled: true, tags_diagnostics: [], writable: false,
    };
    const unsafe = p.dataRootDiagnostics.find((item) => item.severity === 'unusable');
    if (unsafe) {
      state.state = 'corrupt'; state.label = LIBRARY_LABELS.corrupt; state.failure_point = '目录';
      state.reasons.push(`${unsafe.dir}：${unsafe.issue}`);
      return state;
    }
    if (!fs.existsSync(p.base)) {
      state.reasons.push('记忆库目录不存在');
      state.missing_files = [...LIBRARY_CORE_FILES];
      return state;
    }
    let entries = [];
    try { entries = fs.readdirSync(p.base); }
    catch (error) {
      state.state = 'corrupt'; state.label = LIBRARY_LABELS.corrupt; state.failure_point = '目录';
      state.reasons.push(`记忆库目录不可读: ${error.message}`);
      return state;
    }
    if (!entries.length) {
      // 完全为空等同缺库：任务继续独立进行，维护停止。
      state.reasons.push('记忆库目录为空');
      state.missing_files = [...LIBRARY_CORE_FILES];
      return state;
    }
    // 来源不明判定：同形瞬态临时文件只有在「精确形态 + 登记属主持活跃锁」时豁免
    // （并发写入窗口）；其余一律保持来源不明，不按前缀或活 pid 放行。
    state.unknown_entries = entries.filter((name) => {
      if (LIBRARY_KNOWN_ENTRIES.has(name)) return false;
      const match = TEMP_SHAPE.exec(name);
      if (!match) return true;
      return !tempCoveredByLock(p.base, match);
    });
    state.missing_files = LIBRARY_CORE_FILES.filter((name) => !fs.existsSync(path.join(p.base, name)));

    const config = loadConfig();
    const configFatal = config.errors.filter((x) => x.impact === 'fatal');
    const configIncomplete = config.errors.filter((x) => x.impact !== 'fatal' && x.message !== '缺少 config.yaml');
    let storeBroken = null;
    let ledgerBroken = null;
    if (!state.missing_files.includes('memory.md')) {
      try {
        const model = parseStore(fs.readFileSync(p.memory, 'utf8'));
        const fatal = validateModel(model).filter((x) => x.kind === 'store' && x.impact === 'fatal');
        if (!model.store) storeBroken = '正文缺少可解析的 psm-store 结构';
        else if (fatal.length) storeBroken = fatal.map((x) => x.message).join('；');
      } catch (error) { storeBroken = error.message; }
    }
    if (!state.missing_files.includes('evidence.jsonl')) {
      try {
        const ledgerState = readLedger(p.root, { required: false, ...baseOpt() });
        if (ledgerState.errors?.length) ledgerBroken = ledgerState.errors.map((x) => x.message).join('；');
      } catch (error) { ledgerBroken = error.message; }
    }
    const corruptSignals = [];
    if (configFatal.length) corruptSignals.push({ point: '配置', message: configFatal.map((x) => x.message).join('；') });
    if (storeBroken) corruptSignals.push({ point: '正文', message: storeBroken });
    if (ledgerBroken) corruptSignals.push({ point: '证据账本', message: ledgerBroken });
    const halfSignals = [];
    if (state.missing_files.length) halfSignals.push(`必要文件不全：缺少 ${state.missing_files.join('、')}`);
    if (configIncomplete.length) halfSignals.push(`配置键不全：${configIncomplete.map((x) => x.message).join('；')}`);
    if (state.unknown_entries.length) halfSignals.push(`记忆库目录含来源不明的内容：${state.unknown_entries.join('、')}`);
    if (corruptSignals.length) {
      state.state = 'corrupt'; state.label = LIBRARY_LABELS.corrupt;
      state.failure_point = corruptSignals[0].point;
      state.reasons = corruptSignals.map((x) => `${x.point}：${x.message}`);
    } else if (halfSignals.length) {
      state.state = 'half_initialized'; state.label = LIBRARY_LABELS.half_initialized;
      state.reasons = halfSignals;
    } else {
      state.state = 'valid'; state.label = LIBRARY_LABELS.valid;
    }
    // 仅可选标签异常：只停用标签检索，普通检索与读写照常。
    const taxonomy = loadTagTaxonomy(p.root, baseOpt());
    state.tags_enabled = taxonomy.enabled !== false;
    state.tags_diagnostics = taxonomy.diagnostics || [];
    state.writable = state.state === 'valid';
    return state;
  }

  /** 库状态的用户可见说明（缺库时给出接入方法，其余状态指出停用范围）。 */
  function libraryNotice(state) {
    if (state.state === 'missing') {
      return '未使用项目记忆库（目录不存在或为空）。接入方法：显式运行 init 完成接入；本次任务继续独立进行，不猜测历史结论。';
    }
    if (state.state === 'half_initialized') {
      return `记忆库不完整，仅提供只读诊断：${state.reasons.join('；')}。维护操作已停止。`;
    }
    if (state.state === 'corrupt') {
      return `记忆库已停用（失败点 ${state.failure_point}）：${state.reasons.join('；')}。不补缺、不重置。`;
    }
    return '记忆库可用。';
  }

  /** 库不可用时的统一措辞：指出失败点与停用范围，不补缺、不重置。 */
  function libraryGateError(state, action) {
    if (state.state === 'missing') {
      return Error(`${action}：未使用项目记忆库（记忆库目录不存在或为空）。${LIBRARY_NEXT_STEP.missing} 维护操作已停止。`);
    }
    if (state.state === 'half_initialized') {
      return Error(`${action}：记忆库不完整（只读诊断）。${state.reasons.join('；')}。不补缺、不重置；请先显式修复或清理该目录。`);
    }
    return Error(`${action}：记忆库已损坏（失败点 ${state.failure_point}）。${state.reasons.join('；')}。不补缺、不重置；请用 diagnose 查看失败点。`);
  }

  /**
   * 写路径门禁：只有「有效库」允许写入记忆正文、证据账本、暂存区与配置键。
   * 其它状态一律拒绝，并且拒绝发生在任何落盘动作之前。
   * 写前复核（save 等真正落盘的入口）会重新判定状态，库被替换或损坏时同样拒绝。
   */
  function requireWritableLibrary() {
    const state = libraryState();
    if (state.state === 'valid') return state;
    throw libraryGateError(state, '拒绝写入');
  }

  /** 显式维护命令的前置门禁：库必须已存在，维护命令不得顺带建库。 */
  function requireLibraryPresent(command) {
    const state = libraryState();
    if (state.state === 'missing') throw libraryGateError(state, `拒绝${command}`);
    return state;
  }

  /**
   * 显式修复类命令（init / evidence migrate）的门禁：
   * 缺库只允许 init 接入，半初始化允许补齐缺失文件，核心损坏一律拒绝。
   */
  function requireRepairableLibrary(command) {
    const state = libraryState();
    if (state.state === 'missing') {
      if (command === 'init') return state;
      throw libraryGateError(state, `拒绝${command}`);
    }
    if (state.state === 'corrupt') throw libraryGateError(state, `拒绝${command}`);
    return state;
  }

  function initialize() {
    const p = paths();
    // 显式初始化只在缺库（接入）或半初始化（补齐缺失文件）时补文件；
    // 核心损坏时拒绝，不补缺、不重置。
    requireRepairableLibrary('init');
    // setup 恢复通道（--dry-run）：输出本次 init 拟创建文件的确定性内容摘要，
    // 零写入；摘要与真正落盘走同一份初始化器字面量，供接入凭据核对用。
    if (has('--dry-run')) {
      const planTargets = [
        { path: 'config.yaml', content: configText(CONFIG_DEFAULT) },
        { path: 'memory.md', content: '<!-- <psm-store version="1" next_id="0001" group_dimension="" /> -->\n' },
        { path: 'evidence.jsonl', content: '' },
      ];
      return json({
        command: 'init-plan',
        base: p.base,
        targets: planTargets.map((t) => {
          const bytes = Buffer.from(t.content, 'utf8');
          return { path: t.path, bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
        }),
      });
    }
    fs.mkdirSync(p.base, { recursive: true }); if (!fs.existsSync(p.config)) fs.writeFileSync(p.config, configText(CONFIG_DEFAULT)); if (!fs.existsSync(p.memory)) fs.writeFileSync(p.memory, '<!-- <psm-store version="1" next_id="0001" group_dimension="" /> -->\n'); initializeLedger(p.root, baseOpt());
    // setup 通道（--no-gitignore）：只建必要库文件，不增删 .gitignore（spec §3.4
    // 禁止接入流程改写旧暂存忽略项）；legacy 裸 init 保持写 cache 屏蔽块。
    if (!has('--no-gitignore')) ensureCacheIgnored(p.root);
    console.log('PSM_INITIALIZED');
  }

  // --- 项目运行时部署与升级 -----------------------------------------------
  // 运行时是单个自包含文件 psm-cli.js，承载全部业务命令与 preview。部署与升级
  // 都需要用户明确要求：普通 init/read/validate/preview 不构成部署授权。
  // 官方识别基于「发行文件字节哈希」，不信任待更新文件自报版本；哈希只用于
  // 识别已知产物，不是可独立认证来源的签名机制。
  const RUNTIME_FILE = 'psm-cli.js';

  /**
   * 官方产物以 LF 形态发布。哈希按发布形态计算：先归一化行尾再取摘要，
   * 避免 Windows 检出（autocrlf）把 CRLF 副本误判成非官方内容。
   */
  function publishedSha(file) {
    return shaBytes(Buffer.from(fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'), 'utf8'));
  }

  /** 官方发行物位置：单文件产物自身；源码入口指向同一发行目录的构建产物。 */
  function distributionPath() {
    return bundle
      ? path.resolve(selfPath)
      : path.resolve(path.dirname(selfPath), '..', 'runtime-dist', RUNTIME_FILE);
  }
  function runtimeTarget() { return path.join(paths().base, RUNTIME_FILE); }
  function knownRuntimeHashes() { return (release && release.knownRuntimeHashes) || []; }
  function currentRuntimeHash() {
    const source = distributionPath();
    return fs.existsSync(source) ? publishedSha(source) : null;
  }
  function runtimeState() {
    const target = runtimeTarget();
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!stat) return { exists: false, symlink: false, hash: null, official: false, up_to_date: false };
    const symlink = stat.isSymbolicLink();
    const hash = stat.isFile() && !symlink ? publishedSha(target) : null;
    const current = currentRuntimeHash();
    const official = hash ? (hash === current || knownRuntimeHashes().includes(hash)) : false;
    return { exists: true, symlink, hash, official, up_to_date: hash !== null && hash === current };
  }
  function runtimeInstall() {
    const selected = paths();
    if (selected.dataRootDiagnostics.some((item) => item.severity === 'unusable')) throw Error('PSM_RUNTIME_REFUSED: 库目录不可安全使用');
    const source = distributionPath();
    if (!fs.existsSync(source)) throw Error(`PSM_RUNTIME_REFUSED: 发行产物缺失 ${source}；请先构建 runtime-dist/${RUNTIME_FILE}`);
    const target = runtimeTarget();
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (stat) {
      if (stat.isSymbolicLink()) throw Error('PSM_RUNTIME_REFUSED: 目标是符号链接，拒绝写入');
      const hash = stat.isFile() ? publishedSha(target) : null;
      if (hash && hash === currentRuntimeHash()) { console.log('PSM_RUNTIME_CURRENT: 已是当前官方产物，无需变更'); return; }
      throw Error('PSM_RUNTIME_REFUSED: 目标已存在且不是当前官方产物，保持原样；请使用 runtime update（仅升级官方旧版）或人工处理');
    }
    fs.mkdirSync(paths().base, { recursive: true });
    const temp = `${target}.psm-${process.pid}.tmp`;
    try {
      fs.writeFileSync(temp, fs.readFileSync(source));
      fs.renameSync(temp, target);
    } catch (error) {
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
      throw error;
    }
    console.log(`PSM_RUNTIME_INSTALLED: ${target}`);
  }
  function runtimeStatus() {
    const state = runtimeState();
    const diagnostics = [];
    if (!state.exists) diagnostics.push('项目尚未部署运行时副本');
    else if (state.symlink) diagnostics.push('目标是符号链接，不视为项目独立副本');
    else if (!state.official) diagnostics.push('目标内容与已知官方产物哈希不符（可能是本地修改）');
    else if (!state.up_to_date) diagnostics.push('目标是官方旧版，可显式升级');
    json({
      exists: state.exists,
      symlink: state.symlink,
      hash: state.hash,
      official: state.official,
      up_to_date: state.up_to_date,
      target: runtimeTarget(),
      distribution: distributionPath(),
      runtime_version: (release && release.runtimeVersion) || null,
      diagnostics,
    });
  }
  function runtimeUpdate() {
    const selected = paths();
    if (selected.dataRootDiagnostics.some((item) => item.severity === 'unusable')) throw Error('PSM_RUNTIME_REFUSED: 库目录不可安全使用');
    const source = distributionPath();
    if (!fs.existsSync(source)) throw Error(`PSM_RUNTIME_REFUSED: 发行产物缺失 ${source}；请先构建 runtime-dist/${RUNTIME_FILE}`);
    const target = runtimeTarget();
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!stat) throw Error('PSM_RUNTIME_REFUSED: 项目未部署运行时副本；请先运行 runtime install');
    if (stat.isSymbolicLink()) throw Error('PSM_RUNTIME_REFUSED: 目标是符号链接，拒绝覆盖');
    if (!stat.isFile()) throw Error('PSM_RUNTIME_REFUSED: 目标不是普通文件，拒绝覆盖');
    const hash = publishedSha(target);
    const current = currentRuntimeHash();
    if (hash === current) { console.log('PSM_RUNTIME_CURRENT: 已是当前官方产物，无需变更'); return; }
    if (!knownRuntimeHashes().includes(hash)) {
      throw Error('PSM_RUNTIME_REFUSED: 目标不是已知官方旧产物（可能已本地修改），拒绝覆盖');
    }
    // 先备份再原子替换：备份或准备阶段失败时原文件保持不变。
    const backups = path.join(paths().base, 'backups');
    fs.mkdirSync(backups, { recursive: true });
    const backup = path.join(backups, `psm-cli-${hash.slice(0, 12)}.js`);
    fs.writeFileSync(backup, fs.readFileSync(target));
    if (shaBytes(fs.readFileSync(backup)) !== hash) throw Error('PSM_RUNTIME_REFUSED: 备份校验失败，未替换原文件');
    const temp = `${target}.psm-${process.pid}.tmp`;
    try {
      fs.writeFileSync(temp, fs.readFileSync(source));
      fs.renameSync(temp, target);
    } catch (error) {
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
      throw error;
    }
    console.log(`PSM_RUNTIME_UPDATED: ${target}`);
    console.log(`PSM_BACKUP: ${backup}`);
  }
  function runtimeCommand() {
    const sub = args[1] || 'status';
    if (sub === 'install') return runtimeInstall();
    if (sub === 'status') return runtimeStatus();
    if (sub === 'update') return runtimeUpdate();
    throw Error('未知 runtime 子命令');
  }

  // --- preview（统一 Web 查看器入口）---------------------------------------
  // 复用既有查看器服务与页面：同一套存储核心、锁、备份、乐观并发与安全边界。
  // 缺库或损坏库保持只读诊断，不隐式 init、修复或迁移。
  async function preview() {
    const portFlag = args.indexOf('--port');
    const port = portFlag >= 0 ? Number(args[portFlag + 1]) : 0;
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      console.error('PSM_VIEWER_ERROR: --port 必须是 0..65535 的整数');
      process.exit(1);
    }
    // 默认用系统默认浏览器打开带令牌的地址；--no-open 或 PSM_VIEWER_OPEN=0 禁止，
    // PSM_VIEWER_OPEN=echo 只打印地址（无头环境与测试诊断用）。
    const openMode = process.env.PSM_VIEWER_OPEN === 'echo'
      ? 'echo'
      : (args.includes('--no-open') || process.env.PSM_VIEWER_OPEN === '0' ? '' : 'open');
    const selected = paths();
    const unsafe = selected.dataRootDiagnostics.find((item) => item.severity === 'unusable');
    if (unsafe) throw Error(`${unsafe.dir}：${unsafe.issue}`);
    const root = selected.root;
    const token = crypto.randomBytes(32).toString('hex');
    const { server: httpServer } = server.createViewerServer({
      fs, path, crypto, http, store, lock, ledger, tags, cache,
      projectRoot: root, token, pageHtml: page.VIEWER_PAGE_HTML,
      // 统一选址（工单 14）：查看器读同一库（记忆、账本、缓存、标签、锁同库）。
      baseDir: selected.base,
      rootUnchanged: deps.dataRootIdentity ? (() => {
        const expected = deps.dataRootIdentity(root);
        return () => Boolean(expected) && deps.dataRootIdentity(root) === expected;
      })() : undefined,
    });
    try {
      await new Promise((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(port, '127.0.0.1', resolve);
      });
    } catch (error) {
      console.error(`PSM_VIEWER_ERROR: ${error.code === 'EADDRINUSE' ? '端口被占用' : error.message}`);
      process.exit(1);
    }
    const url = 'http://127.0.0.1:' + httpServer.address().port + '/#token=' + token;
    console.log('PSM_VIEWER_URL: ' + url);
    console.log('记忆目录: ' + paths().base);
    console.log('只监听本机回环；停止服务请按 Ctrl+C。');
    if (openMode) launchBrowser(url, openMode);
    return new Promise(() => {}); // 前台长驻：由 HTTP 服务持有事件循环
  }
  function launchBrowser(url, openMode) {
    if (openMode === 'echo') { console.log('PSM_VIEWER_OPEN_URL: ' + url); return; }
    const command = process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '""', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
    import('node:child_process').then(({ spawn }) => {
      const child = spawn(command[0], command[1], { detached: true, stdio: 'ignore', shell: false });
      child.on('error', () => console.log('PSM_VIEWER_OPEN_FAILED: 请手动复制上方地址到浏览器'));
      child.unref();
    }).catch(() => console.log('PSM_VIEWER_OPEN_FAILED: 请手动复制上方地址到浏览器'));
  }

  // --- 旧独立查看器（保留兼容，不再部署）---------------------------------
  // 旧产物 view-memoery.js 原字节保留、可自行运行；新版 init 不再部署它，
  // 写命令进入弃用分支并明确未执行，不以其它部署冒充成功。
  function legacyViewerSource() {
    return path.resolve(path.dirname(selfPath), '..', 'viewer-dist', 'view-memoery.js');
  }
  function legacyViewerState() {
    const target = path.join(paths().base, 'view-memoery.js');
    const source = legacyViewerSource();
    const current = fs.existsSync(source) ? publishedSha(source) : null;
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!stat) return { exists: false, symlink: false, hash: null, official: false, current, up_to_date: false };
    const symlink = stat.isSymbolicLink();
    const hash = stat.isFile() && !symlink ? publishedSha(target) : null;
    // 官方判定与 runtime status 同一语义（工单10 对齐）：发行物自身即当前官方
    // 产物；已知列表识别的是「官方旧版」。缺 hash===current 分支会把未发布期的
    // 当前产物误判成「无法判定官方版本」。
    const official = hash ? (hash === current || ((release && release.knownViewerHashes) || []).includes(hash)) : false;
    return { exists: true, symlink, hash, official, current, up_to_date: hash !== null && current !== null && hash === current };
  }
  function viewerCommand() {
    const sub = args[1] || 'status';
    if (sub === 'status') {
      const state = legacyViewerState();
      const diagnostics = ['旧独立查看器部署已弃用：统一 preview 无需部署脚本'];
      if (state.exists && !state.official) diagnostics.push('旧查看器内容与已知官方产物哈希不符，无法判定官方版本');
      return json({ ...state, deprecated: true, diagnostics });
    }
    if (sub === 'install' || sub === 'update') {
      console.error('PSM_VIEWER_DEPRECATED: 旧独立查看器部署/升级已弃用，未执行任何变更');
      console.error('迁移方向：用 preview 启动统一查看器（无需部署）；确需项目独立运行时用 runtime install。');
      process.exit(1);
    }
    throw Error('未知 viewer 子命令');
  }

  function validate() { const config = loadConfig(); let store; try { store = loadStore(); validateLedger(paths().root, baseOpt()); } catch (e) { die(e.message); } const errors = [...config.errors, ...validateModel(store)]; if (errors.length) die(errors.map((x) => `${x.kind}: ${x.message}`).join('\n')); console.log('PSM_VALID'); }
  function diagnose() { const library = libraryState(); const config = loadConfig(); let model; let evidenceError = null; try { model = loadStore(); try { validateLedger(paths().root, baseOpt()); } catch (error) { evidenceError = issue('evidence', error.message, { impact: 'fatal' }); } } catch (e) { return json({ library_state: library.state, library_reasons: library.reasons, config: config.errors, store: [issue('store', e.message, { impact: 'fatal' })], group: [], record: [], legacy: [], evidence: [], valid_records: 0, write_safe: false }); } const errors = writeErrors(model); if (evidenceError) errors.push(evidenceError); const by = (kind) => errors.filter((x) => x.kind === kind); const badIds = new Set(by('record').map((x) => x.id)); json({ library_state: library.state, library_reasons: library.reasons, config: config.errors, store: by('store'), group: by('group'), record: by('record'), legacy: model.legacy.map((content, index) => ({ line: index + 1, content })), evidence: by('evidence'), tags: loadTagTaxonomy(paths().root, baseOpt()).diagnostics, valid_records: Math.max(0, model.records.filter((x) => !badIds.has(x.id)).length), write_safe: errors.length === 0 && library.state === 'valid' }); }
  /**
   * 只读库状态查询：任何时候都可执行，不创建、不修改任何文件。
   * 宿主与用户据此判断「该继续独立工作」还是「该停用记忆」。
   */
  function libraryStatus() {
    const state = libraryState();
    json({
      state: state.state,
      label: state.label,
      writable: state.writable,
      failure_point: state.failure_point,
      reasons: state.reasons,
      missing_files: state.missing_files,
      unknown_entries: state.unknown_entries,
      tags_enabled: state.tags_enabled,
      tags_diagnostics: state.tags_diagnostics,
      notice: libraryNotice(state),
      next_step: LIBRARY_NEXT_STEP[state.state],
      data_root: paths().base,
      coexistence: paths().dataRootCoexistence,
    });
  }

  // --- recall（任务召回，只读；CLI 版 MemorySession.beginTask 投影）---------
  // 契约（references/cli-contract.md）：`recall [flags] -- <query>` 纯 JSON 输出；
  // candidates 至多 3 个 Wiki 候选（label+link，无正文）；读页是同命令第二次
  // 调用（--wiki-page <link>），每次重跑同一 selection 并校验成员资格；无写、
  // 无子进程递归（selection 由注入的同源函数完成，不 spawn CLI）。
  const RECALL_WIKI_NEEDS = new Set(['short', 'procedure', 'major-change']);
  const RECALL_WIKI_PAGES = 3;
  const RECALL_PAGE_MAX_BYTES = 64 * 1024;
  const RECALL_INDEX_LINK = /\[([^\]\n]+)\]\(([^)\s]+)\)/g;

  /**
   * 解析 recall 参数：选项必须在 `--` 之前，query 是 `--` 后单个位置参数。
   * 显式哨兵保证 flag 样正文（`-g`、`--setup` 开头）永不被当选项解析。
   * 返回 { wikiNeed, wikiPage, noLoad, query }；用法错误直接 throw。
   */
  function parseRecallArgs() {
    const sentinel = args.indexOf('--');
    if (sentinel < 0) throw Error('recall 需要 `--` 哨兵与任务正文：recall [--wiki-need …] [--no-load] -- <正文>');
    // 选项解析用 args 剥去命令名（'recall'）后的前缀；正文用 raw 哨兵后
    // 原样拼接，保证 flag 样正文不经任何二次解析。
    const flags = args.slice(1, sentinel);
    const body = raw.slice(raw.indexOf('--') + 1).join(' ').trim();
    if (!body) throw Error('`--` 之后必须有非空任务正文');
    const wikiNeed = flags.includes('--wiki-need') ? flags[flags.indexOf('--wiki-need') + 1] : 'short';
    if (!RECALL_WIKI_NEEDS.has(wikiNeed)) throw Error('--wiki-need 只能是 short、procedure 或 major-change');
    const wikiPage = flags.includes('--wiki-page') ? flags[flags.indexOf('--wiki-page') + 1] : null;
    const noLoad = flags.includes('--no-load');
    // 未知选项只查旗标位（选项值不在旗标位扫描范围内）。
    const unknown = flags.filter((flag, index) => !['--wiki-need', '--no-load', '--wiki-page'].includes(flag)
      && !(index > 0 && ['--wiki-need', '--wiki-page'].includes(flags[index - 1])));
    if (unknown.length) throw Error(`未知 recall 选项: ${unknown.join(' ')}`);
    return { wikiNeed, wikiPage, noLoad, query: body };
  }

  /** 只读有界读页（64 KiB；超限/读不完整返回 null，不截断交付）。 */
  function readBoundedWikiPage(file) {
    let fd;
    try {
      fd = fs.openSync(file, 'r');
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > RECALL_PAGE_MAX_BYTES) return null;
      const bytes = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const read = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
        if (!read) break;
        offset += read;
      }
      return offset === stat.size ? bytes.toString('utf8') : null;
    } catch {
      return null;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  /**
   * 索引排名：复用短记忆分词规则（compileQuery），按行内链接标题+摘要打分。
   * 与 claude-host 旧实现同语义；候选按固定根+双重 realpath 边界解析。
   */
  function rankRecallWikiIndex(query, indexFile, indexContent, projectRoot) {
    const relevance = compileQuery(query);
    const ranked = [];
    for (const line of indexContent.split(/\r?\n/)) {
      const links = Array.from(line.matchAll(RECALL_INDEX_LINK));
      for (const [i, match] of links.entries()) {
        const [literal, label, link] = match;
        if (/^(?:[\\/]|[a-z][a-z0-9+.-]*:)/i.test(link) || path.extname(link).toLowerCase() !== '.md') continue;
        const prefix = i === 0 ? line.slice(0, match.index) : '';
        const summary = line.slice(match.index + literal.length, links[i + 1]?.index);
        const { score, hasTask } = relevance({ content: `${prefix} ${label} ${summary}` });
        if (hasTask && score > 0) ranked.push({ label, link, score });
      }
    }
    ranked.sort((a, b) => b.score - a.score);
    const memoryPath = path.join(paths().base, 'memory.md');
    const seen = new Set([path.resolve(indexFile)]);
    const candidates = [];
    for (const { label, link } of ranked) {
      const resolution = resolveWikiLink(memoryPath, `wiki/${link}`, { projectRoot });
      if (!resolution.followable || seen.has(resolution.realTarget)) continue;
      seen.add(resolution.realTarget);
      candidates.push({ label, link, realTarget: resolution.realTarget });
      if (candidates.length === RECALL_WIKI_PAGES) break;
    }
    return candidates;
  }

  /**
   * 重跑一次完整 selection（同 query/need/config），返回 { payload, candidates }。
   * 与 MemorySession.beginTask 相同的降级链：--no-load / 缺库 / 损坏 / 配置关
   * 全部如实报告，不猜、不建库、不修复。零命中回退条件与 claude-host 旧
   * wikiFallbackAvailable 同语义。
   */
  function runRecallSelection(query, wikiNeed, noLoad) {
    const p = paths();
    const memoryPath = path.join(p.base, 'memory.md');
    const base = {
      memoryContext: '',
      selectionAudit: null,
      library: null,
      wiki: { need: wikiNeed, skipped: false, candidates: [], index: null, supersession: null },
      records: [],
    };
    if (noLoad) {
      // --no-load：跳过库探测与召回（与 beginTask probeSkipped 同语义），无库状态声明。
      base.wiki.skipped = true;
      return { payload: base, candidates: [] };
    }
    const library = libraryState();
    base.library = {
      state: library.state, label: library.label, writable: library.writable,
      failure_point: library.failure_point, reasons: library.reasons,
      notice: libraryNotice(library), next_step: LIBRARY_NEXT_STEP[library.state],
    };
    let policy = { auto_load: true };
    if (library.state !== 'valid') {
      // 缺库/半初始化/损坏：停用短记忆召回（psmUsed:false）。Wiki 按需候选仅
      // 在宿主显式 procedure / major-change 时提供（wiki-recall.md onDemand 语义：
      // short 够用不读 Wiki；invalid 库不得借零命中回退自动搜索引）。
      policy.auto_load = false;
      const wiki = buildWikiRecall({ memoryPath, records: [], projectRoot: p.root, need: wikiNeed, skipped: true });
      wiki.onDemand = library.state !== 'missing';
      wiki.psmUsed = false;
      const onDemand = wikiNeed !== 'short' ? onDemandWikiCandidates(query, p) : [];
      base.wiki = { ...wiki, need: wikiNeed, candidates: onDemand.map(({ label, link }) => ({ label, link })) };
      base.wiki.skipped = false;
      return { payload: base, candidates: onDemand };
    }
    const parsedConfig = loadConfig();
    if (parsedConfig.errors.length) {
      // 配置损坏：fail-closed（与 resolvePolicy 失败路径同语义）；同样仅在
      // 显式 procedure / major-change 时给按需候选。
      policy.auto_load = false;
      base.wiki = { need: wikiNeed, skipped: false, candidates: [], index: null, supersession: null, reason: '配置无效，停用短记忆召回' };
      const onDemand = wikiNeed !== 'short' ? onDemandWikiCandidates(query, p) : [];
      base.wiki.candidates = onDemand.map(({ label, link }) => ({ label, link }));
      return { payload: base, candidates: onDemand };
    }
    const retrieval = parsedConfig.config;
    // 配置级 auto_load=false（或 --no-load 之外的读禁用）：停用自动 Wiki——
    // 零命中回退与索引排名都不触发（「read-only requiring no-load/config-disabled
    // to suppress automatic Wiki」）。
    const loadEnabled = retrieval.auto_load !== false && policy.auto_load;
    let records = [];
    let selection = { records: [], memoryContext: '', audit: null };
    if (loadEnabled) {
      try {
        const model = withBaseline(parseStore(fs.readFileSync(memoryPath, 'utf8')));
        // 与 CLI read 同口径过滤：结构化校验不过的记录（invalid-record 类）不得
        // 进入召回候选（read 命令同样把 validateModel 报错记录排除在输出外）。
        const fatal = validateModel(model).filter((x) => x.impact === 'fatal');
        if (fatal.length) throw Error(fatal.map((x) => x.message).join('；'));
        const invalid = new Set(validateModel(model).filter((x) => x.kind === 'record').map((x) => x.id));
        const usable = model.records.filter((x) => !invalid.has(x.id));
        const tagged = tagRecords(usable, loadTagTaxonomy(p.root, baseOpt()));
        selection = selectMemoryContext(tagged, {
          load_mode: retrieval.load_mode, max_context_tokens: retrieval.max_context_tokens,
          max_records: retrieval.max_records, min_confidence: retrieval.min_confidence,
          min_utility: retrieval.min_utility, min_freshness: retrieval.min_freshness,
        }, query);
        records = selection.records;
      } catch {
        // 读库/校验失败：停用短记忆，如实空交付（与 beginTask 的 fail-closed 一致）。
        records = [];
        selection = { records: [], memoryContext: '', audit: null };
      }
    }
    base.memoryContext = selection.memoryContext;
    base.selectionAudit = selection.audit;
    base.records = records;
    base.wiki.psmUsed = true;
    // Wiki 线索：复用 buildWikiRecall（need 语义、断链回退、取代记录全套保留）。
    const wiki = buildWikiRecall({ memoryPath, records, projectRoot: p.root, need: wikiNeed });
    wiki.onDemand = true;
    // 零命中回退：有效库 + relevant 召回 + 零相关记录（质量门槛拦截不算）；
    // 自动 Wiki 被禁（--no-load / auto_load=false / 读取失败）时不触发。
    const audit = selection.audit;
    const readFailed = loadEnabled && !audit;
    const zeroHit = loadEnabled && !readFailed && wikiNeed === 'short'
      && audit && audit.mode === 'relevant' && audit.eligible_count === 0
      && Object.keys(audit.excluded || {}).every((reason) => ['low-relevance', 'status-review', 'status-disabled'].includes(reason));
    const candidates = zeroHit
      ? indexFallbackCandidates(query, p)
      : needCandidates(wiki, p);
    base.wiki = { ...wiki, candidates: candidates.map(({ label, link }) => ({ label, link })) };
    return { payload: base, candidates };
  }

  /** 把 buildWikiRecall 的 pages/index 线索折算为 CLI 候选（无正文；索引有界读）。 */
  function needCandidates(wiki, p) {
    const memoryPath = path.join(p.base, 'memory.md');
    const out = [];
    const seen = new Set();
    for (const page of wiki.pages || []) {
      const resolution = resolveWikiLink(memoryPath, page.link, { projectRoot: p.root });
      if (resolution.followable && !seen.has(resolution.realTarget)) {
        seen.add(resolution.realTarget);
        out.push({ label: page.label, link: page.link, realTarget: resolution.realTarget });
        if (out.length === RECALL_WIKI_PAGES) return out;
      }
    }
    for (const index of wiki.index || []) {
      const content = readBoundedWikiPage(index);
      if (content === null) continue;
      for (const item of rankRecallWikiIndex(lastQuery, index, content, p.root)) {
        if (!seen.has(item.realTarget)) {
          seen.add(item.realTarget);
          out.push({ label: item.label, link: item.link, realTarget: item.realTarget });
          if (out.length === RECALL_WIKI_PAGES) return out;
        }
      }
    }
    return out;
  }

  /** 零命中回退：固定索引排名取至多 3 候选（不交付索引正文；索引读取同样有界）。 */
  function indexFallbackCandidates(query, p) {
    const [index] = locateWikiIndex(p.root, {});
    if (!index) return [];
    const content = readBoundedWikiPage(index);
    if (content === null) return [];
    return rankRecallWikiIndex(query, index, content, p.root);
  }

  /** 缺库/损坏库的按需候选：仍可按边界读固定根 Wiki（psmUsed:false）。 */
  function onDemandWikiCandidates(query, p) {
    const [index] = locateWikiIndex(p.root, {});
    if (!index) return [];
    const content = readBoundedWikiPage(index);
    if (content === null) return [];
    return rankRecallWikiIndex(query, index, content, p.root);
  }

  /**
   * recall 命令主体：第一次调用出候选；`--wiki-page <link>` 是同命令的读页
   * 调用——重跑同一 selection（同 query/need/config）校验成员资格后交付正文。
   */
  function recallCommand() {
    const { wikiNeed, wikiPage, noLoad, query } = parseRecallArgs();
    lastQuery = query;
    // 读页前先钉住库根身份：selection 与正文读取之间库目录被换掉（junction 换指、
    // 同名替换）时按冲突拒绝，不用旧 realTarget 读新现场。
    const expectedRoot = noLoad ? null : opt('--expect-data-root') ?? (deps.dataRootIdentity ? deps.dataRootIdentity(paths().root) : null);
    const { payload, candidates } = runRecallSelection(query, wikiNeed, noLoad);
    if (wikiPage === null) {
      return json({
        status: 'ok',
        command: 'recall',
        query,
        wikiNeed,
        library: payload.library,
        memoryContext: payload.memoryContext,
        selectionAudit: payload.selectionAudit,
        wiki: payload.wiki,
      });
    }
    // 读页：成员资格按本次 selection 重算判定（无跨调用缓存）。
    const match = candidates.find((item) => item.link === wikiPage);
    if (!match) {
      throw Error(`PSM_RECALL_STALE: 候选 ${wikiPage} 不在本轮召回结果内；请重跑 recall 获取新候选（stale-candidate）`);
    }
    // 同根身份复核：候选解析时的库身份必须仍是当前身份（含 --expect-data-root
    // 显式绑定，与写路径 CAS 同语义）。
    if (expectedRoot !== null && deps.dataRootIdentity && deps.dataRootIdentity(paths().root) !== expectedRoot) {
      throw Error('PSM_CONFLICT: 所选库目录已变化，候选失效；请重跑 recall 重新预览');
    }
    // 直读用候选已解析的 realTarget（同一次 selection 已过双重 realpath 边界
    // 与根身份复核）；不再二次拼接前缀——直达链接的 link 本就是 memory.md
    // 相对形态（可含 wiki/ 前缀），索引候选是固定根内相对形态。
    const content = readBoundedWikiPage(match.realTarget);
    if (content === null) {
      throw Error(`PSM_ERROR: 候选 ${wikiPage} 超过 64 KiB 读取上限或读取不完整，拒绝截断交付（超限）`);
    }
    return json({ status: 'read', command: 'recall', query, wikiNeed, path: wikiPage, content, executionAuthorized: false });
  }

  /**
   * wiki save：显式 Wiki 写入（references/cli-contract.md「Wiki 写入」）。
   * - 预览（不带 --apply）：只读、零写入，只回报提案与绑定现场算出的 revision。
   * - 应用（--apply <revision>）：在既有 memory.lock 内复核库有效与库根身份，
   *   再由 wiki-save 比对批准的 revision；失配零持久化写入。
   * 有效库才可继续；不接自动保存、评分或表单；写入不改短记忆与证据账本。
   */
  async function wikiCommand() {
    const sub = args[1];
    if (sub !== 'save') throw Error('未知 wiki 子命令（当前只支持 save）');
    const proposalFile = opt('--proposal-file');
    if (!proposalFile) throw Error('wiki save 需要 --proposal-file <file>');
    if (typeof createWikiSave !== 'function') throw Error('wiki save 不可用：缺少 Wiki 写入实现');
    const p = paths();
    // 写路径门禁：只有有效库可继续（缺库/半初始化/损坏库一律拒绝，不建库）。
    const state = libraryState();
    if (state.state !== 'valid') throw libraryGateError(state, '拒绝 Wiki 保存');
    const raw = JSON.parse(fs.readFileSync(path.resolve(proposalFile), 'utf8'));
    // 绑定所选库目录身份：预览与应用都按同一身份算 revision，跨调用漂移即失配。
    const expectedRoot = deps.dataRootIdentity ? deps.dataRootIdentity(p.root) : null;
    const saver = createWikiSave(p.root, expectedRoot, raw);
    const approvedRevision = opt('--apply');
    if (approvedRevision === null) {
      // 预览：只读、零写入（不建固定根目录、不建索引、不落任何文件）。
      return json(await saver.preview());
    }
    // 应用：持既有 memory.lock，在锁内复核库有效与库根身份，再比 revision。
    const lease = acquireMemoryLockSync(p.root, baseOpt());
    try {
      const locked = libraryState();
      if (locked.state !== 'valid') throw libraryGateError(locked, '拒绝 Wiki 保存');
      if (expectedRoot !== null && deps.dataRootIdentity && deps.dataRootIdentity(p.root) !== expectedRoot) {
        throw Error('PSM_CONFLICT: 所选库目录已变化，须重新预览并确认');
      }
      const result = await saver.apply(approvedRevision);
      json(result);
      if (result.status === 'partial-failure') {
        // 部分失败不得说成功：正文已写但索引未完成，如实报告并非零退出；
        // 用 exitCode 而非 process.exit，保证 finally 释放库锁。
        console.error(`PSM_ERROR: ${result.message || 'Wiki 正文已写但索引未完成'}`);
        process.exitCode = 1;
      }
      return result;
    } finally { lease.release(); }
  }

  function read() {
    // 读路径按库状态降级：缺库说明「未使用项目记忆」并给出接入方法（不中断任务）；
    // 半初始化与核心损坏都停读——前者只给只读诊断，后者指出失败点。
    const state = libraryState();
    if (state.state === 'missing') {
      console.log(`PSM_LIBRARY_MISSING: ${libraryNotice(state)}`);
      return;
    }
    if (state.state === 'half_initialized') die(libraryNotice(state));
    if (state.state === 'corrupt') die(libraryNotice(state));
    const model = loadStore(); const ledger = readLedger(paths().root, baseOpt()); const errors = validateModel(model); if (errors.some((x) => x.impact === 'fatal')) die(errors.map((x) => x.message).join('；')); const invalid = new Set(errors.filter((x) => x.kind === 'record').map((x) => x.id)); const wanted = new Set((opt('--ids') || '').split(',').filter(Boolean)); const wantedGroups = new Set((opt('--group') || '').split(',').filter(Boolean)); const wantedTags = new Set((opt('--tag') || '').split(',').filter(Boolean)); const type = opt('--type'); const visible = model.records.filter((x) => x.status === 'active' && !invalid.has(x.id) && (!wantedTags.size || x.tags.some((tag) => wantedTags.has(tag))) && (!wanted.size || wanted.has(x.id)) && (!wantedGroups.size || wantedGroups.has(x.group)) && (!type || x.type === type)); let lastGroup = Symbol('none'); for (const record of visible) { const version = recordVersion(record); const projection = projectEvents(ledger.events, record.id, version); if (record.group !== lastGroup) { const group = model.groups.find((x) => x.id === record.group); if (group) console.log(`## ${group.title}`); lastGroup = record.group; } console.log(`[${record.id}][${TYPE_LABEL[record.type]}] ${record.content}`); } }
  function add() { requireWritableLibrary(); const type = opt('--type'); if (!TYPES.has(type)) throw Error('--type 必须是合法类型'); const model = loadStore(); mustWritable(model); const group = opt('--group'); if (group && !model.groups.some((x) => x.id === group)) throw Error(`未知分组: ${group}`); const id = newId(model); model.records.push({ id, type, status: 'active', positive: 0, negative: 0, created_at: timestamp(), last_scored_at: '', content: contentInput(), group }); save(model); console.log(id); }
  function update() {
    requireWritableLibrary();
    const model = loadStore(); mustWritable(model); const record = find(model, args[1]);
    expectRecordVersion(model, record.id);
    const old = projectRecord(paths().root, record, baseOpt());
    record.content = contentInputFor(model, record.id);
    if (has('--keep-score')) {
      appendEvent(paths().root, {
        record_id: record.id,
        record_version: recordVersion(record),
        task_id: `manual-${process.pid}`,
        kind: 'projection_repair',        source: 'system',
        projection: { positive: old.positive, negative: old.negative },
      }, baseOpt());
    } else {
      record.positive = 0; record.negative = 0; record.last_scored_at = '';
    }
    save(model); console.log(record.id);
  }
  function score(mode) {
    requireWritableLibrary();
    const model = loadStore();
    mustWritable(model);
    const record = find(model, args[1]);
    const version = recordVersion(record);
    const common = { record_id: record.id, record_version: version, task_id: opt('--task-id') || `manual-${process.pid}`, event_id: opt('--event-id') || undefined, observed_at: opt('--observed-at') || undefined };
    let input;
    if (mode === 'reset') {
      input = { ...common, kind: 'projection_reset', source: 'system' };
    } else if (mode === 'repair') {
      const positive = Number(opt('--positive')); const negative = Number(opt('--negative'));
      if (!Number.isSafeInteger(positive) || positive < 0 || !Number.isSafeInteger(negative) || negative < 0) throw Error('评分必须为非负整数');
      input = { ...common, kind: 'projection_repair', source: 'system', projection: { positive, negative } };
    } else {
      const vote = args[2];
      if (vote !== '+1' && vote !== '-1') throw Error('日常评分只接受 +1 或 -1');
      input = { ...common, kind: vote === '+1' ? 'human_positive' : 'human_negative', source: 'manual' };
    }
    appendEvent(paths().root, input, baseOpt());
    save(model);
    json(projectRecord(paths().root, record, baseOpt()));
  }
  function merge() {
    requireWritableLibrary();
    const model = loadStore(); mustWritable(model);
    const keep = opt('--keep'); const remove = opt('--remove');
    if (!keep || !remove || keep === remove) throw Error('merge 的 keep 与 remove 必须为两个不同 ID');
    if (BigInt(keep) >= BigInt(remove)) throw Error('keep 必须是较早的永久 ID');
    const record = find(model, keep); const removed = find(model, remove);
    const keepVersion = recordVersion(record); const removedVersion = recordVersion(removed);
    record.content = contentInputFor(model, keep); record.positive = 0; record.negative = 0; record.last_scored_at = '';
    const mergedVersion = recordVersion(record);
    appendEvent(paths().root, {
      event_id: `merge-${keep}-${remove}-${mergedVersion.slice(0, 16)}`,
      record_id: keep, record_version: mergedVersion, task_id: `merge-${keep}-${remove}`,
      kind: 'merge_lineage', source: 'system', lineage: [
        { record_id: keep, record_version: keepVersion },
        { record_id: remove, record_version: removedVersion },
      ],
    }, baseOpt());
    model.records = model.records.filter((x) => x.id !== remove); save(model); console.log(keep);
  }
  /** Explicit taxonomy writes share the memory lock; never serialize the main store. */
  function saveTaxonomy(makeNext) {
    const p = paths();
    const lease = acquireMemoryLockSync(p.root, baseOpt());
    try {
      const target = path.join(p.base, 'tags.json');
      if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) throw Error('拒绝替换 tags.json 符号链接');
      const current = loadTagTaxonomy(p.root, baseOpt());
      const next = normaliseTaxonomy(makeNext(current));
      const bytes = Buffer.from(JSON.stringify(next, null, 2) + '\n');
      if (bytes.length > 1024 * 1024) throw Error('tags.json 超过 1 MiB，拒绝写入');
      if (fs.existsSync(target)) {
        const original = fs.readFileSync(target);
        if (original.equals(bytes)) return false;
        const backups = path.join(p.base, 'backups');
        fs.mkdirSync(backups, { recursive: true });
        const backup = path.join(backups, `tags-${crypto.randomUUID()}.json`);
        fs.writeFileSync(backup, original, { flag: 'wx' });
        if (!fs.readFileSync(backup).equals(original)) throw Error('标签备份校验失败');
      }
      atomicReplace(target, bytes);
      return true;
    } finally { lease.release(); }
  }
  function tagCatalog(records) {
    const counts = new Map();
    for (const record of records) for (const tag of record.tags || []) counts.set(tag, (counts.get(tag) || 0) + 1);
    return [...counts].sort(([a], [b]) => a.localeCompare(b, 'en')).map(([name, count]) => ({ name, count }));
  }
  function tagsCommand() {
    const sub = args[1] || 'show';
    if (sub === 'apply' || sub === 'set') requireWritableLibrary();
    const model = loadStore();
    const loaded = loadTagTaxonomy(paths().root, baseOpt());
    if (sub === 'show') return json(loaded);
    if (sub === 'suggest') return json(suggestTaxonomy(model.records, loaded));
    if (sub === 'stats') return json({ total_records: model.records.length, tagged_records: model.records.filter((r) => r.tags.length).length, tags: tagCatalog(model.records), diagnostics: loaded.diagnostics });
    mustWritable(model);
    if (sub === 'apply') {
      if (!opt('--plan-file')) throw Error('缺少 --plan-file');
      const plan = normaliseTaxonomy(JSON.parse(fs.readFileSync(path.resolve(opt('--plan-file')), 'utf8')));
      if (Object.keys(plan.overrides).some((id) => !model.records.some((record) => record.id === id))) throw Error('override 引用未知记录');
      return json({ applied: saveTaxonomy(() => plan) });
    }
    if (sub === 'set') {
      find(model, args[2]);
      if (!has('--add') && !has('--remove')) throw Error('必须提供 --add 或 --remove');
      const add = (opt('--add') || '').split(',').filter(Boolean);
      const remove = (opt('--remove') || '').split(',').filter(Boolean);
      return json({ applied: saveTaxonomy((current) => {
        if (!current.enabled) throw Error('分类标准损坏；先用 tags apply 显式修复');
        const next = current.taxonomy;
        const prior = next.overrides[args[2]] || { add: [], remove: [] };
        next.overrides[args[2]] = {
          add: [...new Set([...prior.add.filter((tag) => !remove.includes(tag)), ...add])],
          remove: [...new Set([...prior.remove.filter((tag) => !add.includes(tag)), ...remove])],
        };
        return next;
      }) });
    }
    throw Error('未知 tags 子命令');
  }

  function groups() { const sub = args[1]; requireWritableLibrary(); const model = loadStore(); mustWritable(model); if (sub === 'show') return json({ dimension: model.store.group_dimension, groups: model.groups }); if (sub === 'apply') { const plan = JSON.parse(fs.readFileSync(path.resolve(opt('--plan-file')), 'utf8')); if (!plan.group_dimension || !Array.isArray(plan.groups) || !plan.assignments || typeof plan.assignments !== 'object') throw Error('分组计划必须包含非空 group_dimension、groups、assignments'); const ids = new Set(); for (const g of plan.groups) { if (!g || !/^[a-z0-9][a-z0-9-]*$/.test(g.id) || !g.title || !g.scope || ids.has(g.id)) throw Error('分组计划含非法或重复 group'); ids.add(g.id); } const old = new Set(model.groups.map((x) => x.id)); if ([...old].some((id) => !ids.has(id))) throw Error('groups apply 不得删除既有稳定 group ID'); const recordIds = new Set(model.records.map((x) => x.id)); if (Object.keys(plan.assignments).length !== recordIds.size || Object.keys(plan.assignments).some((id) => !recordIds.has(id))) throw Error('assignments 必须完整且仅覆盖现存记录'); for (const id of recordIds) { const target = plan.assignments[id]; if (target !== null && !ids.has(target)) throw Error(`记录 ${id} 指向未知分组`); } model.groups = plan.groups; model.store.group_dimension = plan.group_dimension; for (const record of model.records) record.group = plan.assignments[record.id]; save(model); return console.log('PSM_GROUPS_APPLIED'); } if (sub === 'rename') { const group = model.groups.find((x) => x.id === args[2]); if (!group) throw Error('未知分组'); group.title = opt('--title') || group.title; group.scope = opt('--scope') || group.scope; save(model); return console.log('PSM_GROUP_RENAMED'); } if (sub === 'move') { const target = opt('--to'); if (target !== null && !model.groups.some((x) => x.id === target)) throw Error('未知目标分组'); for (const id of (opt('--ids') || '').split(',').filter(Boolean)) find(model, id).group = target; save(model); return console.log('PSM_GROUP_MOVED'); } throw Error('未知 groups 子命令'); }
  function sha(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }
  function legacySource() {
    const file = paths().legacy; const bytes = fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0);
    const text = bytes.toString('utf8'); const split = /(?:\r?\n)[ \t]*(?:\r?\n)/g; const items = []; let start = 0; let match;
    while ((match = split.exec(text))) { const raw = text.slice(start, match.index); if (raw.trim()) { const begin = Buffer.byteLength(text.slice(0, start)); const end = Buffer.byteLength(text.slice(0, match.index)); const segment = bytes.subarray(begin, end); items.push({ start: begin, end, bytes: segment, source_hash: sha(segment) }); } start = match.index + match[0].length; }
    const tail = text.slice(start); if (tail.trim()) { const begin = Buffer.byteLength(text.slice(0, start)); items.push({ start: begin, end: bytes.length, bytes: bytes.subarray(begin), source_hash: sha(bytes.subarray(begin)) }); }
    return { bytes, snapshot: sha(bytes), items };
  }
  function writePrepared(file, bytes) { const temp = `${file}.psm-${process.pid}-${Date.now()}.tmp`; fs.writeFileSync(temp, bytes); return temp; }
  function legacy() { const sub = args[1]; const source = legacySource(); if (sub === 'scan') return json({ snapshot: source.snapshot, items: source.items.map((item, i) => ({ temporary_id: `U${String(i + 1).padStart(3, '0')}`, source_hash: item.source_hash, content: item.bytes.toString('utf8') })) }); if (sub !== 'migrate') throw Error('未知 legacy 子命令'); requireWritableLibrary(); const plan = JSON.parse(fs.readFileSync(path.resolve(opt('--plan-file')), 'utf8')); if (plan.snapshot !== source.snapshot || !Array.isArray(plan.items)) throw Error('legacy 计划快照不匹配或缺少 items'); const seen = new Set();
    for (const item of plan.items) { const index = Number(String(item.temporary_id).slice(1)) - 1; const sourceItem = source.items[index]; if (!/^U\d{3,}$/.test(item.temporary_id) || seen.has(item.temporary_id)) throw Error('temporary_id 必须唯一'); seen.add(item.temporary_id); if (!sourceItem || sourceItem.source_hash !== item.source_hash) throw Error(`legacy 原始范围或 hash 不匹配: ${item.temporary_id}`); }
    const model = loadStore(); mustWritable(model); const removed = []; const result = [];
    for (const item of plan.items) { const index = Number(item.temporary_id.slice(1)) - 1; if (!TYPES.has(item.type) || !item.content || (item.group && !model.groups.some((x) => x.id === item.group))) { result.push({ temporary_id: item.temporary_id, ok: false, reason: '类型、正文或分组非法' }); continue; }
      const contractErrors = contentContractErrors(item.content);
      if (contractErrors.length) { result.push({ temporary_id: item.temporary_id, ok: false, reason: `新正文不符合单行契约：${contractErrors.join('；')}` }); continue; }
      const id = newId(model); model.records.push({ id, type: item.type, status: 'active', positive: 0, negative: 0, created_at: timestamp(), last_scored_at: '', content: String(item.content).trim(), group: item.group || null }); removed.push(source.items[index]); result.push({ temporary_id: item.temporary_id, ok: true, id }); }
    // Validate both output bytes before either durable replacement; legacy is renamed first so memory is never ahead of it.
    mustWritable(model); const newMemory = Buffer.from(serialize(model), 'utf8'); const pieces = []; let cursor = 0; for (const item of [...removed].sort((a, b) => a.start - b.start)) { pieces.push(source.bytes.subarray(cursor, item.start)); cursor = item.end; } pieces.push(source.bytes.subarray(cursor)); const newLegacy = Buffer.concat(pieces);
    const p = paths(); const legacyTemp = writePrepared(p.legacy, newLegacy); const memoryTemp = writePrepared(p.memory, newMemory); try { fs.renameSync(legacyTemp, p.legacy); fs.renameSync(memoryTemp, p.memory); } catch (e) { if (fs.existsSync(legacyTemp)) fs.unlinkSync(legacyTemp); if (fs.existsSync(memoryTemp)) fs.unlinkSync(memoryTemp); throw e; } json(result); }
  function evidence() {
    const sub = args[1];
    if (sub === 'validate') return json(validateLedger(paths().root, baseOpt()));
    if (sub === 'inspect') {
      return json(inspectLedger(paths().root, {
        event_id: opt('--event-id'), record_id: opt('--record-id'), record_version: opt('--record-version'),
      }, baseOpt()));
    }
    if (sub === 'migrate') {
      // 账本写入属于库内写入：只有有效库可迁移，缺库/半初始化/损坏库一律拒绝。
      requireWritableLibrary();
      const model = loadStore();
      const errors = writeErrors(model);
      if (errors.length) throw Error(`拒绝迁移损坏库: ${errors.map((x) => x.message).join('；')}`);
      initializeLedger(paths().root, baseOpt());
      const result = migrateLegacyScores(paths().root, model.records, baseOpt());
      save(model);
      return json(result);
    }
    if (sub === 'append') {
      requireWritableLibrary();
      const model = loadStore();
      mustWritable(model);
      const supplied = opt('--event-json');
      let payload = {};
      if (supplied) {
        try { payload = JSON.parse(supplied); } catch (error) { throw Error(`event-json 不是合法 JSON: ${error.message}`); }
      }
      const recordId = String(payload.record_id || payload.recordId || opt('--record-id') || '');
      if (!recordId) throw Error('evidence append 必须提供 --record-id');
      const record = find(model, recordId);
      const input = {
        ...payload,
        event_id: payload.event_id || opt('--event-id') || undefined,
        record_id: recordId,
        record_version: payload.record_version || payload.recordVersion || opt('--record-version') || recordVersion(record),
        task_id: payload.task_id || payload.taskId || opt('--task-id') || `manual-${process.pid}`,
        kind: payload.kind || opt('--kind') || '',
        observed_at: payload.observed_at || payload.observedAt || opt('--observed-at') || undefined,
        source: payload.source || opt('--source') || 'manual',
      };
      if (opt('--quantity') !== null) input.quantity = Number(opt('--quantity'));
      if (opt('--projection') !== null) {
        try { input.projection = JSON.parse(opt('--projection')); } catch (error) { throw Error(`projection 不是合法 JSON: ${error.message}`); }
      }
      const result = appendEvent(paths().root, input, baseOpt());
      save(model);
      return json(result);
    }
    throw Error('未知 evidence 子命令');
  }
  function config() {
    const sub = args[1]; const parsed = loadConfig();
    if (sub === 'show') return json({ ...parsed, auto_enabled: parsed.errors.length === 0 ? parsed.config : { auto_load: false, auto_save: false, auto_rate: false, load_mode: 'off' } });
    if (sub === 'validate') { if (parsed.errors.length) throw Error(parsed.errors.map((x) => x.message).join('；')); return console.log('PSM_CONFIG_VALID'); }
    if (sub === 'set') {
      // 配置写入属于库内写入：缺库拒绝（不得顺带建库），损坏库只读诊断。
      requireLibraryPresent('config set');
      if (parsed.errors.length) throw Error('配置损坏；先运行 config repair 或 reset');
      requireWritableLibrary();
      const key = args[2]; const value = args[3];
      if (!Object.hasOwn(CONFIG_DEFAULT, key) || value === undefined) throw Error('未知配置键或缺少值');
      const candidate = { ...parsed.config, [key]: value };
      const checked = parseConfig(configText({ ...parsed.config, [key]: key === 'version' || key.startsWith('max_') ? Number(value) : key.startsWith('min_') ? Number(value) : value }), false);
      if (checked.errors.length) throw Error(checked.errors.map((x) => x.message).join('；'));
      parsed.config[key] = checked.config[key]; fs.writeFileSync(paths().config, configText(parsed.config)); return console.log('PSM_CONFIG_UPDATED');
    }
    if (sub === 'reset') { requireLibraryPresent('config reset'); fs.writeFileSync(paths().config, configText(CONFIG_DEFAULT)); return console.log('PSM_CONFIG_RESET'); }
    if (sub === 'repair') {
      requireLibraryPresent('config repair');
      if (parsed.errors.some((x) => x.impact === 'fatal')) return json({ applied: false, repair_preview: { ...CONFIG_DEFAULT, auto_load: false, auto_save: false, auto_rate: false }, reason: parsed.errors.map((x) => x.message), apply: '运行 config reset 显式重置' });
      fs.writeFileSync(paths().config, configText(parsed.config)); return console.log('PSM_CONFIG_REPAIRED');
    }
    throw Error('未知 config 子命令');
  }
  // --- cache (跨会话暂存区) -----------------------------------------------
  // 自动流程（auto_save / auto_rate）只写 cache；cache 进记忆库的唯一入口是
  // `cache apply`（skill 层 `-c`）。cache 与记忆库用独立的 cache.lock 分层：
  // cache.lock → memory.lock，绝不反向。
  const CACHE_IGNORE_START = '# >>> project-self-memory cache >>>';
  const CACHE_IGNORE_END = '# <<< project-self-memory cache <<<';

  function ensureCacheIgnored(root) {
    const file = path.join(root, '.gitignore');
    // 运行时产物一律不入库：暂存区、锁文件与备份目录。
    // 屏蔽路径跟随实际选中的库目录（工单 14）：新库是 .psm/，旧库是 .project-self-memory/。
    const slot = path.basename(paths().base);
    const block = `${CACHE_IGNORE_START}\n# 运行时产物：跨会话暂存与并发锁，不入版本库\n/${slot}/cache.jsonl\n/${slot}/cache.lock\n/${slot}/memory.lock\n/${slot}/evidence.lock\n/${slot}/backups\n${CACHE_IGNORE_END}\n`;
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const from = current.indexOf(CACHE_IGNORE_START);
    const to = current.indexOf(CACHE_IGNORE_END);
    let next;
    if (from >= 0 && to > from) next = current.slice(0, from) + block + current.slice(to + CACHE_IGNORE_END.length).replace(/^\n/, '');
    else if (current.trim()) next = `${current.replace(/\s*$/, '\n')}\n${block}`;
    else next = block;
    if (next !== current) fs.writeFileSync(file, next);
  }

  /**
   * 读当前记忆库与其版本快照。
   * 库不可读时 model 为 null：stale 判定记为未知（null），不猜。
   */
  function cacheStoreSnapshot() {
    let model = null;
    try { model = loadStore(); } catch { model = null; }
    const versions = model ? new Map(model.records.map((record) => [record.id, recordVersion(record)])) : null;
    return { model, versions };
  }

  function cacheEntryIndex(entries, id) {
    const index = entries.findIndex((entry) => entry.event_id === id);
    if (index < 0) throw Error(`不存在 cache 条目: ${id}`);
    return index;
  }

  /** 读 cache 内容；库不可用时 stale 记为 null（未知，不猜）。 */
  function cacheTargetSnapshot(model, refid) {
    const record = model ? model.records.find((item) => item.id === refid) : null;
    if (!record) return { exists: false, record_version: null, content: '', type: null };
    return { exists: true, record_version: recordVersion(record), content: String(record.content || ''), type: record.type };
  }

  function cacheAdd() {
    // 暂存区写在记忆库目录里：缺库时不得顺带建库或建暂存文件。
    requireWritableLibrary();
    const op = opt('--op');
    if (!CACHE_OPS.has(op)) throw Error('--op 必须是 add/update/delete/+1/-1');
    const source = String(opt('--source') || 'manual');
    const target = opt('--target') || null;
    const model = loadStore();
    let payload = null;
    let targetVersion = null;
    let baseContent = null;
    if (op === 'add' || op === 'update') {
      const content = contentInput(); // 单行契约：改写失败的候选不入 cache
      const recordType = op === 'add' ? opt('--record-type') : null;
      if (op === 'add' && !TYPES.has(recordType)) throw Error('--record-type 必须是合法类型');
      const group = op === 'add' ? (opt('--group') || null) : null;
      if (group && !model.groups.some((item) => item.id === group)) throw Error(`未知分组: ${group}`);
      payload = { content, record_type: recordType, group };
    }
    if (op !== 'add') {
      if (!target) throw Error(`${op} 必须提供 --target`);
      const record = model.records.find((item) => item.id === target);
      if (!record) throw Error(`不存在记录: ${target}`);
      targetVersion = recordVersion(record);
      // 原基准正文：暂存时的目标正文，供 -c 展示「原正文 vs 新正文」与失效对照。
      baseContent = String(record.content || '');
    }
    const evidenceJson = opt('--evidence-json');
    const evidenceFile = opt('--evidence-file');
    const evidence = evidenceJson
      ? normaliseEvidence(JSON.parse(evidenceJson))
      : (evidenceFile ? normaliseEvidence(JSON.parse(fs.readFileSync(path.resolve(evidenceFile), 'utf8'))) : normaliseEvidence(null));
    const fingerprint = op === 'add' || op === 'update'
      ? payloadFingerprint(payload)
      : '';
    const eventId = cacheEventId({ type: op, target_refid: target || '', fingerprint, source });
    const entry = normaliseEntry({
      event_id: eventId, type: op, target_refid: target, target_record_version: targetVersion,
      base_content: baseContent, payload, evidence, source, created_at: timestamp(),
      processed_at: null, status: 'pending',
    });
    const lease = acquireLockSync(cachePaths(paths().root, baseOpt()).lock);
    try {
      const entries = readCache(paths().root, baseOpt());
      const existing = entries.find((item) => item.event_id === eventId);
      if (existing) return json({ event_id: eventId, status: existing.status, duplicate: true });
      entries.push(entry);
      writeCache(paths().root, entries, baseOpt());
      return json({ event_id: eventId, status: 'pending', duplicate: false });
    } finally { lease.release(); }
  }

  function cacheList() {
    const entries = readCache(paths().root, baseOpt());
    const scoped = entries.filter((entry) => entry.status === 'pending');
    const { model, versions } = cacheStoreSnapshot();
    const derived = deriveStale(scoped, versions);
    const groups = groupEntries(derived).map((group) => ({
      ...group,
      current: group.refid ? cacheTargetSnapshot(model, group.refid) : null,
    }));
    const warning = scoped.length > PENDING_WARNING_THRESHOLD
      ? `pending 条目过多（${scoped.length} > ${PENDING_WARNING_THRESHOLD}），建议尽快处理或 prune`
      : null;
    if (warning) console.error(`PSM_WARNING: ${warning}`);
    return json({ version: CACHE_VERSION, count: scoped.length, warning, groups });
  }

  function cacheShow() {
    const entries = readCache(paths().root, baseOpt());
    const index = cacheEntryIndex(entries, args[2]);
    const entry = entries[index];
    const { model, versions } = cacheStoreSnapshot();
    const [derived] = deriveStale([entry], versions);
    return json({
      ...derived,
      current: derived.target_refid ? cacheTargetSnapshot(model, derived.target_refid) : null,
    });
  }

  /**
   * 标 discarded：只允许从 pending 走，不覆盖已落库条目。
   * `cache discard <id>` 与 `cache apply --id <id> --decision discard` 共用此实现。
   */
  function cacheMarkDiscarded(id) {
    requireWritableLibrary();
    const lease = acquireLockSync(cachePaths(paths().root, baseOpt()).lock);
    try {
      const entries = readCache(paths().root, baseOpt());
      const index = cacheEntryIndex(entries, id);
      const entry = entries[index];
      if (entry.status === 'applied') throw Error(`cache 条目已落库，不能再丢弃: ${id}`);
      if (entry.status !== 'discarded') {
        entries[index] = { ...entry, status: 'discarded', processed_at: timestamp() };
        writeCache(paths().root, entries, baseOpt());
      }
      return json({ event_id: id, status: 'discarded' });
    } finally { lease.release(); }
  }

  /**
   * 落库正文：优先用 `--content-file` 提供的「改写后写入」版本，
   * 否则用条目里暂存的正文。两条路径都在落库这一刻再过一次单行契约校验。
   */
  function cacheLandingContent(entry) {
    const content = opt('--content-file') === null ? entry.payload.content : contentInput();
    assertContentContract(content);
    return content;
  }

  function cacheApply() {
    requireWritableLibrary();
    const id = opt('--id');
    const decision = opt('--decision');
    if (!id) throw Error('必须提供 --id');
    if (decision !== 'write' && decision !== 'discard') throw Error('--decision 必须是 write 或 discard');
    if (decision === 'discard') return cacheMarkDiscarded(id);
    const lease = acquireLockSync(cachePaths(paths().root, baseOpt()).lock);
    try {
      const entries = readCache(paths().root, baseOpt());
      const index = cacheEntryIndex(entries, id);
      const entry = entries[index];
      if (entry.status !== 'pending') throw Error(`cache 条目不是 pending（${entry.status}），拒绝落库: ${id}`);
      const model = loadStore();
      mustWritable(model);
      // 失效判定：目标记录在暂存后被改或被删，不得直接落库。
      if (entry.target_refid) {
        const record = model.records.find((item) => item.id === entry.target_refid);
        if (!record) throw Error(`PSM_CONFLICT: 目标记录已不存在（${entry.target_refid}）；请基于现状重新评估`);
        if (recordVersion(record) !== entry.target_record_version) throw Error(`PSM_CONFLICT: 目标记录已变更（${entry.target_refid}）；请基于现状重新评估`);
      }
      const result = cacheWriteThrough(entry, model);
      const next = entries.slice();
      next[index] = { ...entry, status: 'applied', processed_at: timestamp() };
      writeCache(paths().root, next, baseOpt());
      return json({ event_id: id, status: 'applied', ...result });
    } finally { lease.release(); }
  }

  /** 把一条 cache 条目落到记忆库；走与 CLI add/update/score 相同的写入栈。 */
  function cacheWriteThrough(entry, model) {
    if (entry.type === 'add') {
      const content = cacheLandingContent(entry);
      const id = newId(model);
      model.records.push({
        id, type: entry.payload.record_type, status: 'active', positive: 0, negative: 0,
        created_at: timestamp(), last_scored_at: '', content, group: entry.payload.group,
      });
      save(model);
      return { record_id: id, record_version: recordVersion(model.records[model.records.length - 1]) };
    }
    if (entry.type === 'update') {
      const record = find(model, entry.target_refid);
      record.content = cacheLandingContent(entry);
      // 与 CLI update 一致：正文变更后 record_version 变化，旧投影不再适用。
      record.positive = 0; record.negative = 0; record.last_scored_at = '';
      save(model);
      return { record_id: record.id, record_version: recordVersion(record) };
    }
    if (entry.type === 'delete') {
      const record = find(model, entry.target_refid);
      model.records = model.records.filter((item) => item.id !== record.id);
      save(model);
      return { record_id: record.id, deleted: true };
    }
    const record = find(model, entry.target_refid);
    const version = recordVersion(record);
    const positive = entry.type === '+1';
    const kind = entry.evidence.kind && (positive
      ? ['applied_success', 'still_valid', 'human_positive'].includes(entry.evidence.kind)
      : ['applied_failure', 'human_negative'].includes(entry.evidence.kind))
      ? entry.evidence.kind
      : (positive ? 'human_positive' : 'human_negative');
    const taskId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(entry.source) ? entry.source : 'cache';
    // 账本事件在记忆库写入之前落盘，因此先做乐观并发预检：
    // 基线已被外部改动时直接拒绝，不留下半条账本事件。
    assertBaselineFresh(model);
    appendEvent(paths().root, {
      event_id: `cache-apply-${entry.event_id}`,
      record_id: record.id,
      record_version: version,
      task_id: taskId,
      kind,
      // source 沿用账本既有约定：自动来源的 kind 记 automatic，人工的记 manual。
      source: AUTOMATIC_EVIDENCE_KINDS.has(kind) ? 'automatic' : 'manual',
      observed_at: entry.evidence.observed_at || undefined,
    }, baseOpt());
    save(model);
    return { record_id: record.id, evidence_kind: kind };
  }

  function cachePrune() {
    requireWritableLibrary();
    const olderThan = opt('--older-than');
    const days = olderThan === null ? null : Number(String(olderThan).replace(/d$/, ''));
    if (days !== null && (!Number.isFinite(days) || days < 0)) throw Error('--older-than 必须是天数（如 7d）');
    const lease = acquireLockSync(cachePaths(paths().root, baseOpt()).lock);
    try {
      const entries = readCache(paths().root, baseOpt());
      const { model, versions } = cacheStoreSnapshot();
      const derived = deriveStale(entries, versions);
      const cutoff = days === null ? null : Date.now() - days * 86400000;
      const kept = [];
      const removed = [];
      for (const [index, entry] of entries.entries()) {
        // stale 是读时派生态，不写回磁盘；判定只用于决定是否清理。
        const processed = entry.status === 'applied' || entry.status === 'discarded' || derived[index].stale === true;
        // 阈值从「已处理时刻」起算（卡 03「超 N 天已处理」）；未处理的条目按暂存时刻起算。
        const since = entry.processed_at || entry.created_at;
        const oldEnough = cutoff === null || Date.parse(since) <= cutoff;
        if (processed && oldEnough) removed.push(entry.event_id);
        else kept.push(entry);
      }
      if (removed.length) writeCache(paths().root, kept, baseOpt());
      return json({ removed: removed.length, kept: kept.length, removed_ids: removed });
    } finally { lease.release(); }
  }

  /**
   * 旧暂存子命令退役报停（spec §6.3，工单10）：写语境的 cache 子命令一律明确
   * 失败并给新版用法——不转换成直接写入或任务，不执行附带任务，不触碰旧候选
   * 文件（不标记、不落库、不清理）。退役发生在任何读库、取锁、写盘之前。
   * cache list / cache show 保留为只读复核入口（spec §6.5：用户点名才只读复核）。
   */
  function retireCacheWriteCommand(sub) {
    throw Error(`暂存子命令已退役（cache ${sub}）：新版不再提供暂存或批量落库，旧候选文件保持原状。`
      + '内容与使用反馈一律经任务收尾确认直写（自然语言收尾或 MemorySession 收尾预览勾选）；'
      + '旧候选如需只读复核，用 cache list / cache show 查看，确认走新版收尾流程。');
  }

  function cacheCommand() {
    const sub = args[1] || 'list';
    // 写语境子命令：在一切执行前统一报停（不读库、不取锁、不动文件）。
    if (['add', 'apply', 'discard', 'prune'].includes(sub)) return retireCacheWriteCommand(sub);
    if (sub === 'list') return cacheList();
    if (sub === 'show') return cacheShow();
    throw Error('未知 cache 子命令；写语境子命令（add/apply/discard/prune）已随暂存流程退役，'
      + '仅保留只读的 list / show 用于旧候选复核');
  }

  async function main() { const command = args[0]; try { if (command === 'init') return initialize(); if (command === 'validate') return validate(); if (command === 'diagnose') return diagnose(); if (command === 'library-status') return libraryStatus(); if (command === 'recall') return recallCommand(); if (command === 'wiki') return await wikiCommand(); if (command === 'read') return read(); if (command === 'preview') return preview(); if (command === 'runtime') return runtimeCommand(); if (command === 'tags') return tagsCommand(); if (command === 'catalog') { validateLedger(paths().root, baseOpt()); const model = loadStore(); const invalid = new Set(validateModel(model).filter((x) => x.kind === 'record').map((x) => x.id)); if (opt('--by') === 'tag') { const active = model.records.filter((r) => r.status === 'active' && !invalid.has(r.id)); const result = tagCatalog(active); if (!result.length) console.error(`PSM_CATALOG: ${JSON.stringify({ mode: 'tag', tag_count: 0, record_count: active.length, next_command: active.length ? null : 'init' })}`); return json(result); } const active = model.records.filter((r) => r.status === 'active' && !invalid.has(r.id)); const groups = model.groups.map((g) => ({ ...g, count: active.filter((r) => r.group === g.id).length })); if (!groups.length) console.error(`PSM_CATALOG: ${JSON.stringify({ mode: 'group', group_count: 0, record_count: active.length, next_command: active.length ? 'catalog --by tag' : 'init' })}`); return json(groups); } if (command === 'inspect') { const model = loadStore(); if (has('--legacy')) { const source=legacySource(); return json({ snapshot: source.snapshot, items: source.items.map((item, i) => ({ temporary_id: `U${String(i + 1).padStart(3, '0')}`, source_hash: item.source_hash, content: item.bytes.toString('utf8') })) }); } validateLedger(paths().root, baseOpt()); if (/^\d/.test(args[1] || '')) return json(projectRecord(paths().root, find(model, args[1]), baseOpt())); if (has('--trim-candidates')) return json(model.records.map((r) => projectRecord(paths().root, r, baseOpt())).filter((r) => r.positive - r.negative < 0 || (r.negative >= 3 && r.negative >= r.positive))); return json(has('--groups') ? model.groups : model); } if (command === 'add') return add(); if (command === 'update') return update(); if (command === 'status') { requireWritableLibrary(); const m=loadStore(); mustWritable(m); const r=find(m,args[1]); expectRecordVersion(m, r.id); if(!STATUS.has(args[2])) throw Error('状态非法'); r.status=args[2]; save(m); return console.log(r.id); } if (command === 'delete') { requireWritableLibrary(); const m=loadStore(); mustWritable(m); const ids=new Set((opt('--ids')||'').split(',').filter(Boolean)); if (opt('--expect-version') !== null) { if (ids.size !== 1) throw Error('--expect-version 只支持单 ID 删除'); expectRecordVersion(m, [...ids][0]); } m.records=m.records.filter((r)=>!ids.has(r.id)); save(m); return console.log('PSM_DELETED'); } if (command === 'score') return score('normal'); if (command === 'score-reset') return score('reset'); if (command === 'score-repair') return score('repair'); if (command === 'merge') return merge(); if (command === 'groups' || command === 'group') return groups(); if (command === 'legacy') return legacy(); if (command === 'evidence' || command === 'migrate-evidence') return evidence(); if (command === 'cache') return cacheCommand(); if (command === 'config') return config(); if (command === 'viewer') return viewerCommand(); if (command === 'migrate-schema') { const model=loadStore(); if(model.store?.version === '1') return console.log('PSM_NO_MIGRATION: 当前已是 v1，无可迁移前版'); throw Error('未知或未来结构化版本不能迁移'); } throw Error('未知命令'); } catch (e) { die(e.message); } }

  /**
   * 唯一入口：注入参数后运行一次命令。
   * 参数解析放在这里，命令实现继续沿用模块级的 args/opt/has 绑定。
   */
  async function run(argv) {
    raw = Array.isArray(argv) ? argv.slice() : [];
    args = raw.filter((v, i) => !['--project-root', '--expect-data-root'].includes(v)
      && !['--project-root', '--expect-data-root'].includes(raw[i - 1]));
    opt = (name) => { const i = raw.indexOf(name); return i < 0 ? null : raw[i + 1]; };
    has = (name) => args.includes(name);
    return main();
  }

  /**
   * 内置选址（缺省实现，仅在调用方未注入时使用）：与 scripts/data-root.mjs 同语义。
   * 正常路径由入口注入统一选址模块，避免两份语义漂移。
   */
  function builtinSelectDataRoot(projectRoot) {
    const root = path.resolve(projectRoot || process.cwd());
    const legacyDir = path.join(root, '.project-self-memory');
    const newDir = path.join(root, '.psm');
    const diagnostics = [];
    const classify = (dir) => {
      try {
        const st = fs.lstatSync(dir);
        if (st.isSymbolicLink()) return 'symlink';
        if (st.isDirectory()) return 'dir';
        return 'unusable';
      } catch (error) {
        return error.code === 'ENOENT' ? 'missing' : 'unusable';
      }
    };
    const legacyKind = classify(legacyDir);
    const newKind = classify(newDir);
    const coexistence = { used: legacyDir, unused: newDir, note: '两库并存：继续使用旧库，不动 .psm/。不合并、不搬动、不删除数据。' };
    if (legacyKind === 'dir') {
      let entries = [];
      let unreadable = null;
      try { entries = fs.readdirSync(legacyDir); } catch (error) { unreadable = `${error.code ?? 'EUNKNOWN'}: ${error.message}`; }
      if (unreadable) {
        diagnostics.push({ severity: 'unusable', dir: legacyDir, issue: `旧库目录不可读取（${unreadable}）`, handling: '停用记忆、只读诊断；不静默切换到 .psm。' });
        return { slot: 'legacy', dir: legacyDir, diagnostics, coexistence: null };
      }
      if (!entries.length) {
        // 空旧目录：目录已存在即沿用旧槽；缺库判定交给 libraryState（§2 状态表）。
        diagnostics.push({ severity: 'info', dir: legacyDir, issue: '旧库目录存在但完全为空', handling: '按 §2 缺库处理（提示接入）；目录已存在即沿用，不改选 .psm。' });
        return { slot: 'legacy', dir: legacyDir, diagnostics, coexistence: newKind === 'dir' ? coexistence : null };
      }
      const required = ['memory.md', 'config.yaml', 'evidence.jsonl'];
      const missing = required.filter((f) => { try { return !fs.statSync(path.join(legacyDir, f)).isFile(); } catch { return true; } });
      if (missing.length) {
        diagnostics.push({ severity: 'half-initialized', dir: legacyDir, issue: `旧库非空但核心文件不全（缺 ${missing.join('、')}）`, handling: '半初始化处理：停用记忆、只读诊断；仅显式接入符合续建条件时补缺，不静默切换到 .psm。' });
      }
      return { slot: 'legacy', dir: legacyDir, diagnostics, coexistence: newKind === 'dir' ? coexistence : null };
    }
    if (legacyKind === 'symlink' || legacyKind === 'unusable') {
      diagnostics.push({
        severity: 'unusable', dir: legacyDir,
        issue: legacyKind === 'symlink' ? '旧库路径是符号链接，不是普通目录，不能安全当库目录使用' : '旧库路径存在但不是普通目录',
        handling: '停用记忆、只读诊断；不静默切换到 .psm。',
      });
      return { slot: 'legacy', dir: legacyDir, diagnostics, coexistence: null };
    }
    return { slot: 'new', slotReason: 'legacy-missing', dir: newDir, diagnostics, coexistence: null };
  }

  return { run, builtinSelectDataRoot };
}
