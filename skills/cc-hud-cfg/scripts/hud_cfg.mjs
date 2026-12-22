#!/usr/bin/env node
/**
 * hud-cfg -- claude-hud 配置的打包导出与解包导入。
 *
 * 用法：
 *   node hud_cfg.mjs export --out <zip路径> [--config-dir <目录>]
 *   node hud_cfg.mjs import --zip <zip路径> [--config-dir <目录>] [--dry-run]
 *   node hud_cfg.mjs inspect --zip <zip路径>
 *
 * 退出码：0 = 成功；1 = 失败；2 = 用法错误。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { readZipFiles, writeZipFiles } from './zip.mjs';

/** zip 内的条目名。固定用正斜杠，保证 Linux 与 macOS 能按 POSIX 路径解开。 */
const ENTRIES = {
  config: 'hud/config.json',
  override: 'hud/claude-hud.json',
  statusLine: 'hud/statusline.json',
  manifest: 'hud/manifest.json',
};

/** manifest 版本，用于将来改结构时识别旧包。 */
const MANIFEST_VERSION = 1;

/** 配置文件里不允许出现在包内的绝对路径键：跨机器必失效，导入时要剔除。 */
const MACHINE_SPECIFIC_KEYS = [
  'display.externalUsagePath',
  'display.externalUsageWritePath',
];

function usage() {
  return `用法：
  node hud_cfg.mjs export --out <zip路径> [--config-dir <目录>]
  node hud_cfg.mjs import --zip <zip路径> [--config-dir <目录>] [--dry-run]
  node hud_cfg.mjs inspect --zip <zip路径>

说明：
  --config-dir  默认取 \$CLAUDE_CONFIG_DIR，未设时用 ~/.claude
  --dry-run     只列出将写入的文件与改动，不落盘
  import 会先备份被覆盖的文件到 <config-dir>/plugins/claude-hud/backup-<时间戳>/`;
}

function parseArgs(args) {
  const options = { command: null, out: null, zip: null, configDir: null, dryRun: false };
  // 长选项到属性名的固定映射，避免 --config-dir 这类带连字符的名字落到错误属性上。
  const LONG_OPTIONS = { '--out': 'out', '--zip': 'zip', '--config-dir': 'configDir' };
  const rest = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--help' || arg === '-h') {
      console.log(usage());
      process.exit(0);
    }
    if (LONG_OPTIONS[arg]) {
      const value = args[index + 1];
      if (!value || value.startsWith('--')) throw new Error(`${arg} 需要一个路径`);
      options[LONG_OPTIONS[arg]] = value;
      index += 1;
      continue;
    }
    if (arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }
    rest.push(arg);
  }
  options.command = rest[0] ?? null;
  if (rest.length > 1) throw new Error(`未知参数：${rest.slice(1).join(' ')}`);
  return options;
}

/** 配置根目录：$CLAUDE_CONFIG_DIR 优先，否则 ~/.claude。 */
function resolveConfigDir(explicit) {
  if (explicit) return path.resolve(explicit);
  const fromEnv = process.env.CLAUDE_CONFIG_DIR?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(os.homedir(), '.claude');
}

/** 目标文件在配置根下的位置。 */
function targets(configDir) {
  return {
    config: path.join(configDir, 'plugins', 'claude-hud', 'config.json'),
    override: path.join(configDir, 'claude-hud.json'),
    settings: path.join(configDir, 'settings.json'),
  };
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`读取 ${file} 失败：${error.message}`);
  }
}

/** 递归找出配置里带绝对路径的键，导入前要剔除。 */
function findMachineSpecificKeys(value, prefix = '', found = []) {
  if (value === null || typeof value !== 'object') return found;
  for (const [key, item] of Object.entries(value)) {
    const keyPath = prefix ? `${prefix}.${key}` : key;
    if (MACHINE_SPECIFIC_KEYS.includes(keyPath)) found.push(keyPath);
    else if (item && typeof item === 'object' && !Array.isArray(item)) findMachineSpecificKeys(item, keyPath, found);
  }
  return found;
}

/** 按点路径删除一个键。 */
function removeKey(target, keyPath) {
  const parts = keyPath.split('.');
  let node = target;
  for (const part of parts.slice(0, -1)) {
    if (!node || typeof node !== 'object') return;
    node = node[part];
  }
  if (node && typeof node === 'object') delete node[parts.at(-1)];
}

/** 从 settings.json 里取出 statusLine 段。 */
function extractStatusLine(settings) {
  if (!settings || typeof settings !== 'object') return null;
  const statusLine = settings.statusLine;
  if (!statusLine || typeof statusLine !== 'object') return null;
  return statusLine;
}

// ---------------------------------------------------------------------------
// export
// ---------------------------------------------------------------------------

function runExport(options) {
  if (!options.out) throw new Error('export 需要 --out <zip路径>');
  const configDir = resolveConfigDir(options.configDir);
  const files = targets(configDir);

  const config = readJson(files.config);
  if (!config) throw new Error(`找不到 hud 主配置：${files.config}`);

  const override = readJson(files.override);
  const settings = readJson(path.join(configDir, 'settings.json'));
  const statusLine = extractStatusLine(settings);

  const entries = [];
  const packaged = [];

  // 主配置：剔除跨机器必失效的路径键。
  const strippedConfig = JSON.parse(JSON.stringify(config));
  const strippedKeys = findMachineSpecificKeys(strippedConfig);
  for (const key of strippedKeys) removeKey(strippedConfig, key);
  entries.push({ name: ENTRIES.config, data: Buffer.from(`${JSON.stringify(strippedConfig, null, 2)}\n`, 'utf8') });
  packaged.push({ entry: ENTRIES.config, source: files.config, strippedKeys });

  // 覆盖层：不存在就不放，导入时也就不覆盖。
  if (override) {
    entries.push({ name: ENTRIES.override, data: Buffer.from(`${JSON.stringify(override, null, 2)}\n`, 'utf8') });
    packaged.push({ entry: ENTRIES.override, source: files.override, strippedKeys: [] });
  }

  // statusLine 段：重建方式的信息，装机时按需写回。
  if (statusLine) {
    entries.push({ name: ENTRIES.statusLine, data: Buffer.from(`${JSON.stringify(statusLine, null, 2)}\n`, 'utf8') });
    packaged.push({ entry: ENTRIES.statusLine, source: path.join(configDir, 'settings.json'), strippedKeys: [] });
  }

  const manifest = {
    manifestVersion: MANIFEST_VERSION,
    kind: 'claude-hud-config',
    exportedAt: new Date().toISOString(),
    sourceConfigDir: configDir,
    platform: process.platform,
    entries: packaged.map((item) => ({
      name: item.entry,
      source: item.source,
      strippedKeys: item.strippedKeys,
    })),
  };
  entries.push({ name: ENTRIES.manifest, data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8') });

  const destination = path.resolve(options.out);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const result = writeZipFiles(entries, destination);

  console.log(`已导出 ${packaged.length} 个配置文件 -> ${destination}（${result.entries} 个条目，${result.bytes} 字节）`);
  for (const item of packaged) {
    const note = item.strippedKeys.length ? `（已剔除机器相关键：${item.strippedKeys.join(', ')}）` : '';
    console.log(`  - ${item.entry}  <-  ${item.source}${note}`);
  }
  if (!override) console.log(`  （未发现覆盖层 ${files.override}，包内不含 claude-hud.json）`);
  if (!statusLine) console.log('  （settings.json 中没有 statusLine 段，包内不含 statusline.json）');
}

// ---------------------------------------------------------------------------
// inspect
// ---------------------------------------------------------------------------

function runInspect(options) {
  if (!options.zip) throw new Error('inspect 需要 --zip <zip路径>');
  const zipPath = path.resolve(options.zip);
  if (!fs.existsSync(zipPath)) throw new Error(`找不到 zip：${zipPath}`);
  const files = readZipFiles(zipPath);

  console.log(`包内容：${zipPath}`);
  for (const [name, data] of files) {
    console.log(`  - ${name}（${data.length} 字节）`);
  }

  const manifestRaw = files.get(ENTRIES.manifest);
  if (!manifestRaw) {
    console.log('\n警告：包内没有 manifest.json，可能不是本工具导出的包。');
    return;
  }
  const manifest = JSON.parse(manifestRaw.toString('utf8'));
  console.log(`\nmanifest 版本 ${manifest.manifestVersion}，导出于 ${manifest.exportedAt}`);
  console.log(`来源配置目录：${manifest.sourceConfigDir}`);
  if (manifest.manifestVersion !== MANIFEST_VERSION) {
    console.log(`警告：manifest 版本 ${manifest.manifestVersion} 与当前工具的 ${MANIFEST_VERSION} 不同，导入结果需人工核对。`);
  }
  for (const item of manifest.entries ?? []) {
    const note = item.strippedKeys?.length ? `（原机器相关键 ${item.strippedKeys.join(', ')} 已剔除）` : '';
    console.log(`  - ${item.name}  <-  ${item.source}${note}`);
  }
}

// ---------------------------------------------------------------------------
// import
// ---------------------------------------------------------------------------

function runImport(options) {
  if (!options.zip) throw new Error('import 需要 --zip <zip路径>');
  const zipPath = path.resolve(options.zip);
  if (!fs.existsSync(zipPath)) throw new Error(`找不到 zip：${zipPath}`);
  const files = readZipFiles(zipPath);

  const manifestRaw = files.get(ENTRIES.manifest);
  if (!manifestRaw) throw new Error('包内没有 manifest.json，不是本工具导出的包，拒绝导入');
  const manifest = JSON.parse(manifestRaw.toString('utf8'));
  if (manifest.kind !== 'claude-hud-config') throw new Error(`包类型不符：${manifest.kind}`);

  const configDir = resolveConfigDir(options.configDir);
  const fileTargets = targets(configDir);

  // 包内条目名 -> 落点。manifest 之外只认这三个固定名，避免包被塞进任意路径。
  const plan = [
    { entry: ENTRIES.config, target: fileTargets.config, label: 'hud 主配置' },
    { entry: ENTRIES.override, target: fileTargets.override, label: 'hud 覆盖层' },
  ].filter((item) => files.has(item.entry));

  if (plan.length === 0 && !files.has(ENTRIES.statusLine)) {
    throw new Error('包内没有可导入的配置文件');
  }

  // 校验：能解析成 JSON 对象才算合法，避免把坏文件写进配置目录。
  for (const item of plan) {
    const data = files.get(item.entry);
    let parsed;
    try {
      parsed = JSON.parse(data.toString('utf8').replace(/^﻿/, ''));
    } catch (error) {
      throw new Error(`${item.entry} 不是合法 JSON：${error.message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`${item.entry} 顶层不是 JSON 对象`);
    }
  }

  console.log(`导入目标：${configDir}`);
  for (const item of plan) {
    const exists = fs.existsSync(item.target);
    const action = exists ? '覆盖' : '新建';
    console.log(`  - ${item.label}：${action} ${item.target}`);
  }

  // statusLine 段写回 settings.json，只动 statusLine 这一个键。
  let settingsWrite = null;
  if (files.has(ENTRIES.statusLine)) {
    let statusLine;
    try {
      statusLine = JSON.parse(files.get(ENTRIES.statusLine).toString('utf8').replace(/^﻿/, ''));
    } catch (error) {
      throw new Error(`${ENTRIES.statusLine} 不是合法 JSON：${error.message}`);
    }
    if (!statusLine || typeof statusLine !== 'object' || Array.isArray(statusLine)) {
      throw new Error(`${ENTRIES.statusLine} 顶层不是 JSON 对象`);
    }
    const current = readJson(fileTargets.settings) ?? {};
    const currentStatusLine = current.statusLine;
    const same = JSON.stringify(currentStatusLine) === JSON.stringify(statusLine);
    settingsWrite = { target: fileTargets.settings, same, statusLine };
    console.log(
      same
        ? `  - statusLine 段：settings.json 中已一致，不改动 ${fileTargets.settings}`
        : `  - statusLine 段：写入 settings.json 的 statusLine 键 ${fileTargets.settings}`,
    );
  }

  if (options.dryRun) {
    console.log('\n--dry-run：未写入任何文件。');
    return;
  }

  // 备份被覆盖的文件：同名覆盖不可逆，先留一份。
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '');
  const backupDir = path.join(configDir, 'plugins', 'claude-hud', `backup-${stamp}`);
  const backedUp = [];
  for (const item of plan) {
    if (!fs.existsSync(item.target)) continue;
    fs.mkdirSync(backupDir, { recursive: true });
    const backupPath = path.join(backupDir, path.basename(item.target));
    fs.copyFileSync(item.target, backupPath);
    backedUp.push(backupPath);
  }
  if (settingsWrite && !settingsWrite.same && fs.existsSync(settingsWrite.target)) {
    fs.mkdirSync(backupDir, { recursive: true });
    const backupPath = path.join(backupDir, 'settings.json');
    fs.copyFileSync(settingsWrite.target, backupPath);
    backedUp.push(backupPath);
  }
  if (backedUp.length) {
    console.log(`\n已备份 ${backedUp.length} 个被覆盖的文件到 ${backupDir}`);
    for (const item of backedUp) console.log(`  - ${item}`);
  }

  for (const item of plan) {
    const data = files.get(item.entry);
    fs.mkdirSync(path.dirname(item.target), { recursive: true });
    fs.writeFileSync(item.target, data);
  }

  if (settingsWrite && !settingsWrite.same) {
    // 只替换 statusLine 键，settings.json 里其余配置原样保留。
    const settings = readJson(settingsWrite.target) ?? {};
    settings.statusLine = settingsWrite.statusLine;
    fs.mkdirSync(path.dirname(settingsWrite.target), { recursive: true });
    fs.writeFileSync(settingsWrite.target, `${JSON.stringify(settings, null, 2)}\n`);
  }

  console.log('\n导入完成。hud 每帧重读配置，下一次渲染即生效，无需重启 Claude Code。');
  if (!files.has(ENTRIES.statusLine)) {
    console.log('提示：包内不含 statusLine 段。若目标机器还没装 hud，用 `hud install` 写入 statusLine。');
  }
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

function run() {
  const options = parseArgs(process.argv.slice(2));
  switch (options.command) {
    case 'export': return runExport(options);
    case 'import': return runImport(options);
    case 'inspect': return runInspect(options);
    default:
      console.log(usage());
      process.exitCode = 2;
  }
}

try {
  run();
} catch (error) {
  console.error(`[hud-cfg] ${error.message}`);
  process.exitCode = 1;
}
