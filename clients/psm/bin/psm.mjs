#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// 仅源码树包含打包脚本；已安装的包只加载自身携带的运行时。
const vendor = new URL('../vendor/runtime-dist/psm-cli.js', import.meta.url);
const runtime = !existsSync(vendor) && existsSync(new URL('../scripts/stage.mjs', import.meta.url))
  ? new URL('../../../skills/psm/runtime-dist/psm-cli.js', import.meta.url) : vendor;
const args = process.argv.slice(2);
const [mode] = args;

try {
  if (mode === '--version' || mode === '-v') {
    console.log((await import('../package.json', { with: { type: 'json' } })).default.version);
  } else {
    // 仅补充 npm 入口；命令清单、分级帮助及正文哨兵由运行时处理。
    if (!args.length || mode === '--help' || mode === '-h' || (mode === 'help' && args.length === 1)) {
      console.log(`PSM（Node.js 22+）\n用法：psm <command> [options]
  --view-memory   打开本机查看器（等同 preview）
  -v, --version   显示版本\n`);
    }
    if (mode === '--view-memory') args[0] = 'preview';
    process.argv = [process.execPath, fileURLToPath(runtime), ...args];
    await import(runtime.href);
  }
} catch (error) {
  console.error(`PSM_ERROR: ${error.message}`);
  process.exitCode = 1;
}
