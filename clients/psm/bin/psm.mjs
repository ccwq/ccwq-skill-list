#!/usr/bin/env node
import { fileURLToPath } from 'node:url';

const runtime = new URL('../vendor/runtime-dist/psm-cli.js', import.meta.url);
const [mode, ...args] = process.argv.slice(2);
const help = `PSM（Node.js 22+）
  psm read [参数]
  psm --view-memory [--project-root <目录>] [--no-open] [--port <端口>]
  psm <CLI 命令> [参数]  （如 library-status、read、validate）
  CLI 速查：https://github.com/ccwq/ccwq-skill-list#psm`;

try {
  if (mode === '--help' || mode === '-h' || mode === undefined) console.log(help);
  else if (mode === '--version' || mode === '-v') console.log((await import('../package.json', { with: { type: 'json' } })).default.version);
  else {
    // 保持同一进程的 stdio、TTY 和信号，参数交给同一份运行时处理。
    process.argv = [process.execPath, fileURLToPath(runtime), mode === '--view-memory' ? 'preview' : mode, ...args];
    await import(runtime.href);
  }
} catch (error) {
  console.error(`PSM_ERROR: ${error.message}`);
  process.exitCode = 1;
}
