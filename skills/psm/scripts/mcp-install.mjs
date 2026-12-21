#!/usr/bin/env node
// 项目级接入只写宿主配置或启动脚本；不启动客户端，不接触记忆库。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER = 'psm-local';
const digest = (content) => crypto.createHash('sha256').update(content).digest('hex');
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const shellQuote = (value) => `'${value.replaceAll("'", "'\"'\"'")}'`;
const psQuote = (value) => `'${value.replaceAll("'", "''")}'`;

function statOrMissing(target) {
  try { return fs.lstatSync(target); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function codexLauncher(args, platform) {
  const config = `mcp_servers.${SERVER}={command="node",args=${JSON.stringify(args)}}`;
  if (platform === 'win32') {
    // BOM 让 Windows PowerShell 也按 UTF-8 读取含非 ASCII 字符的项目路径。
    return `\uFEFF# PSM 项目入口（请在 PowerShell 运行）\r\nPush-Location -LiteralPath (Split-Path -Parent $PSScriptRoot) -ErrorAction Stop\r\ntry {\r\n    & codex --config ${psQuote(config)} @args\r\n    exit $LASTEXITCODE\r\n} finally { Pop-Location }\r\n`;
  }
  return `#!/bin/sh\n# PSM 项目入口（用 sh 运行）\ncd -P -- "$(dirname -- "$0")/.." || exit 1\nexec codex --config ${shellQuote(config)} "$@"\n`;
}

function relativeTarget(client, platform) {
  if (client === 'claude-code') return '.mcp.json';
  if (client === 'pi') return '.pi/mcp.json';
  if (client === 'codex') return platform === 'win32' ? '.codex/psm-mcp.ps1' : '.codex/psm-mcp.sh';
  throw new Error('客户端必须是 claude-code、codex 或 pi');
}

function jsonConfig(before, entry, client) {
  if (before === null) return { content: `${JSON.stringify({ mcpServers: { [SERVER]: entry } }, null, 2)}\n` };
  const text = before.toString('utf8');
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  let config;
  try { config = JSON.parse(text.slice(bom.length)); } catch { throw new Error('现有 MCP 配置不是合法 JSON；请先手动修复'); }
  if (!object(config) || (Object.hasOwn(config, 'mcpServers') && !object(config.mcpServers))) {
    throw new Error('现有 MCP 配置不是对象或 mcpServers 不是对象；请先手动修复');
  }
  const servers = config.mcpServers ?? {};
  const matchingNames = Object.keys(servers).filter((name) => name === SERVER || (client === 'pi' && name.replaceAll('_', '-') === SERVER));
  if (matchingNames.length > 0) {
    const existing = servers[SERVER];
    const allowedKeys = new Set(['type', 'command', 'args', ...(client === 'pi' ? ['exposure'] : [])]);
    const same = matchingNames.length === 1 && object(existing) && Object.keys(existing).every((key) => allowedKeys.has(key))
      && (existing.type === undefined || existing.type === 'stdio') && existing.command === entry.command
      && JSON.stringify(existing.args) === JSON.stringify(entry.args)
      && (client !== 'pi' || existing.exposure === entry.exposure);
    if (same) return { done: true };
    // 避免把已有条目的 env、header 或潜在密钥交给提示词宿主。
    return { conflict: true, message: `现有 ${SERVER} 与拟新增条目不同；保留原条目，请在宿主中检查并手动处理。` };
  }
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const merged = { ...config, mcpServers: { ...servers, [SERVER]: entry } };
  return { content: bom + `${JSON.stringify(merged, null, 2)}\n`.replaceAll('\n', newline) };
}

function inspect(client, projectRoot, platform) {
  const root = fs.realpathSync(projectRoot);
  if (!fs.statSync(root).isDirectory()) throw new Error('项目根必须是目录');
  const relative = relativeTarget(client, platform);
  const target = path.join(root, relative);
  const dir = path.dirname(target);
  const dirStat = statOrMissing(dir);
  if (dirStat && (!dirStat.isDirectory() || dirStat.isSymbolicLink())) throw new Error('项目配置目录不是普通目录；拒绝跟随链接');
  const file = statOrMissing(target);
  if (file && (!file.isFile() || file.isSymbolicLink())) throw new Error('项目配置不是普通文件；拒绝跟随链接');
  const before = file ? fs.readFileSync(target) : null;
  const args = [path.join(here, 'claude-host.mjs'), root].map((value) => platform === 'win32' ? value.replaceAll('\\', '/') : value);
  if (client === 'codex' || client === 'pi') args.push('--read-only'); // 未验收收尾表单的宿主只开放读路径。
  const entry = { command: 'node', args, ...(client === 'pi' ? { exposure: 'direct' } : {}) };
  const preview = { client, projectRoot: root, path: relative, server: SERVER, entry };
  // 安装源缺失时不生成一个注定无法启动的条目。
  if (!fs.statSync(args[0], { throwIfNoEntry: false })?.isFile()) throw new Error('当前 PSM 安装缺少 scripts/claude-host.mjs');
  let patch;
  if (client === 'codex') {
    const content = codexLauncher(args, platform);
    patch = before === null ? { content } : before.equals(Buffer.from(content)) ? { done: true }
      : { conflict: true, message: '项目启动脚本已存在且内容不同；保留原文件，请先手动检查。' };
  } else {
    patch = jsonConfig(before, entry, client);
  }
  if (patch.done) return { preview: { ...preview, status: 'already-installed' } };
  if (patch.conflict) return { preview: { ...preview, status: 'conflict', message: patch.message } };
  const revision = digest(JSON.stringify([root, relative, before === null ? null : digest(before), patch.content]));
  return { preview: { ...preview, status: 'ready', action: before === null ? 'create' : 'merge', revision }, target, dir, content: patch.content };
}

export function planMcpInstall({ client, projectRoot = process.cwd(), platform = process.platform } = {}) {
  return inspect(client, projectRoot, platform).preview;
}

export function applyMcpInstall({ client, projectRoot = process.cwd(), platform = process.platform, revision } = {}) {
  if (!revision) throw new Error('先展示安装预览，确认后提供该预览的 revision');
  const plan = inspect(client, projectRoot, platform);
  if (plan.preview.status !== 'ready' || plan.preview.revision !== revision) throw new Error('项目配置与批准的预览不符；请重新预览');
  if (!statOrMissing(plan.dir)) fs.mkdirSync(plan.dir);
  const lockPath = `${plan.target}.psm-install.lock`;
  const lock = fs.openSync(lockPath, 'wx');
  let staged;
  try {
    const current = inspect(client, projectRoot, platform);
    if (current.preview.status !== 'ready' || current.preview.revision !== revision) throw new Error('项目配置在写入前已变化；请重新预览');
    staged = `${current.target}.${crypto.randomUUID()}.tmp`;
    const mode = statOrMissing(current.target)?.mode ?? 0o644;
    fs.writeFileSync(staged, current.content, { flag: 'wx', mode });
    // 发布前再复核，避免覆盖不走 PSM 锁的外部编辑；新文件是排他发布。
    if (inspect(client, projectRoot, platform).preview.revision !== revision) throw new Error('项目配置在写入前已变化；请重新预览');
    if (current.preview.action === 'create') fs.linkSync(staged, current.target);
    else fs.renameSync(staged, current.target);
    return { ...current.preview, status: 'installed' };
  } finally {
    if (staged) fs.rmSync(staged, { force: true });
    fs.closeSync(lock);
    fs.rmSync(lockPath, { force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try {
    const { values } = parseArgs({ options: { client: { type: 'string' }, 'project-root': { type: 'string' }, apply: { type: 'string' } } });
    const options = { client: values.client, projectRoot: values['project-root'] };
    const result = values.apply === undefined ? planMcpInstall(options) : applyMcpInstall({ ...options, revision: values.apply });
    console.log(JSON.stringify(result, null, 2));
    if (result.status === 'conflict') process.exitCode = 1;
  } catch (error) {
    console.error(`PSM_MCP_ERROR: ${error.message}`);
    process.exitCode = 1;
  }
}
