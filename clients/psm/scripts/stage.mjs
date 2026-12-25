// npm 生命周期只暂存运行所需文件；Skill 是唯一源码。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const skill = fileURLToPath(new URL('../../../skills/psm/', import.meta.url));
const vendor = fileURLToPath(new URL('../vendor/', import.meta.url)).replace(/[\\/]$/, '');
const manifestPath = fileURLToPath(new URL('../package.json', import.meta.url));
const files = ['runtime-dist/psm-cli.js'];
const marker = path.join(vendor, '.psm-generated');
// 版本号的唯一来源是 Skill 的 SKILL.md metadata.version。npm 在 prepack 之前就读取了
// package.json，因此在 prepack 里改写版本只会造出「文件名旧、内容新」的不一致
// tarball；这里改为核对，不一致就中止打包，由 sync-version 显式同步。

function readSkillVersion() {
  const skillMd = path.join(skill, 'SKILL.md');
  const text = fs.readFileSync(skillMd, 'utf8');
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (fm) {
    let inMetadata = false;
    for (const line of fm[1].split(/\r?\n/)) {
      if (/^metadata:\s*$/.test(line)) { inMetadata = true; continue; }
      if (!inMetadata) continue;
      if (/^\S/.test(line)) { inMetadata = false; continue; }
      const m = /^\s+version:\s*"?([^"\s#]+)"?\s*$/.exec(line);
      if (m) return m[1];
    }
  }
  throw Error(`无法从 ${skillMd} 读取 metadata.version`);
}

function syncVersion({ check }) {
  const version = readSkillVersion();
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.version === version) return version;
  if (check) throw Error(`npm 包版本 ${manifest.version} 与 Skill 版本 ${version} 不一致；先运行 node scripts/stage.mjs --sync-version`);
  manifest.version = version;
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return version;
}

function clean() {
  // 仅移除本脚本创建并标记的暂存区，不覆盖陌生目录或符号链接。
  const stat = fs.lstatSync(vendor, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory() || fs.readFileSync(marker, 'utf8') !== 'PSM npm staging\n') throw Error('拒绝清理非 PSM 暂存目录');
  fs.rmSync(vendor, { recursive: true });
}

if (process.argv[2] === '--clean') {
  clean();
} else if (process.argv[2] === '--sync-version') {
  const version = syncVersion({ check: false });
  console.log(`PSM_NPM_VERSION_SYNCED: ${version}`);
} else {
  syncVersion({ check: true });
  // 手动 build 后仍可直接打包，prepack 会刷新本脚本创建的暂存区。
  clean();
  fs.mkdirSync(vendor);
  fs.writeFileSync(marker, 'PSM npm staging\n', { flag: 'wx' });
  try {
    for (const file of files) {
      const target = path.join(vendor, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(skill, file), target);
    }
  } catch (error) {
    clean();
    throw error;
  }
}
