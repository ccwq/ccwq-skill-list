#!/usr/bin/env node
/**
 * HTTP service factory for the compact memory viewer.
 *
 * The factory receives every dependency explicitly (the single-file builder
 * wires the same factory with inlined modules), captures no module-private
 * state and performs all writes through the shared store core + lock +
 * backup pipeline. It serves:
 *
 *   GET  /                    the compact page (no record data embedded)
 *   GET  /api/snapshot        full state snapshot + diagnostics + cache section
 *   PATCH /api/records/:id    restricted single-record update
 *   POST /api/cache/:id/apply     (retired, 410) staging writes removed in ticket 10
 *   POST /api/cache/:id/discard   (retired, 410) staging writes removed in ticket 10
 *   POST /api/cache/prune         (retired, 410) staging writes removed in ticket 10
 *
 * Security contract: loopback only, Host allowlist, bearer token for every
 * /api call (reads included), Origin check on writes, conservative whole-store
 * optimistic concurrency (store_revision), non-blocking lock acquisition
 * (503 when busy), strict JSON body limits.
 */
export function createViewerServer(deps) {
  const { fs, path, crypto, http, store, lock, ledger, tags, cache } = deps;
  const { projectRoot, token, pageHtml } = deps;

  // 统一选址（工单 14）：调用方传入所选库目录时，记忆、账本、缓存、标签与
  // 锁都在同一库；缺省维持旧目录形态。
  const baseDir = deps.baseDir || null;
  const baseOpt = baseDir ? { baseDir } : {};
  const paths = lock.memoryPaths(projectRoot, baseOpt);
  const cacheFile = cache ? cache.cachePaths(projectRoot, baseOpt) : null;
  const MAX_BODY = 256 * 1024;
  const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
  const SCORE_KINDS = new Set([
    'human_positive', 'human_negative', 'applied_success', 'applied_failure',
    'still_valid', 'legacy_positive', 'legacy_negative',
  ]);

  const json = (res, status, payload) => {
    const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': bytes.length,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    });
    res.end(bytes);
  };

  const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

  /** store_revision: digest over raw bytes of memory.md + evidence.jsonl. */
  function storeRevision() {
    const memory = fs.existsSync(paths.memory) ? fs.readFileSync(paths.memory) : Buffer.alloc(0);
    const evidence = fs.existsSync(paths.ledger) ? fs.readFileSync(paths.ledger) : Buffer.alloc(0);
    return sha(Buffer.concat([memory, Buffer.from([0]), evidence]));
  }

  /** Full snapshot: records with current-version projections + diagnostics. */
  function buildSnapshot() {
    const diagnostics = [];
    // 标签只是只读旁路元数据：每次快照重载，不能影响存储版本或保存权限。
    const tagState = tags.loadTagTaxonomy(projectRoot, baseOpt);
    diagnostics.push(...tagState.diagnostics);
    let model = null;
    let ledgerEvents = [];
    if (!fs.existsSync(paths.memory)) {
      diagnostics.push({ kind: 'store', message: '缺少 memory.md；查看器只读，不会自动 init', impact: 'fatal' });
    } else {
      try {
        model = store.parseStore(fs.readFileSync(paths.memory, 'utf8'));
        diagnostics.push(...store.writeErrors(model));
      } catch (error) {
        diagnostics.push({ kind: 'store', message: error.message, impact: 'fatal' });
      }
    }
    try {
      ledgerEvents = ledger.readLedger(paths.root, { required: false, ...baseOpt }).events;
    } catch (error) {
      diagnostics.push({ kind: 'evidence', message: error.message, impact: 'fatal' });
    }
    const nowMs = Date.now();
    const records = [];
    if (model) {
      const invalid = new Set(diagnostics.filter((x) => x.kind === 'record').map((x) => x.id));
      for (const record of model.records) {
        if (invalid.has(record.id)) continue;
        const version = ledger.recordVersion(record);
        const projection = ledger.projectEvents(ledgerEvents, record.id, version);
        const scoreEvents = ledgerEvents.filter((event) => event.record_id === record.id
          && event.record_version === version && SCORE_KINDS.has(event.kind));
        records.push({
          id: record.id,
          type: record.type,
          status: record.status,
          group: record.group,
          tags: tagState.enabled ? tags.deriveTags(record, tagState.taxonomy) : [],
          content: record.content,
          created_at: record.created_at,
          record_version: version,
          positive: projection.positive,
          negative: projection.negative,
          last_scored_at: projection.last_scored_at,
          event_count: projection.event_count,
          score_event_count: scoreEvents.length,
          freshness: store.ruleFreshness(record, nowMs),
        });
      }
    }
    return {
      format: 'psm-viewer-snapshot-v2',
      // overrides 已反映到记录标签中，不随快照重复传输所有逐记录修正。
      taxonomy: { version: tagState.taxonomy.version, tags: tagState.taxonomy.tags },
      store_revision: storeRevision(),
      read_only: diagnostics.some((x) => x.impact === 'fatal'),
      diagnostics,
      groups: model ? model.groups : [],
      group_dimension: model?.store?.group_dimension || '',
      generated_at: new Date(nowMs).toISOString(),
      records,
      // cache 节是只读旁路：store_revision 口径不变（仍只哈希 memory.md 与
      // evidence.jsonl），cache 不参与其计算。
      cache: buildCacheSection(model, diagnostics),
    };
  }

  /**
   * 快照 cache 节（冻结 schema，工单 02-A）：pending 条目经读时失效派生后按
   * 既有 groupEntries 规则分组，每组附目标记录现状 current。cache 文件缺失
   * 视为空；store 不可读时 versions 传 null，stale 全部为 null（未知不猜）。
   * cache 模块缺失或 cache.jsonl 损坏时降级为空节并记诊断，不阻断整个快照。
   */
  function buildCacheSection(model, diagnostics) {
    if (!cache) return { count: 0, groups: [] };
    let scoped = [];
    try {
      scoped = cache.readCache(projectRoot, baseOpt).filter((entry) => entry.status === 'pending');
    } catch (error) {
      diagnostics.push({ kind: 'cache', message: error.message, impact: 'warning' });
      return { count: 0, groups: [] };
    }
    // 版本对照用快照已解析的记忆库模型；store 不可读（model=null）时传 null，
    // deriveStale 全部 stale:null，不猜。
    const versions = model ? new Map(model.records.map((record) => [record.id, ledger.recordVersion(record)])) : null;
    const derived = cache.deriveStale(scoped, versions);
    const groups = cache.groupEntries(derived).map((group) => ({
      ...group,
      // 对齐 CLI cacheList（memory.mjs cacheTargetSnapshot）：目标记录不存在
      // 时 exists:false，各字段为 null。
      // 冻结 schema：add 组（refid=null）current 为 null；有 refid 但模型里
      // 查不到（或模型不可用）→ exists:false、各字段 null。
      current: group.refid === null
        ? null
        : (model ? cacheTargetCurrent(model, group.refid) : { exists: false, record_version: null, content: null, type: null }),
    }));
    return { count: scoped.length, groups };
  }

  function cacheTargetCurrent(model, refid) {
    const record = model.records.find((item) => item.id === refid);
    if (!record) return { exists: false, record_version: null, content: null, type: null };
    return {
      exists: true,
      record_version: ledger.recordVersion(record),
      content: String(record.content || ''),
      type: record.type,
    };
  }

  function hostOk(req) {
    const host = String(req.headers.host || '');
    const name = host.replace(/:\d+$/, '');
    return ALLOWED_HOSTS.has(name) || ALLOWED_HOSTS.has(host);
  }

  function tokenOk(req) {
    const header = String(req.headers.authorization || '');
    return header === `Bearer ${token}`;
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY) { reject(Object.assign(Error('请求体超限'), { code: 'TOO_LARGE' })); req.destroy(); return; }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  /** Restricted single-record update with optimistic whole-store concurrency. */
  async function patchRecord(req, res, id) {
    const payload = await readJsonPostBody(req, res, ['store_revision', 'content', 'type', 'status']);
    if (!payload) return;
    const guardErrors = store.editGuard({ content: payload.content, type: payload.type, status: payload.status });
    if (typeof payload.store_revision !== 'string' || guardErrors.length) {
      return json(res, 400, { error: 'VALIDATION', message: guardErrors.join('；') || '缺少 store_revision' });
    }
    // Non-blocking lock: a busy store answers 503 immediately instead of
    // stalling the event loop behind a synchronous wait.
    const lease = lock.tryAcquireStoreLocks(paths.root, baseOpt);
    if (!lease) return json(res, 503, { error: 'LOCK_BUSY', message: 'memory.lock 或 evidence.lock 正被其他进程持有；稍后重试' });
    try {
      const currentRevision = storeRevision();
      if (currentRevision !== payload.store_revision) {
        return json(res, 409, { error: 'CONFLICT', message: '库已被外部修改；草稿保留在页面，可重新加载后重试', store_revision: currentRevision });
      }
      let model;
      try { model = store.parseStore(fs.readFileSync(paths.memory, 'utf8')); } catch (error) {
        return json(res, 422, { error: 'READ_ONLY', message: `库损坏，只读: ${error.message}` });
      }
      const writeErrors = store.writeErrors(model);
      try { ledger.validateLedger(paths.root, baseOpt); } catch (error) { writeErrors.push({ kind: 'evidence', message: error.message, impact: 'fatal' }); }
      if (writeErrors.length) {
        return json(res, 422, { error: 'READ_ONLY', message: `库损坏，只读: ${writeErrors.map((x) => x.message).join('；')}` });
      }
      const record = model.records.find((x) => x.id === id);
      if (!record) return json(res, 404, { error: 'NOT_FOUND', message: `不存在记录: ${id}` });
      // Single-line contract applies only to content that actually changes;
      // resubmitting the record's own body stays a valid metadata-only edit.
      const nextContent = String(payload.content).trim();
      if (nextContent !== String(record.content || '').trim()) {
        const contractErrors = store.contentContractErrors(payload.content);
        if (contractErrors.length) {
          return json(res, 400, { error: 'CONTRACT', message: contractErrors.join('；') });
        }
      }
      record.content = payload.content.trim();
      record.type = payload.type;
      record.status = payload.status;
      // Sync compatibility projections exactly like the CLI does.
      const events = ledger.readLedger(paths.root, baseOpt).events;
      for (const item of model.records) {
        const projection = ledger.projectEvents(events, item.id, ledger.recordVersion(item));
        item.positive = projection.positive;
        item.negative = projection.negative;
        item.last_scored_at = projection.last_scored_at;
      }
      const bytes = Buffer.from(store.serialize(model), 'utf8');
      const onDisk = fs.readFileSync(paths.memory);
      if (onDisk.equals(bytes)) {
        return json(res, 200, { applied: false, unchanged: true, snapshot: buildSnapshot() });
      }
      // Full-model validation before anything touches disk.
      const reparsed = store.parseStore(bytes.toString('utf8'));
      const revalidate = store.writeErrors(reparsed);
      if (revalidate.length) {
        return json(res, 500, { error: 'SERIALIZE_GUARD', message: `序列化结果校验失败，未写入: ${revalidate.map((x) => x.message).join('；')}` });
      }
      let backup;
      try { backup = lock.backupMemoryFile(paths.root, onDisk, baseOpt); } catch (error) {
        return json(res, 500, { error: 'BACKUP_FAILED', message: `备份失败，未写入: ${error.message}` });
      }
      try { lock.atomicReplace(paths.memory, bytes); } catch (error) {
        return json(res, 500, { error: 'WRITE_FAILED', message: `写入失败: ${error.message}` });
      }
      return json(res, 200, { applied: true, backup: backup.file, snapshot: buildSnapshot() });
    } catch (error) {
      return json(res, 500, { error: 'IO_FAILED', message: error.message });
    } finally {
      lease.release();
    }
  }

  /**
   * 写路由共用的安检链（patchRecord 与三条 cache 路由同构）：写方法先过 Origin
   * 同源（403 ORIGIN_REJECTED），再 Content-Type（415）、限长读体（413/400
   * BAD_BODY）、JSON 合法（400 BAD_JSON）、字段白名单（400 BAD_FIELDS，白名单
   * 按传入顺序拼接进错误文案）。返回解析后的 payload；已应答时返回 null。
   */
  async function readJsonPostBody(req, res, allowedFields) {
    const origin = req.headers.origin;
    if (origin !== undefined) {
      let originHost = '';
      try { originHost = new URL(origin).host; } catch { originHost = ''; }
      if (originHost !== String(req.headers.host || '')) {
        json(res, 403, { error: 'ORIGIN_REJECTED', message: '拒绝跨源写入' });
        return null;
      }
    }
    if (String(req.headers['content-type'] || '').split(';')[0].trim() !== 'application/json') {
      json(res, 415, { error: 'UNSUPPORTED_MEDIA_TYPE', message: '只接受 application/json' });
      return null;
    }
    let body;
    try { body = await readBody(req); } catch (error) {
      json(res, error.code === 'TOO_LARGE' ? 413 : 400, { error: 'BAD_BODY', message: error.message });
      return null;
    }
    let payload;
    try { payload = JSON.parse(body.toString('utf8')); } catch {
      json(res, 400, { error: 'BAD_JSON', message: '请求体不是合法 JSON' });
      return null;
    }
    const allowed = new Set(allowedFields);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)
      || Object.keys(payload).some((key) => !allowed.has(key))) {
      json(res, 400, { error: 'BAD_FIELDS', message: `只允许 ${[...allowed].join('、')} 字段` });
      return null;
    }
    if (deps.rootUnchanged && !deps.rootUnchanged()) {
      json(res, 409, { error: 'CONFLICT', message: '所选库目录已变化；请重启查看器后重新确认' });
      return null;
    }
    return payload;
  }

  /**
   * CLI save 的无锁复刻：调用方已持有 memory.lock + evidence.lock。
   * mustWritable 式全量校验 → syncProjections → 基线比对（与 CLI save 同口径）
   * → serialize → 复查 → 备份 → 原子替换。任何失败先于持久化抛出。
   */
  function saveModel(model) {
    const writeErrors = store.writeErrors(model);
    try { ledger.validateLedger(paths.root, baseOpt); } catch (error) { writeErrors.push({ kind: 'evidence', message: error.message, impact: 'fatal' }); }
    if (writeErrors.length) throw Error(`拒绝写入损坏库: ${writeErrors.map((x) => x.message).join('；')}`);
    const ledgerEvents = ledger.readLedger(paths.root, baseOpt).events;
    for (const item of model.records) {
      const projection = ledger.projectEvents(ledgerEvents, item.id, ledger.recordVersion(item));
      item.positive = projection.positive;
      item.negative = projection.negative;
      item.last_scored_at = projection.last_scored_at;
    }
    const file = paths.memory;
    const onDisk = fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0);
    const fresh = onDisk.length ? store.parseStore(onDisk.toString('utf8')) : null;
    if (!fresh || !fresh.store) throw Error('拒绝写入损坏库: 加锁后重读失败');
    // 与 CLI save 相同的基线比对：next_id、分组形状、分组归属、重叠记录
    // 身份（type|status|content）与被移除记录。
    const before = new Map((fresh.records || []).map((r) => [r.id, `${r.type}|${r.status}|${r.content}`]));
    const edited = new Map(model.records.map((r) => [r.id, `${r.type}|${r.status}|${r.content}`]));
    const overlap = [...edited.keys()].filter((id) => before.has(id));
    const changedOverlap = overlap.filter((id) => before.get(id) !== edited.get(id));
    const removed = [...before.keys()].filter((id) => !edited.has(id));
    // 基线比对与 CLI save 同口径：`__baseline === null` 表示「持锁后刚读过、
    // 本进程就是当前写者」，等效 baselineKnown=true，跳过冲突比对；仅当基线
    // 摘要与磁盘不一致时才逐项比对并拒绝（±1 路径的二次预检）。
    const baselineKnown = model.__baseline === null || model.__baseline === sha(onDisk);
    if (!baselineKnown) {
      const diverged = [];
      if (String(fresh.store.next_id) !== String(model.store.next_id)) diverged.push('next_id');
      const groupShape = (m) => JSON.stringify(m.groups || []) + '|' + (m.store.group_dimension || '');
      if (groupShape(fresh) !== groupShape(model)) diverged.push('groups');
      const freshAssign = new Map((fresh.records || []).map((r) => [r.id, r.group || null]));
      const assignChanged = model.records.filter((r) => freshAssign.has(r.id) && freshAssign.get(r.id) !== (r.group || null)).map((r) => r.id);
      if (assignChanged.length) diverged.push(`分组归属 ${assignChanged.join(', ')}`);
      if (diverged.length || changedOverlap.length || removed.length) {
        throw Object.assign(Error(`PSM_CONFLICT: memory.md 已被外部修改（${changedOverlap.concat(removed, diverged).join(', ') || '?'}）；重读后重试`), { code: 'STORE_CONFLICT' });
      }
    }
    const bytes = Buffer.from(store.serialize(model), 'utf8');
    if (onDisk.equals(bytes)) return false;
    let backup;
    try { backup = lock.backupMemoryFile(paths.root, onDisk, baseOpt); } catch (error) {
      throw Object.assign(Error(`备份失败，未写入: ${error.message}`), { code: 'BACKUP_FAILED' });
    }
    try { lock.atomicReplace(file, bytes); } catch (error) {
      throw Object.assign(Error(`写入失败: ${error.message}`), { code: 'WRITE_FAILED' });
    }
    return { backup: backup.file };
  }

  /**
   * 暂存写路由退役报停（spec §0「保留能力」、§6.1、§6.3，工单10）：新版查看器
   * 不再提供暂存或批量落库。apply / discard / prune 三条路由一律 410——判定
   * 先于安检链深读与任何锁获取，不读体、不取锁、不触碰 cache.jsonl 与记忆库；
   * 旧候选只经快照 cache 节只读复核，确认走新版收尾流程。
   */
  function retiredCacheWriteRoute(res, action) {
    json(res, 410, {
      error: 'STAGING_RETIRED',
      message: `暂存写操作已退役（${action}）：新版查看器不再提供暂存落库、丢弃或清理。`
        + '旧候选保持原状，可在快照 cache 节只读复核；内容与使用反馈一律经任务收尾确认直写。',
    });
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (!hostOk(req)) return json(res, 403, { error: 'HOST_REJECTED', message: '仅接受回环 Host' });
    if (url.pathname === '/' && req.method === 'GET') {
      const bytes = Buffer.from(pageHtml, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': bytes.length,
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
      });
      res.end(bytes);
      return;
    }
    if (url.pathname === '/api/snapshot' && req.method === 'GET') {
      if (!tokenOk(req)) return json(res, 401, { error: 'UNAUTHORIZED', message: '缺少或错误的访问令牌；请使用本次启动输出的地址' });
      try { return json(res, 200, buildSnapshot()); } catch (error) { return json(res, 500, { error: 'IO_FAILED', message: error.message }); }
    }
    const patchMatch = url.pathname.match(/^\/api\/records\/(\d{4}|[1-9]\d{4,})$/);
    if (patchMatch && req.method === 'PATCH') {
      if (!tokenOk(req)) return json(res, 401, { error: 'UNAUTHORIZED', message: '缺少或错误的访问令牌；请使用本次启动输出的地址' });
      return patchRecord(req, res, patchMatch[1]).catch((error) => json(res, 500, { error: 'IO_FAILED', message: error.message }));
    }
    // 三条 cache 写路由已退役（工单10）：令牌校验之后立即 410 报停，
    // 不再进入安检链深读、锁获取或任何落盘；未知 id/未知子命令同样退役报停。
    const cacheMatch = url.pathname.match(/^\/api\/cache\/([a-f0-9]{32})\/(apply|discard)$/);
    if (cacheMatch && req.method === 'POST') {
      if (!tokenOk(req)) return json(res, 401, { error: 'UNAUTHORIZED', message: '缺少或错误的访问令牌；请使用本次启动输出的地址' });
      return retiredCacheWriteRoute(res, cacheMatch[2]);
    }
    if (url.pathname === '/api/cache/prune' && req.method === 'POST') {
      if (!tokenOk(req)) return json(res, 401, { error: 'UNAUTHORIZED', message: '缺少或错误的访问令牌；请使用本次启动输出的地址' });
      return retiredCacheWriteRoute(res, 'prune');
    }
    if (url.pathname.startsWith('/api/')) return json(res, 404, { error: 'NOT_FOUND', message: '未知接口' });
    // No arbitrary file service: everything outside the page and the API 404s.
    return json(res, 404, { error: 'NOT_FOUND', message: '不存在该资源' });
  });

  return { server, paths, storeRevision, buildSnapshot };
}
