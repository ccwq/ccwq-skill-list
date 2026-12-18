/**
 * Host-owned automatic memory lifecycle.
 *
 * This module deliberately does not sandbox the host or Codex Shell. It only
 * provides the memory capability seam which an Agent task runner can embed.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_RETRIEVAL,
  estimateTokens,
  normaliseRetrievalOptions,
  parseStructuredStore,
  selectMemoryContext,
} from './memory-retrieval.mjs';
import { buildWikiRecall } from './wiki-recall.mjs';
import { recordVersion } from './evidence-ledger.mjs';
import {
  planSavePreview,
  readCurrentRecords,
  createConfirmHandle,
  applyConfirmedWrites,
} from './memory-confirm.mjs';
import {
  planWikiPreview,
  createWikiConfirmHandle,
  applyConfirmedWikiWrites,
} from './wiki-confirm.mjs';

const DEFAULT_POLICY = Object.freeze({ auto_load: true, auto_save: true, auto_rate: true });
const POLICY_KEYS = Object.keys(DEFAULT_POLICY);
const READ_LABELS = new Set(['经验', '避坑', '决策', '约束', '事实']);
// 37k 是十进制 37,000，不是 37 × 1024。严格大于时提醒；恰好等于不提醒。
const RECALL_TOKEN_THRESHOLD = 37000;
const RECALL_ALGORITHM = 'utf16-length-div-3-ceil';
const RECALL_WARNING_MESSAGE = `首次召回估算 token 超过 37,000（实际估算 {estimated}，阈值 37,000）。建议压缩或复盘记忆；当前任务继续，本提醒不阻断工作，也不是自动整理的授权。`;

const now = () => new Date().toISOString();
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const stableId = (value) => crypto.createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex').slice(0, 48);

// 自动评分改为写 cache：只有带明确方向的证据才产生投票候选。
// review_candidate 表示「无法直接归因」，既不加分也不扣分，因此不投票。
const VOTE_OPS = new Map([
  ['applied_success', '+1'],
  ['still_valid', '+1'],
  ['applied_failure', '-1'],
]);

function hasDirectHostOutcome(evidence) {
  // These fields are structured observations emitted by the host adapter. A
  // free-form Agent claim is never enough to earn an automatic positive score.
  const hostConfirmed = evidence.host_confirmed === true || evidence.hostConfirmed === true;
  const directlyAttributable = evidence.direct_causal === true || evidence.directCausal === true;
  const directAdoption = evidence.direct_adoption === true || evidence.directAdoption === true
    || evidence.directly_adopted === true || evidence.directlyAdopted === true;
  const directResult = evidence.direct_result === true || isObject(evidence.direct_result)
    || evidence.directResult === true || isObject(evidence.directResult);
  return directlyAttributable || (hostConfirmed && (directAdoption || directResult));
}

function normaliseOverrides(value, name) {
  if (value === undefined || value === null) return {};
  if (!isObject(value)) throw new TypeError(`${name} 必须是对象`);
  const result = {};
  for (const key of POLICY_KEYS) {
    if (Object.hasOwn(value, key)) {
      if (typeof value[key] !== 'boolean') throw new TypeError(`${name}.${key} 必须是 boolean`);
      result[key] = value[key];
    }
  }
  return result;
}

function retrievalOverrides(value, name) {
  if (value === undefined || value === null) return {};
  const normalised = normaliseRetrievalOptions(value, name);
  return Object.fromEntries(Object.keys(DEFAULT_RETRIEVAL)
    .filter((key) => Object.hasOwn(value, key)).map((key) => [key, normalised[key]]));
}

function parseReadOutput(output) {
  const records = [];
  let current = null;
  for (const line of String(output || '').replace(/\r\n/g, '\n').split('\n')) {
    const match = line.match(/^\[(\d+)\]\[([^\]]+)\]\s?(.*)$/);
    if (match && READ_LABELS.has(match[2])) {
      if (current) records.push(current);
      current = { id: match[1], type_label: match[2], content: match[3] };
    } else if (current) {
      current.content += `\n${line}`;
    }
  }
  if (current) records.push(current);
  return records.map((record) => ({ ...record, content: record.content.trim() }));
}

function defaultRunner({ node, cliPath, projectRoot, args, input }) {
  const result = spawnSync(node, [cliPath, ...args, '--project-root', projectRoot], {
    encoding: 'utf8', input, windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || `exit ${result.status}`).trim();
    const error = new Error(detail);
    error.code = result.status;
    throw error;
  }
  return { stdout: result.stdout || '', stderr: result.stderr || '', status: result.status };
}

/**
 * 项目内缺省 Wiki 落盘 IO（工单 09）：写入限项目根内相对路径（含索引），
 * mkdir -p 页面目录后原子写正文；写后校验回读正文 + 检查预览列明的授权索引
 * 更新。不触项目外路径、零网络、不建锁（页面写入走临时文件 + rename 原子替换）。
 */
function defaultWikiIo(projectRoot) {
  const root = path.resolve(projectRoot);
  const inside = (rel) => {
    const abs = path.resolve(root, rel);
    const r = path.relative(root, abs);
    if (!r || r.startsWith('..') || path.isAbsolute(r)) throw new Error(`Wiki 路径越出项目根: ${rel}`);
    return abs;
  };
  return {
    // 落盘一页：正文原子写；retryIndexOnly 时只补 indexUpdates，不重写正文。
    async applyWikiPage(page) {
      const abs = inside(page.path);
      if (page.retryIndexOnly === true) {
        // 只补授权索引更新（正文保持已写）；无授权索引则不动文件。
        return { ok: true, indexOnly: true, indexUpdates: page.indexUpdates || [] };
      }
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      const tmp = `${abs}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, String(page.content), 'utf8');
      fs.renameSync(tmp, abs);
      return { ok: true, path: abs };
    },
    // 写后校验：正文存在且等于预期（body）；授权索引更新齐全（index）。
    async verifyWikiPage(page) {
      const abs = inside(page.path);
      let bodyOk = false;
      try {
        bodyOk = fs.readFileSync(abs, 'utf8') === String(page.content);
      } catch { bodyOk = false; }
      if (page.retryIndexOnly === true) {
        // 索引补写轮：正文保持已写即视为 body 通过，索引由宿主实现负责。
        const updates = page.indexUpdates || [];
        const indexOk = updates.every((u) => {
          try { return fs.readFileSync(inside(u.path), 'utf8').includes(String(u.snippet ?? '')); }
          catch { return false; }
        });
        return { ok: true, body: bodyOk, index: indexOk };
      }
      // 首轮：页面刚写完；索引更新只有全部预列且已存在时才算通过（缺省无
      // 授权索引更新视为通过——页面本身不强制进索引）。
      const updates = page.indexUpdates || [];
      const indexOk = updates.every((u) => {
        try { return fs.readFileSync(inside(u.path), 'utf8').includes(String(u.snippet ?? '')); }
        catch { return false; }
      });
      return { ok: true, body: bodyOk, index: indexOk };
    },
  };
}

/**
 * One resolved policy and lifecycle seam per Agent task.
 */
export class MemorySession {
  constructor(options = {}) {
    if (!isObject(options)) throw new TypeError('options 必须是对象');
    this.projectRoot = path.resolve(options.projectRoot || process.cwd());
    this.cliPath = path.resolve(options.cliPath || path.join(path.dirname(fileURLToPath(import.meta.url)), 'memory.mjs'));
    this.node = options.node || process.execPath;
    this.sessionOverrides = normaliseOverrides(options.sessionOverrides || options.policy, 'sessionOverrides');
    this.retrievalOverrides = retrievalOverrides(options.retrieval || options.retrievalPolicy || options.contextPolicy, 'retrieval');
    this.runCli = options.runCli || defaultRunner;
    this.agent = options.agent || null;
    this.onAudit = typeof options.onAudit === 'function' ? options.onAudit : options.audit?.emit;
    this.auditEvents = [];
    // 计量会话状态：默认实例独立；宿主可显式传入同一对象让多个任务实例
    // 共享同一次首次检查机会。该状态只承载首次检查结果，不承载任务权限、
    // 候选或评分证据；不写入任何持久化文件。
    this.recallState = isObject(options.recallState) ? options.recallState : { checked: false, estimated_tokens: null, exceeded: null };
    this.loadedRecords = new Map();
    this.positiveEvidence = new Set();
    this.ratedRecords = new Set();
    this.structuredEvidence = new Map();
    this.legacyPositiveEvidence = new Set();
    this.taskId = null;
    this.policy = null;
    // 库状态：每次任务开始时只读探测一次，供宿主决定是否继续记忆自动化。
    // --no-load / --no-load-session 跳过启动探测，改在收尾需要库时补查。
    this.library = null;
    this.probeSkipped = false;
    this.started = false;
    this.ended = false;
    // 收尾确认（工单 07）：本轮预览的宿主持有 handle；用后即焚。
    this.confirmHandle = null;
    // 收尾确认（工单 09）：本轮 Wiki 预览的宿主持有 handle；与 07 handle
    // 语义一致、token 独立，两类内容分开勾选、分开采纳。
    this.wikiConfirmHandle = null;
    // Wiki 注入 IO（工单 09）：宿主可显式提供 applyWikiPage/verifyWikiPage；
    // 缺省用项目内 .project-self-memory 同级的真实落盘实现（wikiIoFor）。
    this.wikiIo = typeof options.wikiIo === 'object' && options.wikiIo !== null
      ? options.wikiIo : null;
  }

  emit(action, allowed, reason, extra = {}) {
    const event = {
      event: `memory.${action}`, action, outcome: allowed ? 'allowed' : (action === 'policy-resolution-failure' ? 'failed' : 'blocked'),
      allowed: Boolean(allowed), reason, at: now(), ...extra,
    };
    // Never include candidate bodies, memory content, or arbitrary user payloads.
    delete event.content;
    delete event.body;
    this.auditEvents.push(event);
    if (this.onAudit) this.onAudit(Object.freeze({ ...event }));
    return event;
  }

  /**
   * 只读库状态探测。普通路径不得隐式建库或修库，因此宿主在任务开始时先问一次
   * 库状态，再决定是否继续记忆自动化。探测只读：不创建、不修改任何文件。
   */
  probeLibrary() {
    try {
      const result = this.runCli({ node: this.node, cliPath: this.cliPath, projectRoot: this.projectRoot, args: ['library-status'] });
      const parsed = JSON.parse(result.stdout);
      if (!isObject(parsed) || typeof parsed.state !== 'string') throw new Error('库状态输出无法解析');
      return {
        state: parsed.state,
        label: String(parsed.label || parsed.state),
        writable: parsed.writable === true,
        failure_point: parsed.failure_point ?? null,
        reasons: Array.isArray(parsed.reasons) ? parsed.reasons.map((x) => String(x)) : [],
        notice: String(parsed.notice || ''),
        next_step: String(parsed.next_step || ''),
      };
    } catch (error) {
      // 连状态都读不到时按「不可用」处理：不猜、不建库、不修复。
      return {
        state: 'unknown', label: '状态未知', writable: false, failure_point: null,
        reasons: [String((error && error.message) || error)],
        notice: `记忆库状态不可读：${(error && error.message) || error}`,
        next_step: '请用 diagnose 查看失败点。',
      };
    }
  }

  resolvePolicy(taskOverrides, taskRetrieval, maintenance = false) {
    const task = normaliseOverrides(taskOverrides, 'taskOverrides');
    let config = { ...DEFAULT_POLICY };
    try {
      const result = this.runCli({ node: this.node, cliPath: this.cliPath, projectRoot: this.projectRoot, args: ['config', 'show'] });
      const parsed = JSON.parse(result.stdout);
      if (!isObject(parsed?.config) || parsed.errors?.length || parsed.missing?.length) throw new Error('配置无效');
      for (const key of POLICY_KEYS) {
        if (typeof parsed.config[key] !== 'boolean') throw new Error(`配置 ${key} 无效`);
        config[key] = parsed.config[key];
      }
      const configRetrieval = {};
      for (const key of Object.keys(DEFAULT_RETRIEVAL)) {
        if (Object.hasOwn(parsed.config, key)) configRetrieval[key] = parsed.config[key];
      }
      const retrieval = normaliseRetrievalOptions({
        ...DEFAULT_RETRIEVAL,
        ...configRetrieval,
        ...this.retrievalOverrides,
        ...retrievalOverrides(taskRetrieval, 'taskRetrieval'),
      }, 'retrieval');
      if (retrieval.load_mode === 'all' && maintenance !== true) {
        throw new Error('load_mode=all 仅允许显式 maintenance 用途');
      }
      return { ...DEFAULT_POLICY, ...config, ...this.sessionOverrides, ...task,
        retrieval, failClosed: false };
    } catch (error) {
      this.emit('policy-resolution-failure', false, 'invalid-or-unavailable-config', { outcome: 'failed' });
      return { auto_load: false, auto_save: false, auto_rate: false, failClosed: true };
    }
  }

  /** Begin one task; task overrides are resolved exactly once here. */
  async beginTask(task = {}) {
    if (this.started) throw new Error('MemorySession 只能 beginTask 一次');
    if (!isObject(task)) throw new TypeError('task 必须是对象');
    this.started = true;
    const taskOverrides = task.policy || task.overrides || (POLICY_KEYS.some((key) => Object.hasOwn(task, key)) ? task : undefined);
    const inlineRetrieval = Object.fromEntries(Object.keys(DEFAULT_RETRIEVAL)
      .filter((key) => Object.hasOwn(task, key)).map((key) => [key, task[key]]));
    const taskRetrieval = task.retrieval || task.retrievalPolicy || (Object.keys(inlineRetrieval).length ? inlineRetrieval : undefined);
    const taskContext = task.context || task.task || task.taskContext || task.currentTask || task.query || task;
    this.taskId = String(task.task_id || task.taskId || task.id || `task-${stableId(taskContext)}`);
    const explicitTask = normaliseOverrides(taskOverrides, 'taskOverrides');
    // 任务级或会话级显式关闭加载（--no-load / --no-load-session）压过 config，
    // 无需读库即可判定：跳过启动库探测、缺库提示与自动召回；
    // 收尾需要库时再查（见 endTask）。
    const loadDisabled = explicitTask.auto_load === false || this.sessionOverrides.auto_load === false;
    let library = null;
    let libraryMissing = false;
    if (loadDisabled) {
      this.probeSkipped = true;
      this.policy = Object.freeze({
        ...DEFAULT_POLICY, ...this.sessionOverrides, ...explicitTask,
        retrieval: normaliseRetrievalOptions({
          ...DEFAULT_RETRIEVAL,
          ...this.retrievalOverrides,
          ...retrievalOverrides(taskRetrieval, 'taskRetrieval'),
        }, 'retrieval'),
        failClosed: false,
      });
    } else {
    // 库状态先于策略解析：缺库时没有可解析的配置，也不该被当成「策略解析失败」。
    library = this.probeLibrary();
    this.library = library;
    libraryMissing = library.state === 'missing';
    if (libraryMissing) {
      // 缺库：每个任务只提示一次「未使用项目记忆 + 接入方法」；维护操作停止，
      // 任务本身继续独立进行，不猜测历史结论。
      this.emit('library', false, 'library-missing', {
        library_state: library.state, label: library.label, writable: false,
        failure_point: null, reasons: library.reasons,
        notice: library.notice, next_step: library.next_step,
      });
      this.policy = Object.freeze({
        auto_load: false, auto_save: false, auto_rate: false,
        retrieval: normaliseRetrievalOptions({ ...DEFAULT_RETRIEVAL, ...this.retrievalOverrides }, 'retrieval'),
        failClosed: false,
      });
    } else {
      this.policy = Object.freeze(this.resolvePolicy(explicitTask, taskRetrieval, task.maintenance === true || task.purpose === 'maintenance'));
      if (library.state !== 'valid') {
        // 半初始化或核心损坏：整库停读停写并指出失败点；不补缺、不重置。
        this.emit('library', false, `library-${library.state}`, {
          library_state: library.state, label: library.label, writable: false,
          failure_point: library.failure_point, reasons: library.reasons,
          notice: library.notice, next_step: library.next_step,
        });
        this.policy = Object.freeze({ ...this.policy, auto_load: false, auto_save: false, auto_rate: false, failClosed: true });
      }
    }
    }
    const blockedReason = this.policy.failClosed ? 'fail-closed' : (libraryMissing ? 'library-missing' : 'policy-disabled');
    let records = [];
    let selection = selectMemoryContext([], { ...DEFAULT_RETRIEVAL, ...(this.policy.retrieval || {}), load_mode: 'off' }, taskContext);
    const hasAutomaticHook = this.policy.auto_load || this.policy.auto_save || this.policy.auto_rate;
    if (hasAutomaticHook && !this.probeSkipped) {
      try {
        // Host-owned read-only safety gate. The host must also avoid granting
        // shell/filesystem access to the Agent; this seam only returns memory.
        this.runCli({ node: this.node, cliPath: this.cliPath, projectRoot: this.projectRoot, args: ['validate'] });
      } catch {
        this.policy = Object.freeze({ ...this.policy, auto_load: false, auto_save: false, auto_rate: false, failClosed: true });
        this.emit('load', false, 'store-validation-failure');
      }
    }
    if (!this.policy.auto_load) {
      this.emit('load', false, this.policy.failClosed ? 'fail-closed' : 'policy-disabled');
      this.emit('selection', false, this.policy.failClosed ? 'fail-closed' : 'policy-disabled', { selectionAudit: selection.audit });
    } else {
      try {
        // Keep a human-readable read as a host-side safety check. It is never
        // parsed into Agent context; structured metadata comes from inspect.
        this.runCli({ node: this.node, cliPath: this.cliPath, projectRoot: this.projectRoot, args: ['read'] });
        const result = this.runCli({ node: this.node, cliPath: this.cliPath, projectRoot: this.projectRoot, args: ['inspect'] });
        const model = parseStructuredStore(result.stdout);
        const enrichedRecords = model.records.map((record) => ({
          ...record,
          record_version: record.record_version || recordVersion(record),
        }));
        selection = selectMemoryContext(enrichedRecords, this.policy.retrieval, taskContext);
        records = selection.records;
        for (const record of records) this.loadedRecords.set(record.id, record);
        this.emit('load', true, 'policy-enabled', { count: records.length, selectionAudit: selection.audit });
        this.emit('selection', true, 'policy-enabled', { selectionAudit: selection.audit });
      } catch {
        this.policy = Object.freeze({ ...this.policy, auto_load: false, auto_save: false, auto_rate: false, failClosed: true });
        this.emit('load', false, 'store-validation-or-read-failure');
        this.emit('selection', false, 'store-validation-or-read-failure', { selectionAudit: selection.audit });
      }
    }
    const capabilities = Object.freeze({
      memoryContext: Boolean(this.policy.auto_load && !this.policy.failClosed),
      directMemoryStore: false,
      directMemoryCli: false,
      shell: false,
      filesystem: false,
      manualMaintenance: false,
    });
    const payload = {
      memory: records,
      memoryContext: selection.memoryContext,
      selectionAudit: selection.audit,
      capabilities,
      policy: this.policy,
      // 库状态随 payload 交付：宿主据此向用户说明「未使用项目记忆」或失败点；
      // --no-load 跳过启动探测时为 null，宿主不得凭空声称库状态。
      library: this.library ? Object.freeze({ ...this.library }) : null,
    };
    // 首次实际使用检查：只在成功交付非空上下文时消耗。空召回、关闭加载与
    // 加载失败都不进入这里（records 为空或 auto_load 关闭）。共享状态让
    // 多任务宿主的后续实例不再重复检查。
    this.recallUsage = { checked: false, estimated_tokens: null, exceeded: false, threshold: RECALL_TOKEN_THRESHOLD, algorithm: RECALL_ALGORITHM, warning: null };
    if (records.length && selection.memoryContext && !this.recallState.checked) {
      // 对最终交付文本整体估算一次；不做按条取整累加。
      const estimated = estimateTokens(selection.memoryContext);
      const exceeded = estimated > RECALL_TOKEN_THRESHOLD;
      this.recallState.checked = true;
      this.recallState.estimated_tokens = estimated;
      this.recallState.exceeded = exceeded;
      this.recallUsage.checked = true;
      this.recallUsage.estimated_tokens = estimated;
      this.recallUsage.exceeded = exceeded;
      if (exceeded) {
        const message = RECALL_WARNING_MESSAGE.replace('{estimated}', String(estimated));
        this.recallUsage.warning = Object.freeze({ estimated_tokens: estimated, threshold: RECALL_TOKEN_THRESHOLD, message });
        this.emit('recall-usage', true, 'estimated-tokens-exceeded', {
          outcome: 'warning', estimated_tokens: estimated, threshold: RECALL_TOKEN_THRESHOLD,
          algorithm: RECALL_ALGORITHM, message,
        });
      }
    }
    // 结构化计量结果随 payload 冻结交付：未检查时表达 checked:false，
    // 不伪装为执行后测得零；宿主从 payload.recallUsage 读取，无需解析 audit。
    payload.recallUsage = Object.freeze(this.recallUsage);
    // 只读 Wiki 线索随 payload 交付（工单 06）：默认 short 模式只解析短判断
    // 末尾链接、不读页正文；--no-load（probeSkipped）不提供任何 Wiki 入口。
    // 独立 Wiki 按需入口仅在短记忆未命中、缺库或损坏时提供（onDemand）；
    // 缺库/损坏时 psmUsed:false，明确未使用 PSM 记忆。页线索 executionAuthorized
    // 恒为 false，历史步骤不授权执行；need 由宿主显式传入，本 seam 不猜测重大变更。
    const libraryUsable = this.library !== null && this.library.state === 'valid';
    if (this.probeSkipped) {
      payload.wiki = Object.freeze(buildWikiRecall({ memoryPath: this.memoryPath(), records: [], need: 'short', projectRoot: this.projectRoot, skipped: true }));
    } else {
      const wiki = buildWikiRecall({
        memoryPath: this.memoryPath(),
        records: this.policy.auto_load ? records : [],
        projectRoot: this.projectRoot,
        need: task.wikiNeed === 'major-change' ? 'major-change' : (task.wikiNeed === 'procedure' ? 'procedure' : 'short'),
        // 宿主声明项目/模块 Wiki 索引入口（如配置里的 wiki 路径）；seam 不猜外部路径。
        declaredEntry: task.wikiIndexEntry ?? null,
      });
      // 按需入口：未命中（records 空）或库不可用时提供；不自动展开页内容。
      wiki.onDemand = true;
      wiki.psmUsed = libraryUsable;
      payload.wiki = Object.freeze(wiki);
    }
    const tools = Object.freeze({ capabilities, invokeMemory: undefined });
    if (this.agent?.run) this.agentResult = await this.agent.run(Object.freeze(payload), tools);
    return Object.freeze(payload);
  }

  /** 记忆正文文件路径（Wiki 链接相对它解析；只读用途）。 */
  memoryPath() {
    return path.join(this.projectRoot, '.project-self-memory', 'memory.md');
  }

  /** Record structured evidence; durable idempotency is delegated to the ledger. */
  recordEvidence(evidence = {}, options = {}) {
    if (!this.started || this.ended) throw new Error('MemorySession 当前不在可记录状态');
    if (!isObject(evidence)) throw new TypeError('evidence 必须是对象');
    const hostProvided = options?.hostProvided !== false;
    const id = String(evidence.refid || evidence.id || evidence.recordId || '');
    const loaded = id ? this.loadedRecords.get(id) : null;
    if (!loaded) return false;
    // Keep the historical positive shape as a compatibility input, but route
    // it through the same durable event path with a deterministic task id.
    const legacy = evidence.kind === undefined && evidence.positive === true;
    let kind = legacy ? 'applied_success' : String(evidence.kind || '');
    if (!['applied_success', 'applied_failure', 'still_valid', 'review_candidate'].includes(kind)) return false;
    const source = String(evidence.source || 'automatic');
    if (source !== 'automatic' && source !== 'system') return false;
    const version = String(evidence.record_version || evidence.recordVersion || loaded.record_version || '');
    if (!version || version !== loaded.record_version) return false;
    const suppliedTaskId = evidence.task_id ?? evidence.taskId;
    if (suppliedTaskId !== undefined && String(suppliedTaskId) !== this.taskId) return false;
    const taskId = String(this.taskId || '');
    if (!taskId) return false;
    if (kind === 'applied_failure' && evidence.direct_causal !== true && evidence.directCausal !== true) kind = 'review_candidate';
    if ((kind === 'applied_success' || kind === 'still_valid')
      && (!hostProvided || !hasDirectHostOutcome(evidence))) kind = 'review_candidate';
    const event = {
      event_id: String(evidence.event_id || evidence.eventId || `auto-${stableId({ taskId, id, version, kind, source })}`),
      record_id: id, record_version: version, task_id: taskId, kind, source,
      observed_at: evidence.observed_at || evidence.observedAt,
    };
    if (!event.observed_at) delete event.observed_at;
    if (legacy && kind === 'applied_success') this.legacyPositiveEvidence.add(id);
    else this.structuredEvidence.set(event.event_id, event);
    return true;
  }

  /**
   * End task and run only policy-allowed automatic hooks.
   *
   * 内容候选（工单 07）：不再自动暂存 cache。auto_save 开启时把候选比对成
   * 保存预览（savePreview + confirmHandle），由宿主逐条勾选后经
   * applyConfirmations 直写 memory.md；未确认不写，不落任何队列。
   * auto_rate 的投票暂存 cache 保持原样（工单 08 重构）。
   */
  async endTask(input = {}) {
    if (!this.started || this.ended) throw new Error('MemorySession 当前不在可结束状态');
    if (!isObject(input)) throw new TypeError('endTask 输入必须是对象');
    const rated = [];
    const pendingRated = new Set();
    let rateFailures = 0;
    let attempted = 0;
    let duplicates = 0;
    // --no-load 任务收尾需要库时再查：保存或评分仍启用时补一次库探测；
    // 库仍缺失或损坏则停用写路径，不尝试任何写入。
    if (this.probeSkipped && (this.policy.auto_save || this.policy.auto_rate)) {
      const library = this.probeLibrary();
      this.library = library;
      if (library.state !== 'valid') {
        this.emit('library', false, `library-${library.state}`, {
          library_state: library.state, label: library.label, writable: false,
          failure_point: library.failure_point, reasons: library.reasons,
          notice: library.notice, next_step: library.next_step,
        });
        this.policy = Object.freeze({ ...this.policy, auto_save: false, auto_rate: false, failClosed: true });
      }
    }
    this.ended = true;
    // --- 内容保存预览（确认后直写，工单 07） --------------------------------
    const proposals = Array.isArray(input.candidates) ? input.candidates
      : (Array.isArray(input.conclusions) ? input.conclusions : []);
    let savePreview = null;
    let confirmHandle = null;
    if (!this.policy.auto_save) {
      this.emit('save', false, this.policy.failClosed ? 'fail-closed' : 'policy-disabled', { status: 'disabled' });
    } else {
      let records = [];
      let planFailure = null;
      try {
        records = readCurrentRecords(this);
      } catch (error) {
        planFailure = String((error && error.message) || error);
      }
      if (planFailure) {
        this.emit('save', false, 'store-read-failure', { status: 'failed' });
        savePreview = { items: [], skipped: [], error: planFailure };
      } else {
        const plan = planSavePreview({ records, proposals });
        if (plan.items.length === 0) {
          this.emit('save', true, 'nothing-eligible', { status: 'noop', target: 'memory' });
          savePreview = { items: [], skipped: plan.skipped, error: null };
        } else {
          savePreview = { items: plan.items, skipped: plan.skipped, error: null };
          confirmHandle = createConfirmHandle(plan);
          this.confirmHandle = confirmHandle;
          // 条目内嵌 confirm_token：宿主勾选时原样回传即可，无需知道 handle 内部。
          savePreview.items = confirmHandle.items;
          this.emit('save', true, 'confirmation-required', {
            status: 'awaiting-confirmation', target: 'memory', count: plan.items.length,
            next_action: 'applyConfirmations',
          });
        }
      }
    }
    // --- Wiki 保存预览（分开采纳，工单 09） -----------------------------------
    // 与短判断同一 auto_save 开关（--no-save 同时关闭两类内容建议，spec §5.8）。
    // wikiPages 缺省视为无 Wiki 候选：只出短判断预览，不出 wikiPreview。
    let wikiPreview = null;
    let wikiHandle = null;
    if (!this.policy.auto_save) {
      // 短判断侧已发 disabled 审计；Wiki 同开关，不重复发。
    } else {
      const wikiProposals = Array.isArray(input.wikiPages) ? input.wikiPages : [];
      const wikiPlan = planWikiPreview({ pages: wikiProposals });
      if (wikiPlan.items.length === 0) {
        // 无合格 Wiki 条目：不出 wikiPreview（无可选项不打扰）；skipped 仅审计。
        if (wikiPlan.skipped.length) {
          this.emit('save', true, 'wiki-none-eligible', { status: 'noop', target: 'wiki', skipped: wikiPlan.skipped.length });
        }
      } else {
        wikiHandle = createWikiConfirmHandle(wikiPlan);
        this.wikiConfirmHandle = wikiHandle;
        wikiPreview = { items: wikiHandle.items, skipped: wikiPlan.skipped, error: null };
        this.emit('save', true, 'wiki-confirmation-required', {
          status: 'awaiting-confirmation', target: 'wiki', count: wikiPlan.items.length,
          next_action: 'applyWikiConfirmations',
        });
      }
    }
    // --- 自动评分：投票仍暂存 cache（工单 08 重构） --------------------------
    if (!this.policy.auto_rate) {
      this.emit('rate', false, this.policy.failClosed ? 'fail-closed' : 'policy-disabled', { status: 'disabled' });
    } else {
      // Only evidence explicitly supplied by the host may affect the ledger.
      // Agent self-reported evidence is intentionally ignored for auto-rating.
      const evidence = Array.isArray(input.evidence) ? input.evidence : [];
      for (const item of evidence) this.recordEvidence(item, { hostProvided: true });
      for (const event of this.structuredEvidence.values()) {
        const op = VOTE_OPS.get(event.kind);
        if (!op) continue;
        try {
          // 证据原文内联进 cache 条目：`-c` 展示自包含，不回查 evidence.jsonl。
          const result = this.runCli({ node: this.node, cliPath: this.cliPath, projectRoot: this.projectRoot,
            args: ['cache', 'add', '--op', op, '--target', event.record_id, '--source', this.taskId,
              '--evidence-json', JSON.stringify({
                reason: `自动结果：${event.kind}`,
                observation: event.observed_at || '',
                event_id: event.event_id,
                kind: event.kind,
                observed_at: event.observed_at || null,
              })] });
          const staged = JSON.parse(result.stdout || '{}');
          attempted++;
          if (staged.duplicate === true) duplicates++;
          if (staged.event_id && staged.status === 'pending' && !pendingRated.has(staged.event_id)) {
            pendingRated.add(staged.event_id);
            rated.push(staged.event_id);
          }
        } catch {
          rateFailures++;
          this.emit('rate', false, 'cache-write-failure', { refid: event.record_id });
        }
      }
      // Compatibility for callers that still submit { positive: true }.
      for (const id of this.legacyPositiveEvidence) {
        if (this.ratedRecords.has(id)) continue;
        try {
          const result = this.runCli({ node: this.node, cliPath: this.cliPath, projectRoot: this.projectRoot,
            args: ['cache', 'add', '--op', '+1', '--target', id, '--source', this.taskId] });
          const staged = JSON.parse(result.stdout || '{}');
          attempted++;
          if (staged.duplicate === true) duplicates++;
          if (staged.event_id && staged.status === 'pending' && !pendingRated.has(staged.event_id)) {
            pendingRated.add(staged.event_id);
            rated.push(staged.event_id);
          }
          this.ratedRecords.add(id);
        } catch { rateFailures++; this.emit('rate', false, 'cache-write-failure', { refid: id }); }
      }
      this.emit('rate', rateFailures === 0, rateFailures ? 'partial-failure' : 'policy-enabled',
        { count: rated.length, outcome: rateFailures ? 'partial' : 'allowed', target: 'cache', status: rated.length ? 'staged' : 'noop', pending: rated.length, next_action: rated.length ? 'cache apply' : null });
    }
    const cacheRated = [...pendingRated];
    const cacheTotal = cacheRated.length;
    const cache = Object.freeze({
      status: cacheTotal ? 'staged' : (attempted ? 'noop' : (!this.policy.auto_rate ? 'disabled' : 'empty')),
      total: cacheTotal,
      added: Object.freeze([]),
      rated: Object.freeze(cacheRated),
      attempted,
      duplicates,
      next_action: cacheTotal ? 'cache apply' : null,
      message: cacheTotal ? '投票候选已暂存到 cache；执行 cache apply 后才会写入评分投影。'
        : attempted ? '没有新的 pending cache 候选。'
          : '内容保存已改为收尾确认直写（见 savePreview），不再产生内容候选。',
    });
    return Object.freeze({
      savePreview,
      confirmHandle: confirmHandle ? Object.freeze({ item_count: savePreview.items.length, next_action: 'applyConfirmations' }) : null,
      wikiPreview,
      wikiConfirmHandle: wikiHandle ? Object.freeze({ item_count: wikiPreview.items.length, next_action: 'applyWikiConfirmations' }) : null,
      rated,
      cache,
      audit: this.auditEvents.slice(),
    });
  }

  /**
   * 应用确认条目（工单 07）：只接受本会话本轮 confirm handle 的信封。
   * 已写键不可重复应用（already-done），失败项本轮可重试（先查现场）；
   * 写入经 CAS 复核，冲突项 paused-conflict，同时按现状刷新 handle 内条目
   * 并返回新预览供重新勾选（重新勾选构成新的明确确认）；独立项继续。
   * 跨会话或重新发起须重新 endTask 预览 + 勾选。
   */
  async applyConfirmations(confirmed = []) {
    if (!this.started || !this.ended) throw new Error('收尾确认只能在本任务结束后执行');
    if (!Array.isArray(confirmed)) throw new TypeError('confirmed 必须是数组');
    const handle = this.confirmHandle;
    const result = applyConfirmedWrites(handle, this, { confirmed });
    // 冲突项按现状刷新：新预览内嵌同轮 token，重新勾选后才可再应用。
    const pausedKeys = new Set(result.items.filter((r) => r.status === 'paused-conflict').map((r) => r.key));
    let rePreview = null;
    if (pausedKeys.size && handle) {
      try {
        const records = readCurrentRecords(this);
        const paused = handle.items.filter((item) => pausedKeys.has(item.key));
        const plan = planSavePreview({ records, proposals: paused.map((item) => (
          item.kind === 'add'
            ? { type: item.type, content: item.content, group: item.group, evidence: item.evidence, verified: true, isNew: true, conflictFree: true }
            : { kind: item.kind, target: item.target, content: item.content, evidence: item.evidence }
        )) });
        rePreview = { items: plan.items, skipped: plan.skipped };
        if (plan.items.length) {
          handle.refresh(plan.items);
          // 宿主拿到的是刷新后的带 token 条目（同轮新信封），不是无 token 的原始计划。
          rePreview.items = handle.items.filter((item) => pausedKeys.has(item.key));
        }
      } catch { rePreview = null; }
    }
    return Object.freeze({ ...result, rePreview });
  }

  /**
   * 应用确认的 Wiki 条目（工单 09）：只接受本会话本轮 wiki handle 的信封。
   * 逐页独立写后校验（applyWikiPage → verifyWikiPage），通过才 written；
   * 索引失败 partial-failure、同轮原地重试只补授权索引；独立项继续。
   * 单边采纳：只勾 Wiki 时零短判断写入（写通道独立）；只选短判断时不写 Wiki。
   */
  async applyWikiConfirmations(confirmed = []) {
    if (!this.started || !this.ended) throw new Error('Wiki 确认只能在本任务结束后执行');
    if (!Array.isArray(confirmed)) throw new TypeError('confirmed 必须是数组');
    const handle = this.wikiConfirmHandle;
    if (!handle && confirmed.length) {
      // 无 handle（新实例伪造、或本会话无 Wiki 预览）：全部 stale，零写入。
      return Object.freeze(applyConfirmedWikiWrites(null, this.wikiIoFor(), { confirmed }));
    }
    const io = this.wikiIoFor();
    const result = await applyConfirmedWikiWrites(handle, io, { confirmed });
    return Object.freeze(result);
  }

  /** 解析 Wiki 注入 IO：宿主显式提供优先，缺省用项目内真实落盘实现。 */
  wikiIoFor() {
    if (this.wikiIo) return this.wikiIo;
    if (!this.defaultWikiIo) {
      this.defaultWikiIo = defaultWikiIo(this.projectRoot);
    }
    return this.defaultWikiIo;
  }

  /** Direct Agent access is unavailable; host must not grant shell/fs or raw CLI tools. */
  requestMemoryTool() {
    throw new Error('MemorySession 拒绝 Agent 直接访问 memory store/CLI；请使用生命周期 API');
  }

  async invokeTool() {
    throw new Error('MemorySession 拒绝 Agent 直接访问 memory store/CLI；请使用生命周期 API');
  }
}

export default MemorySession;
